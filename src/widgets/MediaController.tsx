// Windows SMTC "Now Playing": album art, two-line metadata, prev / play-pause / next.
// Liner (tryliner.fun) is prioritized by the backend; when it is the source the card shows a
// subtle "Liner" pill and the artwork focuses the player window (or launches it).
// With artwork the cover fills the whole tile edge to edge (iOS Now Playing): a 350 ms crossfade +
// zoom between tracks, a multi-stop scrim and text shadows keep the controls readable on any cover.
// A seek bar runs along the bottom edge (2x1 / 3x1, players that report a timeline), and the wheel
// over the tile sets the playing app's own volume (its session in the per-app mixer).

import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Music, Pause, PictureInPicture2, Play, SkipBack, SkipForward, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Popover, WidgetCard } from "../components/ui";
import { useI18n } from "../i18n";
import { clamp, formatClock } from "../lib/format";
import { broadcast, errorMessage, ipc, subscribe } from "../lib/ipc";
import { useAmbientColors } from "../lib/useAmbient";
import { useMedia, useNow, usePreview } from "../lib/hooks";
import type { AppAudio, MediaState, WidgetProps } from "../types/winglass";
import { wheelStep } from "./VolumeWidget";

// Detached state + floating window position, shared by the dock and the mini-player window (same origin).
const DETACHED_KEY = "winglass.miniPlayer";
const POSITION_KEY = "winglass.miniPlayer.position";

