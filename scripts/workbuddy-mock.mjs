// Mock of WorkBuddy's local usage endpoint, for developing the WorkBuddy Lucent widget without
// the real service: `node scripts/workbuddy-mock.mjs` then `npm run dev`, add the widget and it
// shows live numbers that drift every 30 s.
//
// Shape = AiUsageData (src/types/lucent.ts): the widget only needs `tiers[]`.

import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8765);
const started = Date.now();

// A 5-hour session window and a 7-day window, with a reset time in the future.
const sessions = [
  { key: "session", label: "Session", windowSeconds: 5 * 3600 },
  { key: "weekly", label: "Weekly", windowSeconds: 7 * 86_400 },
];

function usage() {
  const minutes = (Date.now() - started) / 60_000;
  const tiers = sessions.map((s, i) => {
    const base = i === 0 ? 42 : 61;
    const drift = i === 0 ? Math.sin(minutes / 7) * 6 : Math.sin(minutes / 30) * 3;
    const percent = Math.max(0, Math.min(100, Math.round((base + drift) * 10) / 10));
    return {
      ...s,
      percent,
      resetsAt: new Date(Date.now() + (s.windowSeconds * (1 - percent / 100)) * 1000).toISOString(),
    };
  });
  return { provider: "WorkBuddy", plan: "Pro", tiers };
}

createServer((req, res) => {
  // The dock runs in a WebView: without CORS headers the fetch is blocked before it starts.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Accept, Authorization");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  if (!req.url?.startsWith("/v1/usage")) {
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(usage()));
}).listen(PORT, "127.0.0.1", () => {
  console.log(`WorkBuddy usage mock: http://127.0.0.1:${PORT}/v1/usage`);
});
