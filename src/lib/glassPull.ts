export interface GlassPuller {
  readonly wanted: number;
  readonly fetched: number;
  readonly inflight: boolean;
  readonly disposed: boolean;
  request(seq: number): Promise<void>;
  pull(): Promise<void>;
  reset(): void;
  dispose(): void;
}

/**
 * Clamp frame elapsed time in seconds so a ResizeObserver draw before rAF
 * (producing `now < prevAt`) never yields a negative `dt`, while capping stalls at 100 ms.
 */
export function clampFrameDt(now: number, prevAt: number): number {
  if (!prevAt) return 0;
  const dt = (now - prevAt) / 1000;
  if (!Number.isFinite(dt)) return 0;
  return Math.max(0, Math.min(0.1, dt));
}

/**
 * Coalesce `glass:frame` sequence pulls and advance `fetched = seq` even on failure
 * so a rejected fetch waits for the next frame instead of spinning in a tight retry loop.
 */
export function createGlassPuller(
  runFetch: (seq: number) => Promise<void>,
  onError?: (err: unknown) => void,
): GlassPuller {
  let wanted = 0;
  let fetched = -1;
  let inflight = false;
  let disposed = false;
  let gen = 0;

  const pull = async (): Promise<void> => {
    if (inflight || disposed || wanted === fetched) return;
    inflight = true;
    const seq = wanted;
    const epoch = gen;
    try {
      await runFetch(seq);
      if (epoch === gen) fetched = seq;
    } catch (err) {
      if (epoch === gen) fetched = seq;
      onError?.(err);
    } finally {
      if (epoch === gen) inflight = false;
      if (!disposed && epoch === gen && wanted !== fetched) void pull();
    }
  };

  const request = (seq: number): Promise<void> => {
    if (disposed) return Promise.resolve();
    wanted = seq;
    return pull();
  };

  const reset = (): void => {
    gen += 1;
    wanted = 0;
    fetched = -1;
    inflight = false;
    disposed = false;
  };

  const dispose = (): void => {
    disposed = true;
  };

  return {
    get wanted() {
      return wanted;
    },
    get fetched() {
      return fetched;
    },
    get inflight() {
      return inflight;
    },
    get disposed() {
      return disposed;
    },
    request,
    pull,
    reset,
    dispose,
  };
}
