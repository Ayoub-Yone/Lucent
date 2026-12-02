// System telemetry & quick toggles: Wi-Fi / Bluetooth / Hotspot / Focus (DND) pills, live
// sparklines for CPU, RAM, GPU, CPU temperature, network, battery, free storage, keyboard layout.
// Clicking a hardware tile opens the system monitor flyout: the last minute in charts, per-core
// load, the apps using the most memory, VRAM and every fixed drive.

import {
  ArrowDown,
  ArrowUp,
  BatteryCharging,
  BatteryFull,
  BatteryLow,
  BatteryMedium,
  Bluetooth,
  Cpu,
  Gpu,
  HardDrive,
  Keyboard,
  MemoryStick,
  Moon,
  RadioTower,
  Thermometer,
  EthernetPort,
  Wifi,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Popover, ProgressBar, Sparkline, WidgetCard, usageColor } from "../components/ui";
import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { formatBytesPerSecond, formatGb, formatPercent } from "../lib/format";
import { errorMessage, ipc } from "../lib/ipc";
import { patchSettings, usePolled, usePreview, useSettings, useTelemetry } from "../lib/hooks";
import type { SystemDetails, TelemetrySample, TopProcesses, WidgetProps } from "../types/winglass";

// ---------------------------------------------------------------- quick toggles

function TogglePill(props: { icon: LucideIcon; label: string; on: boolean | null; busy: boolean; onClick: () => void; showLabel: boolean; title?: string }) {
  const { icon: Icon, label, on, busy, onClick, showLabel } = props;
  const { t } = useI18n();
  const unavailable = on === null;
  const title = props.title ?? (unavailable ? t("toggle.unavailable", { label }) : on ? t("toggle.on", { label }) : t("toggle.off", { label }));
  return (
    <button
      className="lb-icon-btn lb-focus flex h-full min-w-0 flex-1 flex-col gap-0.5 rounded-[10px]"
      title={title}
      aria-label={title}
      disabled={unavailable || busy}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      style={{
        background: on ? "var(--lb-accent)" : "transparent",
        color: on ? "#fff" : unavailable ? "var(--lb-faint)" : "var(--lb-text)",
        opacity: busy ? 0.6 : 1,
      }}
    >
      <Icon size={15} strokeWidth={2.2} />
      {showLabel && <span className="max-w-full truncate px-0.5" style={{ fontSize: "calc(var(--lb-small) - 1px)", lineHeight: 1.1 }}>{label}</span>}
    </button>
  );
}

export type RadioKey = "wifi" | "bluetooth" | "hotspot";

/** Radio states from telemetry with optimistic toggling (Quick Toggles widget + Windows-button menu). */
export function useRadios() {
  const telemetry = useTelemetry();
  const { t } = useI18n();
  const preview = usePreview();
  const [busy, setBusy] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const radios = telemetry[telemetry.length - 1]?.radios ?? { wifi: null, bluetooth: null, hotspot: null };

  const state = (key: RadioKey) => (key in optimistic ? optimistic[key] : radios[key]);

  const toggle = async (key: RadioKey) => {
    if (preview) return;
    const next = !state(key);
    setBusy(key);
    setOptimistic((o) => ({ ...o, [key]: next }));
    try {
      if (key === "hotspot") await ipc.setHotspot(next);
      else await ipc.setRadio(key, next);
    } catch (err) {
      void ipc.pushToast({ id: `toggle-${key}`, kind: "system", title: t("toggle.failed", { label: t(`toggle.${key}`) }), subtitle: errorMessage(err) });
    } finally {
      setBusy(null);
      // Let the next telemetry sample become the source of truth again.
      window.setTimeout(() => setOptimistic((o) => {
        const copy = { ...o };
        delete copy[key];
        return copy;
      }), 3000);
    }
  };

  return { state, toggle, busy, last: telemetry[telemetry.length - 1] };
}

