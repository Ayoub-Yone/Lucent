// WorkBuddy widget: session and weekly quota read from WorkBuddy's local usage endpoint.
//
// Everything a Lucent widget needs is in this one file: the data hook, the three span layouts and
// the degraded states (loading / offline / stale). It talks to a plain HTTP endpoint instead of the
// Rust provider pipeline, so it needs no settings page, no secret and no `cargo` change;
// `docs/workbuddy-widget.md` shows how to promote it to a first-class provider later.

import { AlertTriangle, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ProgressBar, WidgetCard, usageColor } from "../components/ui";
import { useI18n } from "../i18n";
import { formatPercent, formatResetIn } from "../lib/format";
import { ipc } from "../lib/ipc";
import { useNow, usePreview } from "../lib/hooks";
import type { AiUsageData, UsageTier, WidgetProps } from "../types/lucent";

/**
 * Where the numbers come from. Override per machine without rebuilding:
 * `localStorage.setItem("wb.usageUrl", "http://127.0.0.1:9000/usage")`.
 */
const DEFAULT_URL = "http://127.0.0.1:8765/v1/usage";
const POLL_MS = 60_000;
const CACHE_KEY = "wb-usage-cache";
const URL_KEY = "wb.usageUrl";
const OPEN_TARGET = "https://www.workbuddy.cn";

export function usageUrl(): string {
  try {
    return window.localStorage.getItem(URL_KEY)?.trim() || DEFAULT_URL;
  } catch {
    return DEFAULT_URL;
  }
}

