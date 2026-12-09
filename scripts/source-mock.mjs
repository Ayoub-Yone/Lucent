// Local bridge for the bring-your-own-endpoint widgets (WorkBuddy, Qoder, WeChat, Feishu).
//
//   node scripts/source-mock.mjs            # serves http://127.0.0.1:8765/{workbuddy,qoder,wechat,feishu}
//
// These four tiles read a JSON document over HTTP from the webview, so a bridge can be written in
// anything that speaks HTTP: a scheduled task, a PowerShell UI-Automation script, a Feishu app that
// signs its own requests. The payload contract lives in src/widgets/SourceWidgets.tsx.
//
// Real integrations belong in the bridge, not in the dock: WeChat has no public API, Qoder has no
// quota endpoint yet, and Feishu Open Platform needs an app secret that must not sit in a webview.

import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8765);
const HOST = process.env.HOST ?? "127.0.0.1";

const hours = (h) => new Date(Date.now() + h * 3_600_000).toISOString();

// Drifts a little on every poll so the dock visibly refreshes instead of looking frozen.
const wobble = (base, spread) => Math.round(Math.min(100, Math.max(0, base + (Math.random() - 0.5) * spread)));

const sources = {
  "/workbuddy": () => ({
    label: "WorkBuddy",
    tiers: [
      { key: "session", label: "Session", percent: wobble(46, 8), resetsAt: hours(1.4) },
      { key: "weekly", label: "Weekly", percent: wobble(72, 6), resetsAt: hours(41) },
    ],
  }),
  "/qoder": () => ({
    label: "Qoder",
    tiers: [
      { key: "fast", label: "Fast", percent: wobble(38, 10), resetsAt: hours(2.2) },
      { key: "monthly", label: "Monthly", percent: wobble(54, 4), resetsAt: hours(300) },
    ],
  }),
  "/wechat": () => ({ value: 3 + Math.floor(Math.random() * 4), deltaToday: 2, label: "Unread" }),
  "/feishu": () => ({ value: 9 + Math.floor(Math.random() * 6), deltaToday: 3, label: "Unread" }),
};

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url ?? "/", `http://${HOST}`);

  // A widget with a bearer token sends an Authorization header, so the browser preflights every poll.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Accept, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  const source = sources[pathname];
  if (!source) {
    res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: `no source at ${pathname}`, available: Object.keys(sources) }));
    console.log(`${pathname} → 404`);
    return;
  }

  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(source()));
  console.log(`${pathname} → 200`);
});

server.listen(PORT, HOST, () => {
  console.log(`source bridge on http://${HOST}:${PORT}`);
  for (const path of Object.keys(sources)) console.log(`  ${path}`);
});