export function QuickTogglesWidget({ span }: WidgetProps) {
  const { t } = useI18n();
  const settings = useSettings();
  const preview = usePreview();
  const { state, toggle, busy, last } = useRadios();

  const showLabel = span === "3x1";
  // Network pill: icon + tooltip follow the active connection; the click still toggles the Wi-Fi radio.
  const networkType = last?.networkType ?? "wifi";
  const adapter = last?.networkAdapter ?? null;
  const network =
    networkType === "ethernet"
      ? { icon: EthernetPort, label: adapter ?? "Ethernet", title: t("network.ethernet", { name: adapter ?? "Ethernet" }) }
      : networkType === "disconnected"
        ? { icon: WifiOff, label: t("toggle.wifi"), title: `${t("network.offline")} · ${state("wifi") ? t("toggle.on", { label: t("toggle.wifi") }) : t("toggle.off", { label: t("toggle.wifi") })}` }
        : { icon: Wifi, label: t("toggle.wifi"), title: adapter ? t("network.wifi", { name: adapter }) : undefined };
  return (
    <WidgetCard span={span} padded={false} className="gap-1 p-1">
      <TogglePill
        icon={network.icon}
        label={network.label}
        title={network.title}
        on={state("wifi")}
        busy={busy === "wifi"}
        onClick={() => void toggle("wifi")}
        showLabel={showLabel}
      />
      <TogglePill icon={Bluetooth} label={t("toggle.bluetooth")} on={state("bluetooth")} busy={busy === "bluetooth"} onClick={() => void toggle("bluetooth")} showLabel={showLabel} />
      <TogglePill icon={RadioTower} label={t("toggle.hotspot")} on={state("hotspot")} busy={busy === "hotspot"} onClick={() => void toggle("hotspot")} showLabel={showLabel} />
      <TogglePill
        icon={Moon}
        label={t("toggle.focus")}
        on={settings?.doNotDisturb ?? false}
        busy={false}
        showLabel={showLabel}
        onClick={() => !preview && void patchSettings((s) => ({ ...s, doNotDisturb: !s.doNotDisturb }))}
      />
    </WidgetCard>
  );
}

// ---------------------------------------------------------------- hardware metrics

interface MetricSpec {
  icon: LucideIcon;
  label: TranslationKey;
  color: string;
  value: (s: TelemetrySample) => number | null;
  format: (s: TelemetrySample, t: Translate) => ReactNode;
  max?: (s: TelemetrySample) => number;
}

function batteryIcon(s: TelemetrySample): LucideIcon {
  if (s.charging) return BatteryCharging;
  const p = s.batteryPercent ?? 100;
  return p > 70 ? BatteryFull : p > 30 ? BatteryMedium : BatteryLow;
}

/** Network tile: the connection it measures (Wi-Fi, Ethernet or offline), icon + tooltip. */
function networkStatus(s: TelemetrySample, t: Translate): { icon: LucideIcon; text: string } {
  const name = s.networkAdapter;
  if (s.networkType === "ethernet") return { icon: EthernetPort, text: t("network.ethernet", { name: name ?? "Ethernet" }) };
  if (s.networkType === "disconnected") return { icon: WifiOff, text: t("network.offline") };
  return { icon: Wifi, text: name ? t("network.wifi", { name }) : t("toggle.wifi") };
}

