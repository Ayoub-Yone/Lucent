// Self-check for src/lib/dockApps.ts (Node >= 23 strips the TypeScript types): node scripts/check-dock-apps.mjs
import assert from "node:assert/strict";
import { exeKey, moveId, orderApps, stepVolume } from "../src/lib/dockApps.ts";
import { createDisposedSubscribe, enqueueWrite, mergeCoverKept, sameMediaTrack, subscribeWithReady } from "../src/lib/hubSync.ts";

// Volume step: wheel up = louder, clamped to 0..100, only 1 / 2 / 5.
assert.equal(stepVolume(40, -100, 5), 45);
assert.equal(stepVolume(40, 100, 2), 38);
assert.equal(stepVolume(98, -100, 5), 100);
assert.equal(stepVolume(1, 100, 5), 0);
assert.equal(stepVolume(0, 100, 1), 0);
assert.equal(stepVolume(100, -100, 1), 100);
assert.equal(stepVolume(50, 0, 5), 50);
assert.equal(stepVolume(50, -1, 7), 55); // unknown step -> 5
assert.equal(stepVolume(44.6, -1, 1), 46);

assert.equal(exeKey("C:\\Apps\\Spotify.exe"), "spotify");
assert.equal(exeKey("Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic"), "microsoft.zunemusic");

// Order: saved ids first, the rest keep the backend order; max keeps the first N.
const apps = ["a", "b", "c", "d"].map((id) => ({ id }));
const ids = (list) => list.map((x) => x.id).join("");
assert.equal(ids(orderApps(apps, [])), "abcd");
assert.equal(ids(orderApps(apps, ["c", "a"])), "cabd");
assert.equal(ids(orderApps(apps, ["gone", "d"])), "dabc");
assert.equal(ids(orderApps(apps, ["c", "a"], 2)), "ca");
assert.equal(ids(orderApps(apps, [], 10)), "abcd");

assert.deepEqual(moveId(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
assert.deepEqual(moveId(["a", "b", "c", "d"], 3, 0), ["d", "a", "b", "c"]);
assert.deepEqual(moveId(["a", "b"], 1, 9), ["a", "b"]);

// hubSync: subscribeWithReady / createDisposedSubscribe
{
  const received = [];
  let readyCount = 0;
  let unlistened = 0;
  let emit = null;
  const sub = createDisposedSubscribe((handler) => {
    emit = handler;
    return Promise.resolve(() => {
      unlistened++;
    });
  });
  const stop = sub(
    (v) => received.push(v),
    () => {
      readyCount++;
    },
  );
  await Promise.resolve();
  assert.equal(readyCount, 1);
  emit("a");
  stop();
  emit("b");
  assert.deepEqual(received, ["a"]);
  assert.equal(unlistened, 1);
}

{
  // Disposed before registration resolves: ready must NOT fire, queued events suppressed, unlisten called.
  const received = [];
  let readyCount = 0;
  let unlistened = 0;
  let resolveReg;
  let capturedHandler;
  const stop = subscribeWithReady(
    (handler) => {
      capturedHandler = handler;
      return new Promise((r) => {
        resolveReg = r;
      });
    },
    (v) => received.push(v),
    () => {
      readyCount++;
    },
  );
  stop();
  capturedHandler("late-before-resolve");
  resolveReg(() => {
    unlistened++;
  });
  await new Promise((r) => setTimeout(r, 0));
  capturedHandler("late-after-resolve");
  assert.equal(readyCount, 0);
  assert.deepEqual(received, []);
  assert.equal(unlistened, 1);
}

// hubSync: enqueueWrite sequential ordering & error recovery
{
  const enqueue = enqueueWrite();
  let stored = [];
  const log = [];
  const p1 = enqueue(async () => {
    log.push("start-1");
    const cur = [...stored];
    await new Promise((r) => setTimeout(r, 15));
    stored = [...cur, "w1"];
    log.push("end-1");
    return stored;
  });
  const p2 = enqueue(async () => {
    log.push("start-2");
    throw new Error("boom");
  });
  const p3 = enqueue(async () => {
    log.push("start-3");
    const cur = [...stored];
    stored = [...cur, "w3"];
    log.push("end-3");
    return stored;
  });
  assert.deepEqual(await p1, ["w1"]);
  await assert.rejects(p2, /boom/);
  assert.deepEqual(await p3, ["w1", "w3"]);
  assert.deepEqual(log, ["start-1", "end-1", "start-2", "start-3", "end-3"]);
}

// hubSync: sameMediaTrack & mergeCoverKept
{
  const current = { sourceApp: "Spotify.exe", title: "Song A", artist: "Artist 1", thumbnail: "data:image/png;base64,AAA" };
  assert.equal(sameMediaTrack(current, { sourceApp: "Spotify.exe", title: "Song A", artist: "Artist 1" }), true);
  assert.equal(sameMediaTrack(current, { sourceApp: "Spotify.exe", title: "Song B", artist: "Artist 1" }), false);

  // Matching track + non-empty thumbnail -> reuses current thumbnail
  const kept = mergeCoverKept(
    { sourceApp: "Spotify.exe", title: "Song A", artist: "Artist 1", thumbnail: null, coverKept: true },
    current,
  );
  assert.equal(kept.thumbnail, "data:image/png;base64,AAA");
  assert.equal("coverKept" in kept, false);

  // Track mismatch -> does NOT reuse stale art
  const changed = mergeCoverKept(
    { sourceApp: "Spotify.exe", title: "Song B", artist: "Artist 1", thumbnail: null, coverKept: true },
    current,
  );
  assert.equal(changed.thumbnail, null);

  // Empty/null current thumbnail (e.g. new extra dock window) -> does NOT reuse empty cover
  const emptyCurrent = { sourceApp: "Spotify.exe", title: "Song A", artist: "Artist 1", thumbnail: "" };
  const fromEmpty = mergeCoverKept(
    { sourceApp: "Spotify.exe", title: "Song A", artist: "Artist 1", thumbnail: null, coverKept: true },
    emptyCurrent,
  );
  assert.equal(fromEmpty.thumbnail, null);

  // coverKept false -> uses incoming thumbnail
  const fresh = mergeCoverKept(
    { sourceApp: "Spotify.exe", title: "Song A", artist: "Artist 1", thumbnail: null, coverKept: false },
    current,
  );
  assert.equal(fresh.thumbnail, null);
}

console.log("dock apps: ok");