/** Where the floating player opens next (screen physical px), e.g. under the cursor that tore it off the bar. */
export function setMiniPlayerSpot(x: number, y: number): void {
  localStorage.setItem(POSITION_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
}

export function isMiniPlayerDetached(): boolean {
  return localStorage.getItem(DETACHED_KEY) === "open";
}

/** Detached flag, live across windows: `storage` events only reach the *other* windows, so set it locally too. */
function useDetached(): [boolean, (detached: boolean) => void] {
  const [detached, setDetached] = useState(isMiniPlayerDetached);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => e.key === DETACHED_KEY && setDetached(e.newValue === "open");
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const set = (next: boolean) => {
    if (next) localStorage.setItem(DETACHED_KEY, "open");
    else localStorage.removeItem(DETACHED_KEY);
    setDetached(next);
  };
  return [detached, set];
}

/** `?window=mini-player`: a compact dark pill (cover, title, prev / play / next), floating on the desktop.
 * Drag anywhere but the buttons; the X on hover or a double-click puts it back in the dock. */
export function MiniPlayer() {
  const { t } = useI18n();
  const media = useMedia();
  const [, setDetached] = useDetached();
  // Hoisted (function declaration) so the drop listener above can call it.
  function attach() {
    setDetached(false);
    void ipc.closeWindow("mini-player").catch(() => undefined);
  }
  useEffect(() => {
    const win = getCurrentWindow();
    // shortcut: a saved spot on a monitor that is gone leaves it off-screen, add a bounds check if that bites.
    const saved = localStorage.getItem(POSITION_KEY);
    // Moves until the restored spot is applied are ours, not a drop by the user.
    let restoring = true;
    window.setTimeout(() => (restoring = false), 800);
    if (saved) {
      const { x, y } = JSON.parse(saved) as { x: number; y: number };
      void win.setPosition(new PhysicalPosition(x, y)).catch(() => undefined);
    }
    // Once it rests (no move for 350 ms), tell the dock where it landed: dropped on the bar, it goes back in.
    let rest = 0;
    const off = win.onMoved(({ payload }) => {
      localStorage.setItem(POSITION_KEY, JSON.stringify({ x: payload.x, y: payload.y }));
      window.clearTimeout(rest);
      if (restoring) return;
      rest = window.setTimeout(() => {
        void win.outerSize().then((size) => broadcast("miniplayer:dropped", { x: payload.x, y: payload.y, width: size.width, height: size.height }));
      }, 350);
    });
    // Dropped on the bar: forget the spot (it is in the drop zone), so the next detach opens centred.
    const offAttach = subscribe("miniplayer:attach", () => {
      localStorage.removeItem(POSITION_KEY);
      attach();
    });
    return () => {
      window.clearTimeout(rest);
      offAttach();
      void off.then((f) => f());
    };
  }, []);
  const run = (action: "toggle" | "next" | "previous") => void ipc.mediaCommand(action).catch(() => undefined);
  const playing = media.status === "Playing";
  // Tinted by the cover: its blurred picture fills the pill (bright while playing, dimmed when paused) and
  // its dominant colour lights the rim.
  const [tint] = useAmbientColors(true);
  const ctrl = "relative flex shrink-0 items-center justify-center rounded-full border-none bg-transparent p-0 text-white disabled:opacity-30";
  return (
    <div
      className="group relative flex h-[100dvh] w-full items-center gap-2.5 overflow-hidden rounded-[14px] pl-2.5 pr-3"
      style={{
        background: "rgb(22 22 26 / 0.94)",
        border: `1px solid ${tint ? `color-mix(in oklch, ${tint} 55%, transparent)` : "rgb(255 255 255 / 0.08)"}`,
        boxShadow: tint && playing ? `inset 0 0 18px color-mix(in oklch, ${tint} 35%, transparent)` : "none",
        color: "#fff",
        transition: "border-color 600ms ease, box-shadow 600ms ease",
      }}
      onDoubleClick={(e) => !(e.target as Element).closest("button") && attach()}
      onMouseDown={(e) => {
        if (e.button === 0 && e.detail === 1 && !(e.target as Element).closest("button")) void getCurrentWindow().startDragging();
      }}
    >
      {media.thumbnail && (
        <img
          key={media.thumbnail}
          src={media.thumbnail}
          alt=""
          aria-hidden
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full scale-150 object-cover"
          style={{ filter: "blur(22px) saturate(1.6)", opacity: playing ? 0.85 : 0.35, transition: "opacity 600ms ease" }}
        />
      )}
      {/* Keeps white text readable over any cover. */}
      <div aria-hidden className="pointer-events-none absolute inset-0" style={{ background: "linear-gradient(90deg, rgb(10 10 14 / 0.25), rgb(10 10 14 / 0.55))" }} />
      <div className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-[8px]" style={{ background: "rgb(255 255 255 / 0.08)" }}>
        {media.thumbnail ? <img src={media.thumbnail} alt="" className="h-full w-full object-cover" draggable={false} /> : <Music size={18} opacity={0.6} />}
      </div>
      <div className="relative min-w-0 flex-1 leading-tight" style={{ textShadow: "0 1px 2px rgb(0 0 0 / 0.5)" }}>
        <div className="truncate text-[13px] font-semibold">{media.title || t("media.notPlaying")}</div>
        <div className="truncate text-[11.5px]" style={{ color: "rgb(255 255 255 / 0.6)" }}>{media.artist}</div>
      </div>
      <button className={`${ctrl} h-7 w-7`} disabled={!media.canPrevious} onClick={() => run("previous")} aria-label={t("common.previous")}>
        <SkipBack size={15} fill="currentColor" />
      </button>
      <button className={`${ctrl} h-9 w-9`} style={{ background: "#fff", color: "#111" }} onClick={() => run("toggle")} aria-label={playing ? t("common.pause") : t("common.play")}>
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="translate-x-[1px]" />}
      </button>
      <button className={`${ctrl} h-7 w-7`} disabled={!media.canNext} onClick={() => run("next")} aria-label={t("common.next")}>
        <SkipForward size={15} fill="currentColor" />
      </button>
      <button
        className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full border-none p-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        style={{ background: "rgb(255 255 255 / 0.18)", color: "#fff" }}
        onClick={attach}
        aria-label={t("media.attach")}
        title={t("media.attach")}
      >
        <X size={10} strokeWidth={2.8} />
      </button>
    </div>
  );
}

function sourceName(aumid: string): string {
  const base = aumid.split("!").pop() ?? aumid;
  const name = base.replace(/\.exe$/i, "").split(/[._]/).filter(Boolean).pop() ?? "";
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : "";
}

/** "Spotify.exe" / "chrome" / "MSEdge" -> "spotify" / "chrome" / "msedge". */
function exeKey(name: string): string {
  const base = (name.split("!").pop() ?? name).split(/[\\/]/).pop() ?? "";
  return base.toLowerCase().replace(/\.exe$/, "");
}

/** The mixer entry of the app behind the SMTC session (packaged players may not match). */
function sourceSession(apps: AppAudio[], sourceApp: string): AppAudio | undefined {
  const key = exeKey(sourceApp);
  return key ? apps.find((a) => !a.isSystem && exeKey(a.exe) === key) : undefined;
}

