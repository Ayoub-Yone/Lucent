// Shared visual primitives for widgets.

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Settings2 } from "lucide-react";
import { useHitRegion } from "../lib/hitRegions";
import { ipc } from "../lib/ipc";
import { useI18n } from "../i18n";
import { usePreview } from "../lib/hooks";
import { useHub } from "../engine/DataHub";
import { clamp } from "../lib/format";
import type { ProviderId, Span } from "../types/winglass";

export function spanCss(span: Span): CSSProperties {
  const units = span === "1x1" ? 1 : span === "2x1" ? 2 : span === "3x1" ? 3 : 0;
  const height = "calc(var(--lb-height) - 2 * var(--lb-padding))";
  if (!units) return { height };
  return { width: `calc(var(--lb-unit) * ${units} + var(--lb-gap) * ${units - 1})`, height };
}

/**
 * Top-left of a `w`×`h` card opening beside `r` on the screen-centre side of a left / right dock,
 * vertically centred on it and clamped to the window (nothing clips off-screen).
 */
export function placeBeside(r: DOMRect, w: number, h: number, position: "left" | "right", gap = 10): { left: number; top: number } {
  const left = position === "left" ? r.right + gap : r.left - gap - w;
  return {
    left: clamp(left, 8, window.innerWidth - w - 8),
    top: clamp(r.top + r.height / 2 - h / 2, 8, window.innerHeight - h - 8),
  };
}

export function WidgetCard(props: {
  span: Span;
  children: ReactNode;
  onClick?: () => void;
  onWheel?: (e: React.WheelEvent) => void;
  className?: string;
  title?: string;
  cardRef?: RefObject<HTMLDivElement | null>;
  padded?: boolean;
  /** Highlight (AI quota warnings): amber ring for "warn", red for "critical". */
  alert?: "warn" | "critical" | null;
  /** 1x1 only: the capsule hugs its content (`icon` = 4px 7px, `value` = icon + value, 4px 8px) instead of a full unit. */
  fit?: "icon" | "value";
}) {
  const { span, children, onClick, onWheel, className = "", title, cardRef, padded = true, alert } = props;
  const fit = span === "1x1" ? props.fit : undefined;
  return (
    <div
      ref={cardRef}
      title={title}
      onClick={onClick}
      onWheel={onWheel}
      data-alert={alert ?? undefined}
      data-fit={fit}
      className={`lb-card relative flex shrink-0 items-center overflow-hidden ${padded && !fit ? "px-2.5" : ""} ${className}`}
      style={fit ? { height: spanCss(span).height } : spanCss(span)}
    >
      {children}
    </div>
  );
}

export function ProgressBar(props: { value: number; color?: string; height?: number; className?: string }) {
  const { value, color = "var(--lb-accent)", height = 4, className = "" } = props;
  return (
    <div className={`w-full overflow-hidden rounded-full ${className}`} style={{ height, background: "var(--lb-track)" }}>
      <div
        className="h-full rounded-full"
        style={{ width: `${clamp(value, 0, 100)}%`, background: color, transition: "width 600ms cubic-bezier(0.2, 0.8, 0.2, 1)" }}
      />
    </div>
  );
}

export function usageColor(percent: number, base = "var(--lb-green)"): string {
  if (percent >= 90) return "var(--lb-red)";
  if (percent >= 70) return "var(--lb-amber)";
  return base;
}

