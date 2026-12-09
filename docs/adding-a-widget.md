# Adding a widget

`src/widgets/SourceWidgets.tsx` holds a small example of a widget that talks to an HTTP endpoint
instead of the Rust provider pipeline, and four tiles built on it (WorkBuddy, Qoder, WeChat, Feishu).
This note covers the contract every widget follows, then the two ways to feed it data.

![Four endpoint-backed tiles at 1x1, 2x1 and 3x1](adding-a-widget.png)

## The contract

A widget is a component plus one registry entry. There is no plugin runtime and nothing is loaded
dynamically.

| File | Role |
|---|---|
| `src/widgets/YourWidget.tsx` | exports a `ComponentType<WidgetProps>` |
| `src/widgets/WidgetRegistry.ts` | one `WidgetDefinition` in `BASE_WIDGETS` |

`WidgetProps` (`src/types/lucent.ts`) has three fields and no other input:

```ts
interface WidgetProps {
  instance: LayoutItem; // { instanceId, widgetId, span }
  span: Span;           // the size the user dragged it to, not defaultSize
  preview?: boolean;    // true in the picker's miniature
}
```

`WidgetDefinition` drives the dock, the picker and the module list:

```ts
{
  id: "qoder",                  // unique; also the base of its i18n keys
  name: "Qoder",
  description: "...",
  category: "AI",
  sizes: ["1x1", "2x1", "3x1"], // only these can be picked
  defaultSize: "2x1",
  icon: Bot,                    // lucide, used by the picker and empty states
  keywords: ["qoder", "quota"],
  providerId?: "qoder",         // only when the Rust side fetches the data
  capabilities?: Capability[],  // privacy badge in Settings › Modules
  component: QoderWidget,
}
```

Rendering is a table lookup — `DockContainer` walks the layout, resolves the definition and wraps
the component in an error boundary. **A new widget never touches routing, layout or Settings.**

```
layout[] → getWidget(item.widgetId) → <WidgetBoundary><Component span /></WidgetBoundary>
```

## What belongs in the component

| Layer | Owner | This widget |
|---|---|---|
| Visuals | component | only `WidgetCard` / `ProgressBar` / `--lb-*` tokens, so all 13 themes and light/dark work |
| Data | provider, or a hook in the component | `useSource` fetches an endpoint every 60 s |
| Size | registry + component | 1x1 keeps one number, 3x1 adds tier labels and reset times |
| States | component | `unconfigured`, `loading`, `stale` (cached value, last refresh failed), `error`, `preview` |

Keep rendering pure: `useSource` owns the request, the cache and the fallbacks, so the component body
has no `await` in it.

## Path A — frontend only (these four tiles)

No `cargo` change, no `ProviderId`, no Settings › Integrations row. Each tile renders its own setup
flyout: click it, paste an endpoint (and an optional bearer token), and the endpoint is remembered in
`localStorage` under `lucent.source.<widgetId>`.

The wire format is one JSON object; every field is optional and unknown fields are ignored:

```json
{
  "value": 12,
  "deltaToday": 3,
  "label": "Unread",
  "tiers": [
    { "key": "fast", "label": "Fast", "percent": 42, "resetsAt": "2026-12-09T12:00:00Z" }
  ]
}
```

- `value` / `deltaToday` / `label` drive the counter tiles (`wechat`, `feishu`). Aliases accepted:
  `unread`, `count`, `total`, `messages`, `credits`; `delta`, `today`, `delta_today`.
- `tiers[]` drives the quota tiles (`workbuddy`, `qoder`). `percent` may arrive as 0..1 or 0..100 and
  `resetsAt` is any ISO timestamp. `used` / `usage` / `pct` work as aliases; `reset_at` too.
- A document with neither a counter nor a readable tier is treated as an error, so a wrong URL shows
  a warning instead of a confident `0`.

Four behaviours worth keeping in any endpoint-backed widget:

- **Cache first.** The last payload is kept in `localStorage`, so a cold start shows real numbers
  instead of a spinner.
- **Never blank out on failure.** A failed refresh keeps the previous values and adds an amber dot
  whose `title` carries the reason; a dock tile that empties on one dropped request is worse than a
  slightly old percentage.
- **Accept dirty data.** `parseSourcePayload` tolerates the aliases above, a single tier, a missing
  `label`, and percentages sent either way.
- **Degrade into the setup flyout**, not into an empty card: `unconfigured` and `error` share one
  tile that opens the endpoint form.