/** Position now: the player's last report advanced by the time spent playing since. */
function livePosition(media: MediaState, now: number): number {
  const elapsed = media.status === "Playing" && media.positionAt > 0 ? Math.max(0, now - media.positionAt) : 0;
  return Math.min(media.durationMs, media.positionMs + elapsed);
}

function SeekBar({ media, onError }: { media: MediaState; onError: (message: string) => void }) {
  const { t } = useI18n();
  const preview = usePreview();
  const playing = media.status === "Playing";
  const now = useNow(playing ? 500 : 30_000);
  // A click shows its target at once, until the player reports the new position.
  const [held, setHeld] = useState<{ ms: number; at: number; reportedAt: number } | null>(null);
  const holding = held && held.reportedAt === media.positionAt && now - held.at < 2500;
  const position = holding ? Math.min(media.durationMs, held.ms + (playing ? now - held.at : 0)) : livePosition(media, now);
  const seek = (ms: number) => {
    const target = clamp(ms, 0, media.durationMs);
    setHeld({ ms: target, at: Date.now(), reportedAt: media.positionAt });
    if (!preview) ipc.mediaSeek(target).catch((e) => onError(errorMessage(e)));
  };
  const label = `${formatClock(position / 1000)} / ${formatClock(media.durationMs / 1000)}`;
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={t("media.seek")}
      aria-valuemin={0}
      aria-valuemax={Math.round(media.durationMs / 1000)}
      aria-valuenow={Math.round(position / 1000)}
      aria-valuetext={label}
      title={label}
      data-no-drag
      className="lb-seek lb-focus"
      onClick={(e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        seek(((e.clientX - r.left) / r.width) * media.durationMs);
      }}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        seek(position + (e.key === "ArrowRight" ? 5000 : -5000));
      }}
    >
      <div className="lb-seek-track">
        <div className="lb-seek-fill" style={{ width: `${media.durationMs > 0 ? (position / media.durationMs) * 100 : 0}%` }} />
      </div>
    </div>
  );
}

/** Wheel over the tile -> the playing app's volume, with a short-lived "Spotify 45 %" badge. */
function useSourceVolume(media: MediaState, onError: (message: string) => void) {
  const preview = usePreview();
  const lastWheel = useRef(0);
  const sessions = useRef<{ list: AppAudio[]; at: number }>({ list: [], at: 0 });
  const [badge, setBadge] = useState<{ name: string; volume: number } | null>(null);
  const hideTimer = useRef<number | null>(null);
  useEffect(() => () => void (hideTimer.current && window.clearTimeout(hideTimer.current)), []);

  const onWheel = async (e: React.WheelEvent) => {
    if (preview || !media.available) return;
    // The dock scrolls horizontally on the wheel: this tile keeps it.
    e.stopPropagation();
    const now = performance.now();
    const step = wheelStep(e.deltaY, now - lastWheel.current);
    lastWheel.current = now;
    if (!step) return;
    if (Date.now() - sessions.current.at > 2000) {
      sessions.current = { list: await ipc.getAudioSessions().catch(() => []), at: Date.now() };
    }
    const app = sourceSession(sessions.current.list, media.sourceApp);
    if (!app) return;
    app.volume = clamp(app.volume + step, 0, 100);
    setBadge({ name: app.name || exeKey(app.exe), volume: app.volume });
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setBadge(null), 1200);
    ipc.setAppVolume(app.pid, app.volume).catch((err) => onError(errorMessage(err)));
  };
  return { onWheel, badge };
}

function VolumeBadge({ badge }: { badge: { name: string; volume: number } | null }) {
  if (!badge) return null;
  return (
    <div aria-live="polite" className="lb-media-volume pointer-events-none">
      <span className="truncate">{badge.name}</span>
      <span className="tabular-nums">{badge.volume}%</span>
    </div>
  );
}

function LinerPill() {
  return (
    <span
      data-testid="liner-pill"
      className="shrink-0 rounded-full px-1.5 font-semibold uppercase tracking-wide"
      style={{
        fontSize: "calc(var(--lb-small) - 2px)",
        lineHeight: "1.55",
        color: "var(--lb-text)",
        background: "color-mix(in srgb, var(--lb-accent) 30%, transparent)",
        boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--lb-accent) 55%, transparent)",
      }}
    >
      Liner
    </span>
  );
}