const METRICS: Record<string, MetricSpec> = {
  cpu: { icon: Cpu, label: "metric.cpu", color: "var(--lb-accent)", value: (s) => s.cpuPercent, format: (s) => formatPercent(s.cpuPercent), max: () => 100 },
  ram: {
    icon: MemoryStick,
    label: "metric.ram",
    color: "var(--lb-purple)",
    value: (s) => s.ramUsedGb,
    format: (s) => formatGb(Number(s.ramUsedGb.toFixed(1))),
    max: (s) => s.ramTotalGb,
  },
  gpu: {
    icon: Gpu,
    label: "metric.gpu",
    color: "var(--lb-green)",
    value: (s) => s.gpuPercent,
    format: (s) => (s.gpuPercent === null ? "—" : formatPercent(s.gpuPercent)),
    max: () => 100,
  },
  temp: {
    icon: Thermometer,
    label: "metric.temp",
    color: "var(--lb-amber)",
    value: (s) => s.cpuTempC,
    format: (s) => (s.cpuTempC === null ? "—" : `${Math.round(s.cpuTempC)}°C`),
  },
  network: {
    icon: ArrowDown,
    label: "metric.network",
    color: "var(--lb-green)",
    value: (s) => s.netDownBps,
    format: (s) => (
      <span className="flex flex-col leading-[1.05]" style={{ fontSize: "var(--lb-small)" }}>
        <span className="flex items-center gap-0.5">
          <ArrowDown size={9} />
          {formatBytesPerSecond(s.netDownBps)}
        </span>
        <span className="flex items-center gap-0.5 lb-muted">
          <ArrowUp size={9} />
          {formatBytesPerSecond(s.netUpBps)}
        </span>
      </span>
    ),
  },
  battery: {
    icon: BatteryFull,
    label: "metric.battery",
    color: "var(--lb-green)",
    value: (s) => s.batteryPercent,
    format: (s, t) => (s.batteryPercent === null ? t("metric.plugged") : formatPercent(s.batteryPercent)),
    max: () => 100,
  },
  storage: {
    icon: HardDrive,
    label: "metric.storage",
    color: "var(--lb-accent)",
    value: (s) => s.diskFreeGb,
    format: (s) => formatGb(s.diskFreeGb),
    max: (s) => s.diskTotalGb,
  },
};

const GIB = 1024 ** 3;

/** Flyout data, refreshed every 2 s while it is open. */
function useSystemDetails(open: boolean): SystemDetails | null {
  const [details, setDetails] = useState<SystemDetails | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = () => void ipc.systemDetails().then((d) => alive && setDetails(d)).catch(() => undefined);
    load();
    const timer = window.setInterval(load, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [open]);
  return details;
}

function MonitorBlock(props: { icon: LucideIcon; color: string; title: string; value: ReactNode; children: ReactNode; wide?: boolean }) {
  const { icon: Icon, color, title, value, children, wide } = props;
  return (
    <section className={`min-w-0 rounded-[8px] p-2.5 ${wide ? "col-span-2" : ""}`} style={{ background: "var(--lb-card)" }}>
      <header className="mb-1.5 flex items-center gap-1.5">
        <Icon size={13} strokeWidth={2.4} style={{ color }} className="shrink-0" />
        <span className="truncate text-[11.5px] font-semibold">{title}</span>
        <span className="ml-auto shrink-0 text-[11.5px] font-semibold tabular-nums">{value}</span>
      </header>
      {children}
    </section>
  );
}

const CHART_W = 168;

