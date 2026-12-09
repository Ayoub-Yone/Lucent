// Bring-your-own-endpoint widgets: WorkBuddy, Qoder, WeChat, Feishu.
//
// Every other data widget in the dock reads a Rust provider (api_poller.rs) that needs a ProviderId,
// a settings field and, for authenticated services, a DPAPI secret. These four instead read a small
// JSON document over HTTP straight from the webview, so they stay plain components: no cargo change,
// no Settings › Integrations row, no ProviderId. Each tile configures itself through its own flyout
// and remembers the endpoint in localStorage, which also means a fifth source costs three lines.
//
// Wire format (every field optional, unknown fields ignored):
//
//   {
//     "value": 12,                    // counters: unread messages, open reviews…
//     "deltaToday": 3,
//     "label": "Unread",
//     "tiers": [                      // quotas: one entry per window, order is kept
//       { "key": "fast", "label": "Fast", "percent": 42, "resetsAt": "2026-12-09T12:00:00Z" }
//     ]
//   }
//
// `percent` accepts 0..1 or 0..100 so a backend never has to care which one it sends.

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Settings2 } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { Popover, ProgressBar, WidgetCard, usageColor } from "../components/ui";
import { formatCount, formatResetIn, formatSigned } from "../lib/format";
import { useNow, usePreview } from "../lib/hooks";
import type { Span, WidgetProps } from "../types/lucent";

// ---------------------------------------------------------------- payload

export interface SourceTier {
  key: string;
  label: string;
  percent: number;
  resetsAt: string | null;
}

export interface SourcePayload {
  value: number | null;
  deltaToday: number | null;
  label: string | null;
  tiers: SourceTier[];
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** 0..1 is read as a fraction, 0..100 as a percentage; anything else is clamped. */
function percentOf(value: unknown): number | null {
  const raw = num(value);
  if (raw === null) return null;
  const scaled = raw > 0 && raw < 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, scaled));
}

function parseTier(raw: unknown, index: number): SourceTier | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const percent = percentOf(o.percent ?? o.pct ?? o.used ?? o.usage ?? o.usagePercent ?? o.usage_percent);
  if (percent === null) return null;
  const key = text(o.key) ?? text(o.id) ?? `tier-${index}`;
  return {
    key,
    label: text(o.label) ?? text(o.name) ?? key,
    percent,
    resetsAt: text(o.resetsAt) ?? text(o.reset_at) ?? text(o.resets_at) ?? text(o.resetAt) ?? null,
  };
}

/** Null when the document has neither a counter nor a single readable tier, so a wrong URL shows as an error instead of “0”. */
export function parseSourcePayload(raw: unknown): SourcePayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const tiers = Array.isArray(o.tiers) ? o.tiers.map(parseTier).filter((t): t is SourceTier => t !== null) : [];
  const value = num(o.value ?? o.unread ?? o.count ?? o.total ?? o.messages ?? o.credits);
  const deltaToday = num(o.deltaToday ?? o.delta_today ?? o.delta ?? o.today);
  if (value === null && tiers.length === 0) return null;
  return { value, deltaToday, label: text(o.label) ?? text(o.name), tiers };
}

// ---------------------------------------------------------------- storage

interface SourceConfig {
  url: string;
  token: string;
}

const configKey = (id: string) => `lucent.source.${id}`;
const cacheKey = (id: string) => `lucent.source.${id}.cache`;

function readStored<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage blocked or full: the tile keeps working from memory */
  }
}

export type SourceStatus = "unconfigured" | "loading" | "ok" | "stale" | "error";

interface SourceView {
  data: SourcePayload | null;
  status: SourceStatus;
  error: string | null;
  at: number | null;
}

const POLL_MS = 60_000;

/**
 * Polls one endpoint and keeps the last good payload in localStorage, so a cold start shows real
 * numbers instead of a spinner. A failed refresh keeps the previous values and only flags them
 * (`stale`): an expired token must not wipe a quota the user was watching.
 */