/** Last successful payload: a cold start shows real numbers instead of a loader. */
function readCache(): AiUsageData | null {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AiUsageData;
    return Array.isArray(parsed?.tiers) && parsed.tiers.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** The endpoint is a teammate's job: accept the `AiUsageData` shape, tolerate missing fields. */
function normalize(raw: unknown): AiUsageData {
  const body = (raw ?? {}) as Partial<AiUsageData> & { tiers?: unknown };
  const tiers = Array.isArray(body.tiers) ? body.tiers : [];
  return {
    provider: body.provider ?? "WorkBuddy",
    plan: body.plan ?? null,
    tiers: tiers
      .map((t) => {
        const tier = t as Partial<UsageTier>;
        return {
          key: tier.key ?? "",
          // A backend that sends 0..1 instead of 0..100 must not draw an empty bar.
          percent: Math.max(0, Math.min(100, Number(tier.percent ?? 0) * (Number(tier.percent) <= 1 ? 100 : 1))),
          label: tier.label ?? tier.key ?? "",
          resetsAt: tier.resetsAt ?? null,
          windowSeconds: tier.windowSeconds ?? null,
        };
      })
      .filter((t) => t.key),
  };
}

interface UsageState {
  data: AiUsageData | null;
  error: string | null;
  loading: boolean;
  /** True while `data` is the cached payload of an earlier session. */
  stale: boolean;
}

/**
 * Poll the endpoint every minute. Keeps the previous numbers when a refresh fails — a dock tile
 * that blanks out on one dropped request is worse than a slightly old percentage.
 */
function useWorkBuddyUsage(): UsageState {
  const [state, setState] = useState<UsageState>(() => {
    const cached = readCache();
    return { data: cached, error: null, loading: !cached, stale: !!cached };
  });

  useEffect(() => {
    let alive = true;
    let first = true;
    const run = () =>
      fetch(usageUrl(), { headers: { Accept: "application/json" } })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((body: unknown) => {
          if (!alive) return;
          const data = normalize(body);
          try {
            window.localStorage.setItem(CACHE_KEY, JSON.stringify(data));
          } catch {
            /* storage full or unavailable: the in-memory value still renders */
          }
          setState({ data, error: null, loading: false, stale: false });
        })
        .catch((e: unknown) => {
          if (!alive) return;
          setState((prev) => ({
            ...prev,
            loading: false,
            error: e instanceof Error ? e.message : String(e),
          }));
        })
        .finally(() => {
          first = false;
        });
    void run();
    const timer = window.setInterval(() => {
      // Nothing to show anyway while the dock hides behind a fullscreen app.
      if (document.visibilityState === "visible" || first) void run();
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  return state;
}

/** Session first, then the longest window: the order the tile reads them in. */
function orderedTiers(tiers: UsageTier[]): UsageTier[] {
  const weekly = tiers.filter((t) => (t.windowSeconds ?? 0) >= 86_400).sort((a, b) => (b.windowSeconds ?? 0) - (a.windowSeconds ?? 0));
  const short = tiers.filter((t) => (t.windowSeconds ?? 0) < 86_400);
  return [...short, ...weekly].slice(0, 2);
}

function glyph(alert: boolean) {
  return (
    <div
      className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[7px]"
      style={{ background: "var(--lb-accent)" }}
    >
      {alert ? <AlertTriangle size={13} color="#fff" strokeWidth={2.6} /> : <Sparkles size={13} color="#fff" strokeWidth={2.4} />}
    </div>
  );
}

export function WorkBuddyWidget({ span }: WidgetProps) {
  const { t } = useI18n();
  const preview = usePreview();
  const now = useNow(30_000);
  const live = useWorkBuddyUsage();

  // The picker previews a widget that is not configured yet: show the shape of the real thing.
  const data = useMemo(() => {
    if (live.data) return live.data;
    if (!preview) return null;
    return {
      provider: "WorkBuddy",
      plan: "Pro",
      tiers: [
        { key: "session", label: t("workbuddy.session"), percent: 38, resetsAt: new Date(Date.now() + 2.4 * 3_600_000).toISOString(), windowSeconds: 18_000 },
        { key: "weekly", label: t("workbuddy.weekly"), percent: 64, resetsAt: new Date(Date.now() + 3.2 * 86_400_000).toISOString(), windowSeconds: 604_800 },
      ],
    } satisfies AiUsageData;
  }, [live.data, preview, t]);

  const open = () => {
    if (!preview) void ipc.openTarget(OPEN_TARGET).catch(() => undefined);
  };

  // ---------------------------------------------------------------- no data yet
  if (!data) {
    const failed = !live.loading && !!live.error;
    return (
      <WidgetCard span={span} onClick={preview ? undefined : open} title={live.error ?? undefined}>
        <div className="flex min-w-0 items-center gap-2">
          {glyph(failed)}
          <div className="min-w-0 leading-tight">
            <div className="truncate font-semibold">WorkBuddy</div>
            <div className="flex items-center gap-1 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
              {failed ? (
                <>
                  <AlertTriangle size={10} className="shrink-0" style={{ color: "var(--lb-amber)" }} />
                  <span className="truncate">{t("workbuddy.offline")}</span>
                </>
              ) : (
                <span style={{ animation: "lb-pulse 1.4s steps(10) infinite" }}>{t("common.loading")}</span>
              )}
            </div>
          </div>
        </div>
      </WidgetCard>
    );
  }

  // ---------------------------------------------------------------- data
  const tiers = orderedTiers(data.tiers);
  if (tiers.length === 0) {
    return (
      <WidgetCard span={span} title={live.error ?? undefined}>
        <div className="flex min-w-0 items-center gap-2">
          {glyph(true)}
          <div className="min-w-0 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
            {t("workbuddy.offline")}
          </div>
        </div>
      </WidgetCard>
    );
  }
  const tight = tiers.reduce((m, tier) => (tier.percent > m.percent ? tier : m), tiers[0]);
  const worst = tight.percent;
  const alert: "warn" | "critical" | null = worst >= 90 ? "critical" : worst >= 75 ? "warn" : null;
  const label = (tier: UsageTier) =>
    tier.key === "session" ? t("workbuddy.session") : tier.key === "weekly" ? t("workbuddy.weekly") : tier.label;

  const title = `${data.provider}${data.plan ? ` · ${data.plan}` : ""} · ${tiers
    .map((tier) => `${tier.label} ${formatPercent(tier.percent)}`)
    .join(" · ")}${live.error ? ` — ${live.error}` : ""}`;

  // 1x1: one number, the tightest window, plus when it resets.
  if (span === "1x1") {
    return (
      <WidgetCard span={span} title={title} onClick={open} alert={alert}>
        <div className="flex min-w-0 items-center gap-1.5">
          {glyph(alert !== null)}
          <div className="min-w-0 leading-none">
            <div className="font-semibold tabular-nums" style={{ color: usageColor(worst), fontSize: "var(--lb-large, 17px)" }}>
              {formatPercent(worst)}
            </div>
            {tight.resetsAt && (
              <div className="truncate lb-muted tabular-nums" style={{ fontSize: "var(--lb-small)" }}>
                {formatResetIn(tight.resetsAt, now)}
              </div>
            )}
          </div>
        </div>
      </WidgetCard>
    );
  }

  // 2x1 / 3x1: one slim bar per window, labelled at 3x1.
  return (
    <WidgetCard span={span} title={title} onClick={open} alert={alert}>
      <div className="flex w-full min-w-0 items-center gap-2">
        <div className="relative">
          {glyph(alert !== null)}
          {live.stale && (
            <span
              className="absolute -end-1 -top-1 h-1.5 w-1.5 rounded-full"
              style={{ background: "var(--lb-amber)" }}
              title={t("workbuddy.stale")}
            />
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-[3px]">
          {tiers.map((tier) => (
            <div key={tier.key} className="flex min-w-0 items-center gap-1.5">
              {span === "3x1" && (
                <span className="w-[42px] shrink-0 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
                  {label(tier)}
                </span>
              )}
              <ProgressBar value={tier.percent} color={usageColor(tier.percent)} height={3} />
              <span className="shrink-0 tabular-nums" style={{ fontSize: "var(--lb-small)", color: usageColor(tier.percent) }}>
                {formatPercent(tier.percent)}
              </span>
              {span === "3x1" && tier.resetsAt && (
                <span className="w-[52px] shrink-0 truncate text-end lb-muted tabular-nums" style={{ fontSize: "var(--lb-small)" }}>
                  {formatResetIn(tier.resetsAt, now)}
                </span>
              )}
            </div>
          ))}
        </div>
        {live.error && (
          <RefreshCw size={11} className="shrink-0" style={{ color: "var(--lb-amber)" }} aria-hidden />
        )}
      </div>
    </WidgetCard>
  );
}