/** « Moniteur système »: the last minute of telemetry plus a 2 s details snapshot. */
function SystemMonitorPanel({ history, open }: { history: TelemetrySample[]; open: boolean }) {
  const { t } = useI18n();
  const details = useSystemDetails(open);
  const last = history[history.length - 1];
  if (!last) return <div className="py-6 text-center text-[12px] lb-muted">{t("common.loading")}</div>;
  const series = (f: (s: TelemetrySample) => number | null) => history.map(f).filter((v): v is number => v !== null);
  const cores = details?.cores ?? [];
  const topMax = details?.topMemory[0]?.bytes ?? 1;
  return (
    <div data-testid="system-monitor">
      <div className="mb-2 flex items-baseline justify-between">
        <span className="font-semibold">{t("monitor.title")}</span>
        <span className="text-[11px] lb-faint">{t("monitor.lastMinute")}</span>
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <MonitorBlock icon={Cpu} color="var(--lb-accent)" title={t("metric.cpu")} value={formatPercent(last.cpuPercent)}>
          <Sparkline values={series((s) => s.cpuPercent)} width={CHART_W} height={34} max={100} />
          {cores.length > 0 && (
            <div className="mt-1.5 flex h-[22px] items-end gap-[2px]" role="img" aria-label={t("monitor.cores", { n: cores.length })} title={t("monitor.cores", { n: cores.length })}>
              {cores.map((c, i) => (
                <span key={i} className="min-w-[2px] flex-1 rounded-[2px]" style={{ height: `${Math.max(8, c)}%`, background: usageColor(c, "var(--lb-accent)") }} />
              ))}
            </div>
          )}
        </MonitorBlock>
        <MonitorBlock icon={MemoryStick} color="var(--lb-purple)" title={t("metric.ram")} value={`${formatGb(last.ramUsedGb)} / ${formatGb(last.ramTotalGb)}`}>
          <Sparkline values={series((s) => s.ramUsedGb)} width={CHART_W} height={34} color="var(--lb-purple)" max={last.ramTotalGb} />
          <div className="mt-1.5 text-[10.5px] tabular-nums lb-faint">{formatPercent(last.ramPercent)}</div>
        </MonitorBlock>
        {last.gpuPercent !== null && (
          <MonitorBlock icon={Gpu} color="var(--lb-green)" title={details?.gpuName ?? t("metric.gpu")} value={formatPercent(last.gpuPercent)}>
            <Sparkline values={series((s) => s.gpuPercent)} width={CHART_W} height={34} color="var(--lb-green)" max={100} />
            {last.vramUsedGb !== null && last.vramTotalGb !== null && (
              <div className="mt-1.5">
                <ProgressBar value={(last.vramUsedGb / last.vramTotalGb) * 100} color="var(--lb-green)" height={4} />
                <div className="mt-1 text-[10.5px] tabular-nums lb-faint">{t("monitor.vram", { used: formatGb(last.vramUsedGb), total: formatGb(last.vramTotalGb) })}</div>
              </div>
            )}
          </MonitorBlock>
        )}
        <MonitorBlock
          icon={ArrowDown}
          color="var(--lb-green)"
          title={t("metric.network")}
          value=""
        >
          <Sparkline values={series((s) => s.netDownBps)} width={CHART_W} height={20} color="var(--lb-green)" />
          <div className="mt-1">
            <Sparkline values={series((s) => s.netUpBps)} width={CHART_W} height={14} color="var(--lb-accent)" />
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[10.5px] tabular-nums">
            <span className="flex items-center gap-0.5" style={{ color: "var(--lb-green)" }}><ArrowDown size={10} strokeWidth={2.6} />{formatBytesPerSecond(last.netDownBps)}</span>
            <span className="flex items-center gap-0.5" style={{ color: "var(--lb-accent)" }}><ArrowUp size={10} strokeWidth={2.6} />{formatBytesPerSecond(last.netUpBps)}</span>
          </div>
        </MonitorBlock>
        <MonitorBlock icon={MemoryStick} color="var(--lb-purple)" title={t("monitor.topApps")} value="" wide>
          {details ? (
            <ul className="flex flex-col gap-1">
              {details.topMemory.map((p) => (
                <li key={p.name} className="flex items-center gap-2 text-[11.5px]">
                  <span className="w-[120px] shrink-0 truncate" title={p.processes > 1 ? `${p.name} (${p.processes})` : p.name}>{p.name}</span>
                  <span className="h-[4px] min-w-0 flex-1 overflow-hidden rounded-full" style={{ background: "var(--lb-track)" }}>
                    <span className="block h-full rounded-full" style={{ width: `${(p.bytes / topMax) * 100}%`, background: "var(--lb-purple)" }} />
                  </span>
                  <span className="w-[56px] shrink-0 text-right tabular-nums lb-muted">{formatGb(p.bytes / GIB)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-[11px] lb-faint">{t("common.loading")}</div>
          )}
        </MonitorBlock>
        <MonitorBlock icon={HardDrive} color="var(--lb-accent)" title={t("monitor.disks")} value="" wide>
          <ul className="flex flex-col gap-1.5">
            {(details?.drives ?? [{ root: "", freeGb: last.diskFreeGb, totalGb: last.diskTotalGb }]).map((d) => {
              const used = d.totalGb > 0 ? 100 - (d.freeGb / d.totalGb) * 100 : 0;
              return (
                <li key={d.root || "system"} className="flex items-center gap-2 text-[11.5px]">
                  <span className="w-[22px] shrink-0 font-semibold">{d.root}</span>
                  <span className="min-w-0 flex-1">
                    <ProgressBar value={used} color={used > 90 ? "var(--lb-red)" : "var(--lb-accent)"} height={4} />
                  </span>
                  <span className="shrink-0 tabular-nums lb-muted">{t("storage.freeOf", { free: formatGb(d.freeGb), total: formatGb(d.totalGb) })}</span>
                </li>
              );
            })}
          </ul>
        </MonitorBlock>
      </div>
    </div>
  );
}

function HardwareMetricWidget(props: WidgetProps & { metric: keyof typeof METRICS }) {
  const { span, metric } = props;
  const spec = METRICS[metric];
  const { t } = useI18n();
  const preview = usePreview();
  const [open, setOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  // Battery has nothing more to show; every other hardware tile opens the monitor.
  const hasFlyout = metric !== "battery";
  const toggle = hasFlyout && !preview ? () => setOpen((o) => !o) : undefined;
  const label = t(spec.label);
  const history = useTelemetry();
  const last = history[history.length - 1];
  const network = metric === "network" && last ? networkStatus(last, t) : null;
  const Icon = metric === "battery" && last ? batteryIcon(last) : network ? network.icon : spec.icon;
  const values = history.map(spec.value).filter((v): v is number => v !== null);
  const max = last && spec.max ? spec.max(last) : undefined;
  const flyout = hasFlyout && (
    <Popover anchor={cardRef} open={open} onClose={() => setOpen(false)} width={400} scrollToFit testId="system-monitor-flyout">
      <SystemMonitorPanel history={history} open={open} />
    </Popover>
  );

  if (metric === "storage" && last) {
    const usedPct = last.diskTotalGb > 0 ? 100 - (last.diskFreeGb / last.diskTotalGb) * 100 : 0;
    return (
      <>
      <WidgetCard span={span} cardRef={cardRef} onClick={toggle} className={toggle ? "cursor-pointer" : ""} title={`${label} · ${t("storage.freeOf", { free: formatGb(last.diskFreeGb), total: formatGb(last.diskTotalGb) })}`}>
        <div className="flex w-full min-w-0 items-center gap-2">
          <Icon size={16} className="shrink-0" style={{ color: spec.color }} />
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate font-semibold tabular-nums">{spec.format(last, t)}</div>
            <div className="mt-1 h-[4px] w-full overflow-hidden rounded-full" style={{ background: "var(--lb-track)" }}>
              <div className="h-full rounded-full" style={{ width: `${usedPct}%`, background: usedPct > 90 ? "var(--lb-red)" : spec.color }} />
            </div>
          </div>
        </div>
      </WidgetCard>
      {flyout}
      </>
    );
  }

  return (
    <>
    <WidgetCard span={span} cardRef={cardRef} onClick={toggle} className={toggle ? "cursor-pointer" : ""} title={network ? `${label} · ${network.text}` : label} fit="value">
      <div className={`flex min-w-0 items-center gap-2 ${span === "1x1" ? "" : "w-full"}`}>
        <Icon size={16} className="shrink-0" style={{ color: last?.networkType === "disconnected" && network ? "var(--lb-red)" : spec.color }} />
        <div className="min-w-0 leading-tight">
          <div
            className="truncate font-semibold tabular-nums"
            style={span === "1x1" && (metric === "cpu" || metric === "gpu") ? { width: "calc(3ch + 1.3em)", textAlign: "right" } : undefined}
          >
            {last ? spec.format(last, t) : "—"}
          </div>
          {/* 1x1 capsules hug icon + value; the label stays in the tooltip. */}
          {metric !== "network" && span !== "1x1" && (
            <div className="truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>
              {label}
            </div>
          )}
        </div>
        {span !== "1x1" && (
          <div className="ml-auto shrink-0">
            <Sparkline values={values.slice(-40)} width={span === "3x1" ? 170 : 72} height={22} color={spec.color} max={max} />
          </div>
        )}
      </div>
    </WidgetCard>
    {flyout}
    </>
  );
}

export const CpuWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="cpu" />;
export const RamWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="ram" />;
export const GpuWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="gpu" />;
export const TempWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="temp" />;
export const NetworkWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="network" />;
export const BatteryWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="battery" />;
export const StorageWidget = (p: WidgetProps) => <HardwareMetricWidget {...p} metric="storage" />;

// ---------------------------------------------------------------- top apps (CPU / RAM)

const SAMPLE_TOP: TopProcesses = {
  cpu: [
    { name: "chrome", percent: 14.2, processes: 18 },
    { name: "Code", percent: 6.8, processes: 9 },
    { name: "Discord", percent: 2.1, processes: 4 },
  ],
  memory: [
    { name: "chrome", bytes: 2.4e9, processes: 18 },
    { name: "Code", bytes: 1.3e9, processes: 9 },
    { name: "Discord", bytes: 4.2e8, processes: 4 },
  ],
};

/** « Top processeur » / « Top mémoire »: the heaviest apps inline (2 on 2x1, 3 on 3x1); click = system monitor. */
function TopAppsWidget({ span, kind }: WidgetProps & { kind: "cpu" | "ram" }) {
  const { t } = useI18n();
  const preview = usePreview();
  const [open, setOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const history = useTelemetry();
  const [live] = usePolled(ipc.topProcesses, 3000, !preview);
  const top = preview ? SAMPLE_TOP : live;
  const rows = (kind === "cpu" ? top?.cpu.map((p) => ({ name: p.name, value: formatPercent(p.percent) })) : top?.memory.map((p) => ({ name: p.name, value: formatGb(p.bytes / GIB) }))) ?? [];
  const shown = rows.slice(0, span === "3x1" ? 3 : 2);
  const label = kind === "cpu" ? t("widget.top-cpu.name") : t("widget.top-ram.name");
  const Icon = kind === "cpu" ? Cpu : MemoryStick;
  const color = kind === "cpu" ? "var(--lb-accent)" : "var(--lb-purple)";
  return (
    <>
      <WidgetCard span={span} cardRef={cardRef} title={rows.map((r) => `${r.name} ${r.value}`).join(" · ") || label} onClick={preview ? undefined : () => setOpen((o) => !o)} className="cursor-pointer">
        <div className="flex w-full min-w-0 items-center gap-2">
          <Icon size={16} strokeWidth={2.2} className="shrink-0" style={{ color }} />
          {shown.length === 0 ? (
            <span className="truncate lb-muted" style={{ fontSize: "var(--lb-small)" }}>{top ? label : t("common.loading")}</span>
          ) : (
            <div className="flex min-w-0 flex-1 flex-col leading-tight">
              {shown.slice(0, 2).map((r, i) => (
                <div key={r.name} className={`flex min-w-0 items-baseline gap-1.5 ${i === 0 ? "font-semibold" : "lb-muted"}`} style={i === 0 ? undefined : { fontSize: "var(--lb-small)" }}>
                  <span className="min-w-0 flex-1 truncate">{r.name}</span>
                  <span className="shrink-0 tabular-nums">{r.value}</span>
                </div>
              ))}
            </div>
          )}
          {shown[2] && (
            <div className="flex min-w-0 max-w-[40%] flex-col border-0 border-l border-solid pl-2 leading-tight lb-muted" style={{ borderColor: "rgb(255 255 255 / 0.12)", fontSize: "var(--lb-small)" }}>
              <span className="truncate">{shown[2].name}</span>
              <span className="tabular-nums">{shown[2].value}</span>
            </div>
          )}
        </div>
      </WidgetCard>
      <Popover anchor={cardRef} open={open} onClose={() => setOpen(false)} width={400} scrollToFit testId="system-monitor-flyout">
        <SystemMonitorPanel history={history} open={open} />
      </Popover>
    </>
  );
}

export const TopCpuWidget = (p: WidgetProps) => <TopAppsWidget {...p} kind="cpu" />;
export const TopRamWidget = (p: WidgetProps) => <TopAppsWidget {...p} kind="ram" />;

export function KeyboardLayoutWidget({ span }: WidgetProps) {
  const history = useTelemetry();
  const preview = usePreview();
  const { t } = useI18n();
  const layout = history[history.length - 1]?.keyboardLayout ?? "—";
  return (
    <WidgetCard
      span={span}
      title={t("keyboard.title")}
      onClick={() => !preview && void ipc.cycleKeyboardLayout().catch(() => undefined)}
    >
      <div className="flex w-full items-center justify-center gap-1.5">
        <Keyboard size={15} className="lb-muted" />
        <span className="font-semibold tracking-wide">{layout}</span>
      </div>
    </WidgetCard>
  );
}