/** Full-bleed artwork: each new cover crossfades in over the previous one, which is then dropped. */
function CoverArt({ src }: { src: string }) {
  const [layers, setLayers] = useState([{ src, key: 0 }]);
  useEffect(() => {
    setLayers((l) => {
      const top = l[l.length - 1];
      return top.src === src ? l : [top, { src, key: top.key + 1 }];
    });
  }, [src]);
  return layers.map((layer, i) => (
    <img
      key={layer.key}
      src={layer.src}
      alt=""
      draggable={false}
      className="lb-cover"
      onAnimationEnd={i > 0 ? () => setLayers([layer]) : undefined}
    />
  ));
}

export function MediaController({ span }: WidgetProps) {
  const media = useMedia();
  const preview = usePreview();
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const { onWheel, badge } = useSourceVolume(media, setError);
  const playing = media.status === "Playing";
  const idle = !media.available || !media.title;
  // Idle: the artwork launches Liner. Playing: a click on the tile opens the large-cover flyout.
  const artOpensLiner = !preview && idle;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const toggle = preview ? undefined : () => setOpen((o) => !o);
  const [detached, setDetached] = useDetached();
  const detach = () => {
    setOpen(false);
    setDetached(true);
    void ipc.openWindow("mini-player").catch((e) => setError(errorMessage(e)));
  };
  // Pulled out of the bar (DockContainer « tear » drag).
  const detachRef = useRef(detach);
  detachRef.current = detach;
  useEffect(() => (preview ? undefined : subscribe("miniplayer:detach", () => detachRef.current())), [preview]);

  const run = (action: "toggle" | "next" | "previous") => {
    if (preview) return;
    setError(null);
    ipc.mediaCommand(action).catch((e) => setError(errorMessage(e)));
  };

  const openLiner = () => {
    setError(null);
    // "Liner is not installed" is expected for people who use another player: stay quiet.
    ipc.mediaOpenSource().catch((e) => media.isLiner && setError(errorMessage(e)));
  };

  const artInner = media.thumbnail ? (
    <img src={media.thumbnail} alt="" className="h-full w-full object-cover" draggable={false} />
  ) : (
    <Music size={16} className="lb-muted" />
  );
  const artClass = "flex aspect-square h-[calc(100%-8px)] shrink-0 items-center justify-center overflow-hidden rounded-[9px] border-none p-0";
  const art = artOpensLiner ? (
    <button
      data-no-drag
      className={`${artClass} lb-focus`}
      style={{ background: "var(--lb-card-hover)" }}
      title={media.isLiner ? t("media.showLiner") : t("media.openLiner")}
      aria-label={media.isLiner ? t("media.showLiner") : t("media.openLiner")}
      onClick={(e) => {
        e.stopPropagation();
        openLiner();
      }}
    >
      {artInner}
    </button>
  ) : (
    <div className={artClass} style={{ background: "var(--lb-card-hover)" }}>
      {artInner}
    </div>
  );

  // Detached: the tile lives in its floating window, not in the dock.
  if (detached) return null;

  if (idle) {
    return (
      <WidgetCard span={span} padded={false} className="pl-1 pr-2">
        <div className="flex h-full w-full items-center gap-2">
          {art}
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate font-semibold">{t("media.notPlaying")}</div>
            {span !== "1x1" && (
              <div className="truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
                {t("media.hint")}
              </div>
            )}
          </div>
        </div>
      </WidgetCard>
    );
  }

  const playButton = (
    <button
      className="lb-icon-btn pointer-events-auto shrink-0"
      style={{ width: 20, height: 20, background: "var(--lb-accent)", color: "#fff" }}
      onClick={(e) => {
        e.stopPropagation();
        run("toggle");
      }}
      aria-label={playing ? t("common.pause") : t("common.play")}
    >
      {playing ? <Pause size={11} fill="currentColor" /> : <Play size={11} fill="currentColor" className="translate-x-[1px]" />}
    </button>
  );

  const secondLine = media.artist || sourceName(media.sourceApp);
  const state = playing ? t("media.playing") : t("media.paused");
  const transport = (
    <>
      {span !== "1x1" && (
        <button
          className="lb-icon-btn pointer-events-auto h-[18px] w-[18px] shrink-0"
          disabled={!media.canPrevious}
          onClick={(e) => {
            e.stopPropagation();
            run("previous");
          }}
          aria-label={t("common.previous")}
        >
          <SkipBack size={11} fill="currentColor" />
        </button>
      )}
      {playButton}
      {span !== "1x1" && (
        <button
          className="lb-icon-btn pointer-events-auto h-[18px] w-[18px] shrink-0"
          disabled={!media.canNext}
          onClick={(e) => {
            e.stopPropagation();
            run("next");
          }}
          aria-label={t("common.next")}
        >
          <SkipForward size={11} fill="currentColor" />
        </button>
      )}
    </>
  );
  const meta = (
    <div className="min-w-0 flex-1 leading-tight">
      <div className="truncate font-semibold" style={{ fontSize: "calc(var(--lb-font) - 1px)" }}>{media.title}</div>
      <div className="flex min-w-0 items-center gap-1" style={{ fontSize: "calc(var(--lb-small) - 1px)" }}>
        <span className="truncate lb-muted">{secondLine}</span>
        {media.isLiner && span !== "1x1" && <LinerPill />}
      </div>
    </div>
  );

  const seekBar = span !== "1x1" && media.canSeek && media.durationMs > 0 && <SeekBar media={media} onError={setError} />;
  const title = error ?? `${media.title} — ${secondLine} · ${state}\n${t("media.wheelHint")}`;

  const flyout = (
    <Popover anchor={cardRef} open={open} onClose={() => setOpen(false)} width={280} testId="media-flyout">
      <div className="mb-3 flex aspect-square w-full items-center justify-center overflow-hidden rounded-[12px]" style={{ background: "var(--lb-card-hover)" }}>
        {media.thumbnail ? <img src={media.thumbnail} alt="" className="h-full w-full object-cover" draggable={false} /> : <Music size={48} className="lb-muted" />}
      </div>
      <div className="truncate font-semibold">{media.title}</div>
      <div className="mb-3 truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>{secondLine}</div>
      <div className="flex items-center justify-center gap-4">
        <button className="lb-icon-btn lb-focus h-9 w-9" disabled={!media.canPrevious} onClick={() => run("previous")} aria-label={t("common.previous")}>
          <SkipBack size={18} fill="currentColor" />
        </button>
        <button className="lb-icon-btn lb-focus h-11 w-11" style={{ background: "var(--lb-accent)", color: "#fff" }} onClick={() => run("toggle")} aria-label={playing ? t("common.pause") : t("common.play")}>
          {playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" className="translate-x-[1px]" />}
        </button>
        <button className="lb-icon-btn lb-focus h-9 w-9" disabled={!media.canNext} onClick={() => run("next")} aria-label={t("common.next")}>
          <SkipForward size={18} fill="currentColor" />
        </button>
      </div>
      {media.isLiner && (
        <button className="lb-icon-btn lb-focus mt-3 h-8 w-full text-[12px] font-semibold" style={{ background: "var(--lb-track)" }} onClick={openLiner}>
          {t("media.showLiner")}
        </button>
      )}
      <button className="lb-icon-btn lb-focus mt-2 flex h-8 w-full items-center justify-center gap-1.5 text-[12px] font-semibold" style={{ background: "var(--lb-track)" }} onClick={detach}>
        <PictureInPicture2 size={13} strokeWidth={2.4} /> {t("media.detach")}
      </button>
    </Popover>
  );

  if (media.thumbnail) {
    return (
      <>
      <WidgetCard span={span} title={title} onWheel={onWheel} onClick={toggle} cardRef={cardRef} padded={false} className="lb-media-cover cursor-pointer pl-3 pr-2">
        <CoverArt src={media.thumbnail} />
        <div aria-hidden className="lb-cover-scrim" />
        {artOpensLiner && (
          <button
            className="lb-cover-hit lb-focus"
            title={media.isLiner ? t("media.showLiner") : t("media.openLiner")}
            aria-label={media.isLiner ? t("media.showLiner") : t("media.openLiner")}
            onClick={(e) => {
              e.stopPropagation();
              openLiner();
            }}
          />
        )}
        {/* Clicks fall through to the artwork button except on the transport controls. */}
        <div className="pointer-events-none relative flex h-full w-full min-w-0 items-center gap-1">
          {meta}
          {transport}
        </div>
        {seekBar}
        <VolumeBadge badge={badge} />
      </WidgetCard>
      {flyout}
      </>
    );
  }

  return (
    <>
    <WidgetCard span={span} title={title} onWheel={onWheel} onClick={toggle} cardRef={cardRef} padded={false} className="cursor-pointer pl-1 pr-2">
      <div className="flex h-full w-full items-center gap-1">
        {art}
        {meta}
        {transport}
      </div>
      {seekBar}
      <VolumeBadge badge={badge} />
    </WidgetCard>
    {flyout}
    </>
  );
}