function useSource(id: string, sample: SourcePayload) {
  const preview = usePreview();
  const [config, setConfig] = useState<SourceConfig>(() => readStored<SourceConfig>(configKey(id)) ?? { url: "", token: "" });
  const [view, setView] = useState<SourceView>(() => {
    const cached = readStored<{ at: number; data: SourcePayload }>(cacheKey(id));
    return cached ? { data: cached.data, status: "loading", error: null, at: cached.at } : { data: null, status: "loading", error: null, at: null };
  });
  const [nonce, setNonce] = useState(0);

  const save = useCallback(
    (next: SourceConfig) => {
      const clean = { url: next.url.trim(), token: next.token.trim() };
      setConfig(clean);
      writeStored(configKey(id), clean.url ? clean : null);
      if (!clean.url) {
        writeStored(cacheKey(id), null);
        setView({ data: null, status: "unconfigured", error: null, at: null });
      }
      setNonce((n) => n + 1);
    },
    [id],
  );

  useEffect(() => {
    if (!config.url) {
      setView((prev) => ({ ...prev, status: "unconfigured", error: null }));
      return;
    }
    let alive = true;
    const ctrl = new AbortController();
    const run = async () => {
      try {
        const res = await fetch(config.url, {
          signal: ctrl.signal,
          cache: "no-store",
          headers: config.token ? { Accept: "application/json", Authorization: `Bearer ${config.token}` } : { Accept: "application/json" },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = parseSourcePayload(await res.json());
        if (!payload) throw new Error("Unexpected JSON");
        if (!alive) return;
        const at = Date.now();
        writeStored(cacheKey(id), { at, data: payload });
        setView({ data: payload, status: "ok", error: null, at });
      } catch (error) {
        if (!alive || (error as Error).name === "AbortError") return;
        const message = (error as Error).message || "Request failed";
        setView((prev) => (prev.data ? { ...prev, status: "stale", error: message } : { data: null, status: "error", error: message, at: null }));
      }
    };
    void run();
    const timer = window.setInterval(run, POLL_MS);
    return () => {
      alive = false;
      ctrl.abort();
      window.clearInterval(timer);
    };
  }, [config.url, config.token, id, nonce]);

  // The picker has no endpoint to read: show the sample so a preview is never an empty tile.
  const shown = view.data ?? (preview ? sample : null);
  return { view: { ...view, data: shown }, config, save };
}

// ---------------------------------------------------------------- glyphs
// Kept here rather than in components/ui.tsx: BrandGlyph is the shared brand switch, and these four
// tiles are the only places that need them.

function Tile(props: { bg: string; children: ReactNode; size?: number }) {
  const size = props.size ?? 22;
  return (
    <div className="flex shrink-0 items-center justify-center rounded-[7px]" style={{ width: size, height: size, background: props.bg }}>
      {props.children}
    </div>
  );
}

function WeChatGlyph({ size = 22 }: { size?: number }) {
  const inner = Math.round(size * 0.68);
  return (
    <Tile bg="#07C160" size={size}>
      <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff" aria-hidden>
        <path d="M9.3 3.6C5 3.6 1.6 6.5 1.6 10c0 2 1.1 3.8 2.9 5l-.7 2.2 2.6-1.3c.9.3 1.9.4 2.9.4h.6a5.1 5.1 0 0 1-.2-1.4c0-3.3 3.2-5.9 7.1-5.9h.5C16.6 5.8 13.3 3.6 9.3 3.6Zm-2.7 3.2a1 1 0 1 1 0 2.1 1 1 0 0 1 0-2.1Zm5.4 0a1 1 0 1 1 0 2.1 1 1 0 0 1 0-2.1Z" />
        <path d="M22.4 14.8c0-2.7-2.7-4.9-6-4.9s-6 2.2-6 4.9 2.7 4.9 6 4.9c.7 0 1.4-.1 2-.3l2.1 1-.6-1.8c1.5-.9 2.5-2.3 2.5-3.8Zm-8-1.2a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Zm4 0a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Z" />
      </svg>
    </Tile>
  );
}

function FeishuGlyph({ size = 22 }: { size?: number }) {
  const inner = Math.round(size * 0.64);
  return (
    <Tile bg="#3370FF" size={size}>
      <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff" aria-hidden>
        <path d="M22 3.2 9.6 8.4 3 12.1l5.6 2.6L22 3.2Zm-13 8.6-.9 5.9 3.3-3.4-2.4-2.5Z" />
        <path d="M12.6 16.1 22 3.2 10.3 14.3l2.3 1.8Z" opacity=".65" />
      </svg>
    </Tile>
  );
}

function QoderGlyph({ size = 22 }: { size?: number }) {
  const inner = Math.round(size * 0.62);
  return (
    <Tile bg="linear-gradient(140deg,#2A2A33,#111117)" size={size}>
      {/* A filled ring with a chunky tail: a stroked circle plus a 45° handle reads as a magnifier. */}
      <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff" aria-hidden>
        <path
          fillRule="evenodd"
          d="M11.5 3.2a8.4 8.4 0 1 0 0 16.8 8.4 8.4 0 0 0 0-16.8Zm0 3.3a5.1 5.1 0 1 1 0 10.2 5.1 5.1 0 0 1 0-10.2Z"
        />
        <rect x="13.9" y="15" width="7.4" height="2.8" rx="1.4" transform="rotate(38 13.9 15)" />
      </svg>
    </Tile>
  );
}

function WorkBuddyGlyph({ size = 22 }: { size?: number }) {
  const inner = Math.round(size * 0.62);
  return (
    <Tile bg="var(--lb-accent)" size={size}>
      <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff" aria-hidden>
        <path d="M12 2.6l2.1 5.6 5.6 2.1-5.6 2.1-2.1 5.6-2.1-5.6L4.3 10.3l5.6-2.1L12 2.6Z" />
        <circle cx="18.4" cy="17.6" r="2" opacity=".8" />
      </svg>
    </Tile>
  );
}

// ---------------------------------------------------------------- setup flyout

const inputClass = "lb-focus w-full rounded-lg border-none px-2.5 py-1.5 text-[12px] outline-none";

function ConfigFlyout(props: {
  id: string;
  name: string;
  hint: string;
  cardRef: RefObject<HTMLDivElement | null>;
  open: boolean;
  onClose: () => void;
  config: SourceConfig;
  view: SourceView;
  onSave: (next: SourceConfig) => void;
}) {
  const { id, name, hint, cardRef, open, onClose, config, view, onSave } = props;
  const [url, setUrl] = useState(config.url);
  const [token, setToken] = useState(config.token);
  const [bad, setBad] = useState<string | null>(null);

  // Reopening after an external change (or a reset) must not show a stale draft.
  useEffect(() => {
    if (!open) return;
    setUrl(config.url);
    setToken(config.token);
    setBad(null);
  }, [open, config.url, config.token]);

  const submit = () => {
    const trimmed = url.trim();
    if (trimmed && !/^https?:\/\//i.test(trimmed)) {
      setBad("http:// or https:// required");
      return;
    }
    onSave({ url: trimmed, token });
    onClose();
  };

  return (
    <Popover anchor={cardRef} open={open} onClose={onClose} width={286} testId={`source-${id}-flyout`}>
      <div className="flex flex-col gap-2 p-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="font-semibold">{name}</span>
          <span className="truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
            {view.status === "ok" && view.at ? new Date(view.at).toLocaleTimeString() : view.status}
          </span>
        </div>
        <label className="lb-muted" style={{ fontSize: "var(--lb-small)" }} htmlFor={`src-url-${id}`}>
          JSON endpoint
        </label>
        <input
          id={`src-url-${id}`}
          className={inputClass}
          style={{ background: "var(--lb-track)", color: "var(--lb-text)" }}
          placeholder="http://127.0.0.1:8765/workbuddy"
          value={url}
          spellCheck={false}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
        <label className="lb-muted" style={{ fontSize: "var(--lb-small)" }} htmlFor={`src-token-${id}`}>
          Bearer token (optional)
        </label>
        <input
          id={`src-token-${id}`}
          className={inputClass}
          style={{ background: "var(--lb-track)", color: "var(--lb-text)" }}
          placeholder="—"
          type="password"
          value={token}
          spellCheck={false}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
        {(bad ?? view.error) && (
          <div className="flex items-start gap-1" style={{ fontSize: "var(--lb-small)", color: "var(--lb-amber)" }}>
            <AlertTriangle size={10} className="mt-[2px] shrink-0" />
            <span className="min-w-0 break-words">{bad ?? view.error}</span>
          </div>
        )}
        <div className="flex items-center gap-2">
          <button className="lb-focus rounded-full px-3 py-1 text-[12px]" style={{ background: "var(--lb-accent)", color: "#fff" }} onClick={submit}>
            Save
          </button>
          <button
            className="lb-focus rounded-full px-3 py-1 text-[12px] lb-muted"
            style={{ background: "var(--lb-track)" }}
            onClick={() => {
              setUrl("");
              setToken("");
              onSave({ url: "", token: "" });
            }}
          >
            Clear
          </button>
        </div>
        <p className="lb-muted" style={{ fontSize: "var(--lb-small)", lineHeight: 1.35 }}>
          {hint}
        </p>
      </div>
    </Popover>
  );
}

// ---------------------------------------------------------------- shared chrome

function SourceCard(props: {
  span: Span;
  glyph: ReactNode;
  name: string;
  title: string;
  alert?: "warn" | "critical" | null;
  view: SourceView;
  /** A URL is stored: an empty tile is then “loading”, never “set me up”. */
  configured: boolean;
  cardRef: RefObject<HTMLDivElement | null>;
  onOpen: () => void;
  children: ReactNode;
}) {
  const { span, glyph, name, title, alert, view, configured, cardRef, onOpen, children } = props;
  const preview = usePreview();

  if (!view.data) {
    return (
      <WidgetCard span={span} cardRef={cardRef} onClick={preview ? undefined : onOpen} title={view.error ?? undefined}>
        <div className="flex min-w-0 items-center gap-2">
          <div className="shrink-0">{glyph}</div>
          <div className="min-w-0 leading-tight">
            <div className="truncate font-semibold">{name}</div>
            <div className="flex items-center gap-1 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
              {view.status === "error" ? (
                <>
                  <AlertTriangle size={10} className="shrink-0" style={{ color: "var(--lb-amber)" }} />
                  <span className="truncate">{view.error ?? "Unavailable"}</span>
                </>
              ) : configured ? (
                <span className="truncate" style={{ animation: "lb-pulse 1.4s steps(10) infinite" }}>
                  Loading…
                </span>
              ) : (
                <>
                  <Settings2 size={10} className="shrink-0" />
                  <span className="truncate">Set up</span>
                </>
              )}
            </div>
          </div>
        </div>
      </WidgetCard>
    );
  }

  return (
    <WidgetCard span={span} cardRef={cardRef} onClick={preview ? undefined : onOpen} title={title} alert={alert ?? undefined}>
      {children}
    </WidgetCard>
  );
}

/** Amber dot when the last refresh failed: the numbers are the previous ones, not the current ones. */
function StaleDot({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <span
      className="absolute -end-0.5 -top-0.5 h-[6px] w-[6px] rounded-full"
      style={{ background: "var(--lb-amber)" }}
      aria-hidden
    />
  );
}

// ---------------------------------------------------------------- counter (WeChat, Feishu)

function CounterBody(props: { span: Span; payload: SourcePayload; glyph: ReactNode; fallbackLabel: string }) {
  const { span, payload, glyph, fallbackLabel } = props;
  const value = payload.value ?? 0;
  const delta = payload.deltaToday;
  const label = payload.label ?? fallbackLabel;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {glyph}
      <div className="min-w-0 leading-tight">
        <div className="font-semibold tabular-nums" style={{ fontSize: "var(--lb-large)" }}>
          {formatCount(value)}
        </div>
        <div className="truncate" style={{ fontSize: "var(--lb-small)" }}>
          {span === "1x1" || delta === null ? (
            <span className="lb-muted">{label}</span>
          ) : (
            <>
              <span className="lb-muted">{label} · </span>
              <span style={{ color: delta >= 0 ? "var(--lb-green)" : "var(--lb-red)" }}>{formatSigned(delta)}</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function CounterSource(props: WidgetProps & { id: string; name: string; hint: string; glyph: ReactNode; fallbackLabel: string; sample: SourcePayload }) {
  const { id, name, hint, glyph, fallbackLabel, sample, span } = props;
  const { view, config, save } = useSource(id, sample);
  const [open, setOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const payload = view.data;

  return (
    <>
      <SourceCard span={span} glyph={<div className="relative">{glyph}<StaleDot show={view.status === "stale"} /></div>} name={name} title={view.error ?? name} view={view} configured={config.url !== ""} cardRef={cardRef} onOpen={() => setOpen(true)}>
        {payload && <CounterBody span={span} payload={payload} glyph={glyph} fallbackLabel={fallbackLabel} />}
      </SourceCard>
      <ConfigFlyout id={id} name={name} hint={hint} cardRef={cardRef} open={open} onClose={() => setOpen(false)} config={config} view={view} onSave={save} />
    </>
  );
}

// ---------------------------------------------------------------- quota (WorkBuddy, Qoder)

function QuotaBody(props: { span: Span; payload: SourcePayload; glyph: ReactNode }) {
  const { span, payload, glyph } = props;
  const now = useNow(POLL_MS);
  const tiers = payload.tiers;
  // 1x1 shows the window that runs out first, with its own reset, so number and countdown agree.
  const tight = tiers.reduce((worst, tier) => (tier.percent > worst.percent ? tier : worst), tiers[0]);

  if (span === "1x1") {
    return (
      <div className="flex min-w-0 items-center gap-2">
        {glyph}
        <div className="min-w-0 leading-tight">
          <div className="font-semibold tabular-nums" style={{ fontSize: "var(--lb-large)", color: usageColor(tight.percent) }}>
            {Math.round(tight.percent)}%
          </div>
          <div className="truncate lb-muted tabular-nums" style={{ fontSize: "var(--lb-small)" }}>
            {tight.resetsAt ? formatResetIn(tight.resetsAt, now) : tight.label}
          </div>
        </div>
      </div>
    );
  }

  const rows = span === "3x1" ? tiers.slice(0, 3) : tiers.slice(0, 2);
  return (
    <div className="flex w-full min-w-0 items-center gap-2">
      {glyph}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-[3px]">
        {rows.map((tier) => (
          <div key={tier.key} className="flex min-w-0 items-center gap-1.5">
            {span === "3x1" && (
              <span className="w-[42px] shrink-0 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
                {tier.label}
              </span>
            )}
            <ProgressBar value={tier.percent} color={usageColor(tier.percent)} height={4} className="min-w-0 flex-1" />
            <span className="shrink-0 tabular-nums" style={{ fontSize: "var(--lb-small)", width: 30, textAlign: "right" }}>
              {Math.round(tier.percent)}%
            </span>
            {span === "3x1" && (
              <span className="w-[54px] shrink-0 truncate text-end lb-muted tabular-nums" style={{ fontSize: "var(--lb-small)" }}>
                {tier.resetsAt ? formatResetIn(tier.resetsAt, now) : ""}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function QuotaSource(props: WidgetProps & { id: string; name: string; hint: string; glyph: ReactNode; sample: SourcePayload }) {
  const { id, name, hint, glyph, sample, span } = props;
  const { view, config, save } = useSource(id, sample);
  const [open, setOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const payload = view.data;
  const worst = payload ? payload.tiers.reduce((max, tier) => Math.max(max, tier.percent), 0) : 0;
  const alert: "warn" | "critical" | null = worst >= 90 ? "critical" : worst >= 75 ? "warn" : null;

  return (
    <>
      <SourceCard span={span} glyph={<div className="relative">{glyph}<StaleDot show={view.status === "stale"} /></div>} name={name} title={view.error ?? name} alert={alert} view={view} configured={config.url !== ""} cardRef={cardRef} onOpen={() => setOpen(true)}>
        {payload && (payload.tiers.length > 0 ? <QuotaBody span={span} payload={payload} glyph={glyph} /> : <CounterBody span={span} payload={payload} glyph={glyph} fallbackLabel={name} />)}
      </SourceCard>
      <ConfigFlyout id={id} name={name} hint={hint} cardRef={cardRef} open={open} onClose={() => setOpen(false)} config={config} view={view} onSave={save} />
    </>
  );
}

// ---------------------------------------------------------------- the four tiles

const SAMPLE_TIERS = (rows: Array<[string, string, number, number]>): SourcePayload => ({
  value: null,
  deltaToday: null,
  label: null,
  tiers: rows.map(([key, label, percent, resetHours]) => ({
    key,
    label,
    percent,
    resetsAt: new Date(Date.now() + resetHours * 3_600_000).toISOString(),
  })),
});

const SAMPLE_COUNTER = (value: number, delta: number, label: string): SourcePayload => ({ value, deltaToday: delta, label, tiers: [] });

export function WorkBuddyWidget(props: WidgetProps) {
  return (
    <QuotaSource
      {...props}
      id="workbuddy"
      name="WorkBuddy"
      glyph={<WorkBuddyGlyph />}
      hint="Point this at WorkBuddy's local usage endpoint. 1x1 keeps the window that runs out first, 3x1 lists every window with its reset."
      sample={SAMPLE_TIERS([
        ["session", "Session", 42, 1.5],
        ["weekly", "Weekly", 67, 40],
      ])}
    />
  );
}

export function QoderWidget(props: WidgetProps) {
  return (
    <QuotaSource
      {...props}
      id="qoder"
      name="Qoder"
      glyph={<QoderGlyph />}
      hint="Qoder has no public quota API yet: feed a JSON document with one tier per window (percent, resetsAt) from a small local bridge."
      sample={SAMPLE_TIERS([
        ["fast", "Fast", 38, 2],
        ["monthly", "Monthly", 54, 300],
      ])}
    />
  );
}

export function WeChatWidget(props: WidgetProps) {
  return (
    <CounterSource
      {...props}
      id="wechat"
      name="WeChat"
      glyph={<WeChatGlyph />}
      fallbackLabel="Unread"
      hint="WeChat exposes no public API. A local bridge that reads the unread count (UI Automation, notification hook…) publishes { value, deltaToday } here."
      sample={SAMPLE_COUNTER(4, 2, "Unread")}
    />
  );
}

export function FeishuWidget(props: WidgetProps) {
  return (
    <CounterSource
      {...props}
      id="feishu"
      name="Feishu"
      glyph={<FeishuGlyph />}
      fallbackLabel="Unread"
      hint="Feishu Open Platform needs an app id / secret to sign requests server-side, so the token exchange stays in a local bridge; this tile only reads its JSON."
      sample={SAMPLE_COUNTER(12, 3, "Unread")}
    />
  );
}