`scripts/source-mock.mjs` serves all four shapes for development (`node scripts/source-mock.mjs`,
then `npm run tauri dev` — plain `npm run dev` has no Tauri bridge, so the dock stays empty). It
answers `OPTIONS` preflights, which a real bridge must too: a tile with a bearer token sends an
`Authorization` header, and that header is what makes the browser preflight every poll.

### Why the endpoint, and not the app's own API

The dock's providers live in Rust (`providers/api_poller.rs`) because a token belongs in DPAPI and
the poll has to survive a closed window. These four have no public quota or unread endpoint to call
from a webview:

| Source | Reality |
|---|---|
| WorkBuddy | publishes a local usage document; the tile just reads it |
| Qoder | no quota API; a bridge reads its state and republishes the shape |
| WeChat | no public API at all; a bridge has to observe the client (UI Automation, notification hook) |
| Feishu | Open Platform signs requests with an app secret — that exchange belongs in a bridge, not in `localStorage` |

So the tile stays dumb and the bridge stays outside the repository. When one of these grows a real
API with a token worth protecting, promote it to Path B.

### Translations are optional

`widgetName()` reads `i18n.td("widget.<id>.name", def.name)` — translate-or-default. A widget with no
dictionary entry shows its English name in every language and the build stays green; add keys only
when the name is not a brand name. `Dictionary = Record<TranslationKey, string>` still means a key
added to `en` (`src/i18n/translations.ts`) must exist in all thirteen other dictionaries, French
included in that same file.

## Path B — a first-class provider

Move to this when the data needs a secret, has to be shared with automations, or should show up in
the module capability audit. Seven places:

| # | File | Change |
|---|---|---|
| 1 | `src-tauri/src/providers/api_poller.rs` | add the id to `PROVIDERS`, a branch in `refresh()`'s `match`, an `async fn fetch_*`, and a case in `simulate()` |
| 2 | `src/types/lucent.ts` | add the id to `ProviderId` |
| 3 | `src-tauri/src/storage/settings.rs` | add the settings fields (URL, budget…) and their defaults |
| 4 | `src-tauri/src/storage/secrets.rs` | allow the token name in the DPAPI whitelist |
| 5 | `src/components/SettingsModal.tsx` | one Integrations card: URL, token, test connection |
| 6 | `src/widgets/WidgetRegistry.ts` | add `providerId` to the definition |
| 7 | the component | swap the hook for `useProvider<AiUsageData>("workbuddy")` and `ProviderState` |

Step 7 is nearly free because the quota tiles already draw a `{ percent, resetsAt, label }` list,
which is what `UsageTier` is: polling, caching, throttling and the fullscreen pause move to the Rust
side and `useProvider`, leaving only the drawing. Providers that take part in quota alerts also need
an entry in `AI_PROVIDERS` (`src/engine/DataHub.ts`).

## Conventions and traps

- **Sizes are capped** at `1x1 / 2x1 / 3x1 / auto`. A left or right dock forces every widget to
  1x1 and hides the ones that cannot shrink, so 1x1 has to stand on its own.
- **Never store secrets in `localStorage`**; use `secrets.rs` (DPAPI). The optional token in these
  tiles is the one deliberate exception: it is a local bridge's throwaway credential, chosen to keep
  the tile self-contained. Anything that could spend money goes through Path B.
- **Do not poll from the component with your own `setInterval`**: `usePolled` / `useProvider` stop
  while the dock is hidden behind a fullscreen app. `useSource` polls unconditionally on purpose —
  it is one request a minute to `127.0.0.1`.
- **Always provide `preview` data**, otherwise the picker shows a row of setup tiles.
- **`WidgetCard`'s `onClick` is not a button** — clickable cards have no keyboard focus or Enter
  handling today; add `role` / `tabIndex` for interactive tiles.
- **The error boundary only retries when settings change** (`WidgetBoundary` keys on `settings`).
  Async failures are not caught: handle them in the hook.
- **`csp: null`** (`src-tauri/tauri.conf.json`) means the webview enforces no CSP and a widget may
  `fetch` any origin. Keep third-party payloads out of `dangerouslySetInnerHTML`.

## Before opening a PR

```bash
npx tsc --noEmit        # types, plus the completeness of all 14 dictionaries
npx vite build          # bundle
npm run tauri dev       # picker finds the widget, all three sizes drag cleanly
```

Then check: the picker finds it by name, keyword and localized term; 1x1 / 2x1 / 3x1 do not
overflow; stopping the mock leaves cached numbers with the amber dot; liquid-glass, white and
obsidian stay readable; Chinese and Arabic labels render and RTL does not break the row.