export function Sparkline(props: { values: number[]; width: number; height: number; color?: string; fill?: boolean; max?: number }) {
  const { values, width, height, color = "var(--lb-accent)", fill = true, max } = props;
  if (values.length < 2) return <svg width={width} height={height} aria-hidden />;
  const hi = max ?? Math.max(...values, 1e-9);
  const lo = max !== undefined ? 0 : Math.min(...values, 0);
  const span = hi - lo || 1;
  const step = width / (values.length - 1);
  const pts = values.map((v, i) => [i * step, height - 1 - ((v - lo) / span) * (height - 2)] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${line} L${width},${height} L0,${height} Z`;
  const gid = `spark-${Math.abs(values.length * 31 + Math.round(hi * 7))}-${width}`;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden style={{ overflow: "visible" }}>
      {fill && (
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.35} />
            <stop offset="100%" stopColor={color} stopOpacity={0} />
          </linearGradient>
        </defs>
      )}
      {fill && <path d={area} fill={`url(#${gid})`} />}
      <path d={line} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function Ring(props: { value: number; size: number; stroke?: number; color?: string; children?: ReactNode }) {
  const { value, size, stroke = 4, color = "var(--lb-accent)", children } = props;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = clamp(value, 0, 100) / 100;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--lb-track)" strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${c * v} ${c}`}
          style={{ transition: "stroke-dasharray 700ms cubic-bezier(0.2, 0.8, 0.2, 1)" }}
        />
      </svg>
      {children && <div className="absolute inset-0 flex items-center justify-center">{children}</div>}
    </div>
  );
}

/** Open Settings on `tab`. The window is created on demand, so the tab travels in its URL; an
 *  already-open window is told to switch by the backend. */
export function openSettings(tab = "general"): void {
  void ipc.openWindow("settings", tab);
}

/** Unconfigured / error states shared by every provider widget. */
export function ProviderState(props: {
  span: Span;
  providerId: ProviderId;
  glyph: ReactNode;
  name: string;
  status: string;
  error: string | null;
  tab?: string;
}) {
  const { span, glyph, name, status, error, tab = "accounts" } = props;
  const preview = usePreview();
  const { t } = useI18n();
  const loading = status === "loading";
  return (
    <WidgetCard span={span} onClick={preview || loading ? undefined : () => openSettings(tab)} title={error ?? undefined}>
      <div className="flex min-w-0 items-center gap-2">
        <div className="shrink-0">{glyph}</div>
        <div className="min-w-0 leading-tight">
          <div className="truncate font-semibold">{name}</div>
          <div className="flex items-center gap-1 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
            {loading ? (
              <span style={{ animation: "lb-pulse 1.4s ease-in-out infinite" }}>{t("common.loading")}</span>
            ) : status === "error" ? (
              <>
                <AlertTriangle size={10} className="shrink-0" style={{ color: "var(--lb-amber)" }} />
                <span className="truncate">{error ?? t("common.error")}</span>
              </>
            ) : (
              <>
                <Settings2 size={10} className="shrink-0" />
                <span className="truncate">{t("common.setup")}</span>
              </>
            )}
          </div>
        </div>
      </div>
    </WidgetCard>
  );
}

const LIQUID_IN_MS = 440;
const LIQUID_OUT_MS = 300;

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The same keyframes played backwards (offsets mirrored). */
function backwards(frames: Keyframe[]): Keyframe[] {
  return frames
    .slice()
    .reverse()
    .map((f) => (typeof f.offset === "number" ? { ...f, offset: 1 - f.offset } : f));
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * « Verre liquide »: the tile swells, a glob of glass pulls away on a sticky neck that stretches and
 * snaps, and the glob spreads into the card in one continuous motion (no droplets, no wobble); on close
 * it pours back into the tile. Head + neck sit in a short-lived fixed layer under one SVG goo filter
 * (blur + alpha threshold = liquid bridges), driven by the Web Animations API: no React render per
 * frame, the layer is gone once the motion ends.
 */
function LiquidFlow(props: {
  anchor: RefObject<HTMLElement | null>;
  card: RefObject<HTMLDivElement | null>;
  surface?: CSSProperties;
  closing: boolean;
  onDone: () => void;
}) {
  const { anchor, card, surface, closing } = props;
  const layer = useRef<HTMLDivElement | null>(null);
  const onDone = useRef(props.onDone);
  onDone.current = props.onDone;
  const filterId = `lb-goo-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  useLayoutEffect(() => {
    const anchorEl = anchor.current;
    const cardEl = card.current;
    const el = layer.current;
    const a = anchorEl?.getBoundingClientRect();
    const p = cardEl?.getBoundingClientRect();
    if (!anchorEl || !cardEl || !el || !a || !p || p.width === 0 || a.width === 0) {
      onDone.current();
      return;
    }
    // Layer = both rects plus room for the goo blur.
    const pad = 32;
    const ox = Math.min(a.left, p.left) - pad;
    const oy = Math.min(a.top, p.top) - pad;
    Object.assign(el.style, {
      left: `${ox}px`,
      top: `${oy}px`,
      width: `${Math.max(a.right, p.right) + pad - ox}px`,
      height: `${Math.max(a.bottom, p.bottom) + pad - oy}px`,
    });
    const tile = { x: a.left - ox, y: a.top - oy, w: a.width, h: a.height };
    const box = { x: p.left - ox, y: p.top - oy, w: p.width, h: p.height };
    const up = box.y + box.h / 2 < tile.y + tile.h / 2;
    const dir = up ? -1 : 1;
    const tileEdge = up ? tile.y : tile.y + tile.h;
    const cardEdge = up ? box.y + box.h : box.y;
    const tileR = parseFloat(getComputedStyle(anchorEl).borderTopLeftRadius) || 12;
    const cardR = parseFloat(getComputedStyle(cardEl).borderTopLeftRadius) || 20;
    const tileCx = tile.x + tile.w / 2;
    const tileCy = tile.y + tile.h / 2;
    const cardCx = box.x + box.w / 2;
    const cardCy = box.y + box.h / 2;
    /** A point `depth` of the card's height in from its edge facing the tile (1 = its far edge). */
    const into = (depth: number) => cardEdge + dir * box.h * depth;

    // Rect keyframe from a centre and a size.
    const rect = (cx: number, cy: number, w: number, h: number, r: number, offset: number): Keyframe => ({
      left: `${cx - w / 2}px`,
      top: `${cy - h / 2}px`,
      width: `${Math.max(0, w)}px`,
      height: `${Math.max(0, h)}px`,
      borderRadius: `${Math.max(0, r)}px`,
      offset,
    });
    // Vertical segment between two y values (the neck).
    const span = (cx: number, y0: number, y1: number, w: number, offset: number) =>
      rect(cx, (y0 + y1) / 2, w, Math.abs(y1 - y0), w / 2, offset);

    // Head: the tile swells a little, a glob pulls away along its path and spreads into the card.
    // Sizes only grow (the glob sits between tile and card, never pinched narrower than the tile), and
    // each pose's time is proportional to the distance it covers, so the speed carries through every
    // pose instead of creeping then jumping (measured: 1 px then 34 px per 20 ms with fixed offsets).
    const globW = lerp(tile.w, box.w * 0.9, 0.35);
    const globH = lerp(tile.h, box.h * 0.8, 0.45);
    const globCy = lerp(tileEdge, into(0.32), 0.7);
    type Pose = [cx: number, cy: number, w: number, h: number, r: number];
    const poses: Pose[] = [
      [tileCx, tileCy, tile.w, tile.h, tileR],
      [tileCx, tileCy + dir * tile.h * 0.08, tile.w * 1.04, tile.h * 1.14, tile.h * 0.55],
      [lerp(tileCx, cardCx, 0.55), globCy, globW, globH, Math.min(globW, globH) / 2],
      [cardCx, into(0.42), box.w * 0.9, box.h * 0.8, cardR * 1.4],
      [cardCx, cardCy, box.w, box.h, cardR],
    ];
    const cost = (a: Pose, b: Pose) => Math.hypot(b[0] - a[0], b[1] - a[1]) + (Math.abs(b[2] - a[2]) + Math.abs(b[3] - a[3])) / 4;
    const lengths = poses.slice(1).map((p, i) => cost(poses[i], p));
    const total = lengths.reduce((s, l) => s + l, 0) || 1;
    const at = poses.map((_, i) => lengths.slice(0, i).reduce((s, l) => s + l, 0) / total);
    const headFrames: Keyframe[] = poses.map(([cx, cy, w, h, r], i) => rect(cx, cy, w, h, r, at[i]));

    // Neck: rooted in the tile, it stretches thin behind the glob, lets go of the tile and is
    // swallowed by the card (timed on the head's poses).
    const neckCx = lerp(tileCx, cardCx, 0.3);
    const neckFrames: Keyframe[] = [
      span(tileCx, tileEdge, tileEdge, tile.w * 0.6, 0),
      span(tileCx, tileEdge + dir * 4, tileEdge - dir * 12, tile.w * 0.5, at[1]),
      span(neckCx, tileEdge + dir * 4, globCy, 18, at[2]),
      span(cardCx, into(0.05), into(0.25), 6, lerp(at[2], at[3], 0.7)),
      span(cardCx, into(0.2), into(0.22), 0, Math.min(0.98, at[3] + 0.04)),
      span(cardCx, into(0.2), into(0.22), 0, 1),
    ];

    // Layer opacity (after the goo filter): the liquid hands over to the real, translucent card.
    const layerIn: Keyframe[] = [{ opacity: 0 }, { opacity: 0.95, offset: 0.1 }, { opacity: 0.95, offset: 0.7 }, { opacity: 0 }];
    const cardIn: Keyframe[] = [
      { opacity: 0, transform: "scale(0.985)" },
      { opacity: 0, transform: "scale(0.985)", offset: 0.55 },
      { opacity: 1, transform: "none" },
    ];

    // One smooth curve over the whole flow, linear between poses: easing each segment made the motion
    // stop and restart at every pose.
    const duration = closing ? LIQUID_OUT_MS : LIQUID_IN_MS;
    const curve = closing ? "cubic-bezier(0.4, 0, 0.7, 0.2)" : "cubic-bezier(0.25, 0.1, 0.25, 1)";
    const play = (target: Element, frames: Keyframe[], extra?: KeyframeAnimationOptions) =>
      target.animate(closing ? backwards(frames) : frames, { duration, easing: curve, fill: "both", ...extra });

    const head = el.querySelector<HTMLElement>(".lb-liquid-blob");
    const neck = el.querySelector<HTMLElement>(".lb-liquid-neck");
    const animations = [
      play(el, layerIn, { easing: "linear" }),
      ...(head ? [play(head, headFrames)] : []),
      ...(neck ? [play(neck, neckFrames)] : []),
      // Opening: the card only appears once the liquid has filled it. Closing: it leaves first.
      play(cardEl, cardIn, { fill: closing ? "forwards" : "backwards" }),
    ];
    // A timer, not `finished`: a paused or replaced animation must never leave the layer stuck on screen.
    const timer = window.setTimeout(() => onDone.current(), duration + 20);
    return () => {
      window.clearTimeout(timer);
      animations.forEach((anim) => anim.cancel());
    };
  }, [anchor, card, closing]);

  const fill = surface?.background ?? "var(--lb-menu)";
  return (
    <div ref={layer} aria-hidden className="lb-liquid" style={{ filter: `url(#${filterId})` }}>
      <svg width="0" height="0" className="absolute">
        <filter id={filterId} x="-10%" y="-10%" width="120%" height="120%" colorInterpolationFilters="sRGB">
          <feGaussianBlur in="SourceGraphic" stdDeviation="6" result="blur" />
          <feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -9" result="goo" />
          <feComposite in="SourceGraphic" in2="goo" operator="atop" />
        </filter>
      </svg>
      <div className="lb-liquid-neck" style={{ background: fill }} />
      <div className="lb-liquid-blob" style={{ background: fill }} />
    </div>
  );
}

/**
 * Popover rendered above (bottom dock) or below (top dock) its anchor, inside the dock window.
 * Opens and closes with the « verre liquide » flow (`LiquidFlow`); reduced motion skips it.
 */
export function Popover(props: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  width: number;
  children: ReactNode;
  /** Custom surface: no default menu background / padding (the caller styles it). */
  surface?: CSSProperties;
  testId?: string;
  scrollToFit?: boolean;
  animate?: boolean;
}) {
  const { anchor, open, onClose, width, children, surface, testId, scrollToFit, animate = true } = props;
  const position = useHub((s) => s.position);
  const ref = useRef<HTMLDivElement | null>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  // Stays mounted through the closing flow; `flow` (re)starts the liquid layer on each open / close.
  const [mounted, setMounted] = useState(open);
  const [flow, setFlow] = useState<"in" | "out" | null>(null);
  const wasOpen = useRef(open);
  // `mounted`: the card is not in the DOM yet on the render where `open` flips, so register once it is.
  useHitRegion(ref, open && mounted, true);

  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    // The liquid glob travels between a tile and a card above / below it: side docks only pop.
    const motion = animate && !prefersReducedMotion() && (position === "bottom" || position === "top");
    if (open) {
      setMounted(true);
      setFlow(motion ? "in" : null);
    } else if (motion) {
      setFlow("out");
    } else {
      setMounted(false);
    }
  }, [open]);

  useLayoutEffect(() => {
    const el = anchor.current;
    if (!open || !el) return;
    let placed = "";
    const place = () => {
      const r = el.getBoundingClientRect();
      const side = position === "left" || position === "right" ? position : null;
      const availableWidth = side === "left" ? window.innerWidth - r.right - 18
        : side === "right" ? r.left - 18 : window.innerWidth - 16;
      const fittedWidth = scrollToFit ? Math.min(width, Math.max(0, availableWidth)) : width;
      const left = clamp(r.left + r.width / 2 - fittedWidth / 2, 8, window.innerWidth - fittedWidth - 8);
      const next: CSSProperties = side
        ? { ...placeBeside(r, fittedWidth, ref.current?.offsetHeight ?? 0, side), width: fittedWidth }
        : position === "bottom"
          ? { left, bottom: window.innerHeight - r.top + 10, width: fittedWidth }
          : { left, top: r.bottom + 10, width: fittedWidth };
      if (scrollToFit || !side) {
        const available = side ? window.innerHeight - 16
          : position === "bottom" ? r.top - 18 : window.innerHeight - r.bottom - 18;
        next.maxHeight = Math.max(0, available);
        next.overflowY = "auto";
      }
      // Scrolling inside the card lands here too: re-render only when the card really has to move.
      const key = JSON.stringify(next);
      if (key === placed) return;
      placed = key;
      setStyle(next);
    };
    place();
    // The tile moves when the dock changes width while the card is open (an app opens, another
    // screen / DPI relayout): follow it. Event-driven, no per-frame measuring.
    const resized = new ResizeObserver(place);
    resized.observe(el.closest(".lb-pill") ?? document.documentElement, { box: "border-box" });
    // Beside a side dock the card is centred on its tile: re-centre when its content grows.
    if (ref.current) resized.observe(ref.current, { box: "border-box" });
    window.addEventListener("resize", place);
    // A full dock scrolls its strip under the wheel: scroll events do not bubble, so capture them.
    window.addEventListener("scroll", place, true);
    return () => {
      resized.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, anchor, width, position, mounted, scrollToFit]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      // A context menu opened from inside the popover (portaled to <body>) belongs to it.
      if (ref.current?.contains(target) || anchor.current?.contains(target) || (target as Element).closest?.('[role="menu"]')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onBlur = () => onClose();
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, onClose, anchor]);

  const positioned = style.visibility !== "hidden";
  if (!mounted || (!open && !positioned)) return null;
  const closing = !open;
  return createPortal(
    <>
      <div
        ref={ref}
        // A closing card is already gone for queries and the pointer; only its picture remains.
        data-testid={closing ? undefined : testId}
        // Always set: dropping it after the flow would restart the CSS pop-in and flash the card.
        data-liquid=""
        className={surface ? "lb-pop fixed z-50" : "lb-menu lb-pop fixed z-50 p-3"}
        style={{
          ...surface,
          ...style,
          transformOrigin: { bottom: "bottom center", top: "top center", left: "center left", right: "center right" }[position],
          color: "var(--lb-text)",
          pointerEvents: closing ? "none" : undefined,
        }}
        onPointerDown={(e) => e.stopPropagation()}
        // Portaled, but React still bubbles to the dock: the wheel must scroll the popover, not the dock.
        onWheel={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        {children}
      </div>
      {positioned && flow && (
        <LiquidFlow
          key={flow}
          anchor={anchor}
          card={ref}
          surface={surface}
          closing={flow === "out"}
          onDone={() => (flow === "out" ? setMounted(false) : setFlow(null))}
        />
      )}
    </>,
    document.body,
  );
}

// ---------------------------------------------------------------- provider glyphs (original artwork)

function Tile(props: { bg: string; children: ReactNode; size?: number }) {
  const size = props.size ?? 22;
  return (
    <div className="flex shrink-0 items-center justify-center rounded-[7px]" style={{ width: size, height: size, background: props.bg }}>
      {props.children}
    </div>
  );
}

export function BrandGlyph(props: { id: string; size?: number }) {
  const s = props.size ?? 22;
  const inner = Math.round(s * 0.64);
  switch (props.id) {
    case "claude":
      return (
        <Tile bg="#D97757" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round">
            {Array.from({ length: 8 }, (_, i) => {
              const a = (i * Math.PI) / 4;
              return <line key={i} x1={12 + Math.cos(a) * 3} y1={12 + Math.sin(a) * 3} x2={12 + Math.cos(a) * 10} y2={12 + Math.sin(a) * 10} />;
            })}
          </svg>
        </Tile>
      );
    case "gemini":
      return (
        <Tile bg="linear-gradient(135deg,#4F8DF7,#9B72F2 60%,#D96570)" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24">
            <path d="M12 1.5c.6 5.6 4.9 9.9 10.5 10.5-5.6.6-9.9 4.9-10.5 10.5C11.4 16.9 7.1 12.6 1.5 12 7.1 11.4 11.4 7.1 12 1.5z" fill="#fff" />
          </svg>
        </Tile>
      );
    case "chatgpt":
      return (
        <Tile bg="#10A37F" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
            <path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" />
            <circle cx="12" cy="12" r="2.6" />
          </svg>
        </Tile>
      );
    case "grok":
      return (
        <Tile bg="#111" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round">
            <circle cx="12" cy="12" r="8" />
            <line x1="6" y1="18" x2="18" y2="6" />
          </svg>
        </Tile>
      );
    case "deepseek":
      return (
        <Tile bg="#4D6BFE" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round">
            <path d="M3 14c3-5 6-5 9 0s6 5 9 0" />
            <circle cx="17" cy="8" r="1.2" fill="#fff" />
          </svg>
        </Tile>
      );
    case "glm":
      return (
        <Tile bg="#1F2A44" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#8AB4FF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 6h12L6 18h12" />
          </svg>
        </Tile>
      );
    case "stripe":
      return <Letter bg="#635BFF" letter="S" size={s} />;
    case "polar":
      return (
        <Tile bg="#0B0B0F" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
            <circle cx="12" cy="12" r="8" />
            <ellipse cx="12" cy="12" rx="3.5" ry="8" />
          </svg>
        </Tile>
      );
    case "dodo":
      return <Letter bg="#F5B100" letter="D" size={s} color="#111" />;
    case "datafast":
      return (
        <Tile bg="#E5484D" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff">
            <path d="M13 2L4 14h7l-1 8 9-12h-7z" />
          </svg>
        </Tile>
      );
    case "gmail":
      return (
        <Tile bg="#fff" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" strokeWidth="2.4" strokeLinejoin="round">
            <path d="M3 6.5V18h4V10l5 4 5-4v8h4V6.5l-9 6.5z" stroke="#EA4335" />
          </svg>
        </Tile>
      );
    case "x":
      return <Letter bg="#000" letter="𝕏" size={s} />;
    case "youtube":
      return (
        <Tile bg="#FF0033" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff">
            <path d="M9 7.5v9l7.5-4.5z" />
          </svg>
        </Tile>
      );
    case "instagram":
      return (
        <Tile bg="linear-gradient(45deg,#FEDA75,#FA7E1E 30%,#D62976 60%,#962FBF 85%,#4F5BD5)" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2">
            <rect x="4" y="4" width="16" height="16" rx="5" />
            <circle cx="12" cy="12" r="3.6" />
            <circle cx="17" cy="7" r="0.8" fill="#fff" />
          </svg>
        </Tile>
      );
    case "tiktok":
      return (
        <Tile bg="#000" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="#fff">
            <path d="M16.6 3c.4 2.3 1.8 3.8 4.1 4v3.1a7.4 7.4 0 0 1-4-1.2v6.3a5.8 5.8 0 1 1-5.8-5.8c.3 0 .6 0 .9.1v3.2a2.7 2.7 0 1 0 1.8 2.5V3z" />
          </svg>
        </Tile>
      );
    case "github":
      return (
        <Tile bg="#24292F" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round">
            <circle cx="12" cy="10" r="6" />
            <path d="M9 21v-3.5M15 21v-3.5M9 17.5c-3 .7-4-1-4.5-2" />
          </svg>
        </Tile>
      );
    case "leetcode":
      return (
        <Tile bg="#1A1A1A" size={s}>
          <svg width={inner} height={inner} viewBox="0 0 24 24" fill="none" stroke="#FFA116" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 4L7 11.5l7 7.5" />
            <path d="M10 12h9" stroke="#B3B3B3" />
          </svg>
        </Tile>
      );
    default:
      return <Letter bg="var(--lb-card-hover)" letter={props.id.slice(0, 1).toUpperCase()} size={s} />;
  }
}

function Letter(props: { bg: string; letter: string; size: number; color?: string }) {
  return (
    <Tile bg={props.bg} size={props.size}>
      <span style={{ color: props.color ?? "#fff", fontWeight: 800, fontSize: props.size * 0.56, lineHeight: 1 }}>{props.letter}</span>
    </Tile>
  );
}
