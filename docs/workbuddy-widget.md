# Adding a widget

`src/widgets/WorkBuddyWidget.tsx` is a small, self-contained example of a widget that talks to an
HTTP endpoint instead of the Rust provider pipeline. This note covers the contract every widget
follows, then the two ways to feed it data.

![The WorkBuddy widget at 1x1, 2x1 and 3x1](workbuddy-widget.png)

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
  id: "workbuddy",              // unique; also the base of its i18n keys
  name: "WorkBuddy",
  description: "...",
  category: "AI",
  sizes: ["1x1", "2x1", "3x1"], // only these can be picked
  defaultSize: "2x1",
  icon: Sparkles,               // lucide, used by the picker and empty states
  keywords: ["workbuddy", "quota"],
  providerId?: "workbuddy",     // only when the Rust side fetches the data
  capabilities?: Capability[],  // privacy badge in Settings › Modules
  component: WorkBuddyWidget,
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
| Data | provider, or a hook in the component | `fetch` of a local endpoint every 60 s |
| Size | registry + component | 1x1 keeps one number, 3x1 adds tier labels and reset times |
| States | component | `loading`, `offline`, `stale` (cached value, last refresh failed), `preview` |

Keep rendering pure: `useWorkBuddyUsage` owns the request, the cache and the fallbacks, so the
component body has no `await` in it.

## Path A — frontend only (this widget)

The endpoint is a JSON body in the `AiUsageData` shape (`provider`, `plan`, `tiers[]`), read from
`http://127.0.0.1:8765/v1/usage` by default and overridable per machine without a rebuild:

```js
localStorage.setItem("wb.usageUrl", "http://127.0.0.1:9000/usage");
```

Three behaviours worth keeping in any endpoint-backed widget:

- **Cache first.** `readCache()` renders the previous numbers on a cold start instead of a loader.
- **Never blank out on failure.** A failed refresh keeps the last values and adds an amber dot
  whose `title` carries the reason; a dock tile that empties on one dropped request is worse than a
  slightly old percentage.
- **Accept dirty data.** `normalize()` tolerates a missing second tier, percentages sent as 0..1
  instead of 0..100, and absent fields, and falls back to the setup tile instead of throwing.

`scripts/workbuddy-mock.mjs` serves that shape for development (`node scripts/workbuddy-mock.mjs`,
then `npm run tauri dev` — plain `npm run dev` has no Tauri bridge, so the dock stays empty).

### Translations

`Dictionary = Record<TranslationKey, string>`: `en` in `src/i18n/translations.ts` is the source of
the key set, and every other dictionary must define the same keys or the build fails. French lives
in `translations.ts` too, next to English; the other twelve are in `src/i18n/locales/`.

```ts
"widget.workbuddy.name": "WorkBuddy",
"widget.workbuddy.desc": "Session and weekly quota from WorkBuddy's local usage endpoint",
"workbuddy.session": "Session",
"workbuddy.weekly": "Weekly",
"workbuddy.offline": "Endpoint unreachable",
"workbuddy.stale": "Cached numbers: the last refresh failed",
```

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

Step 7 is nearly free because the widget already consumes `AiUsageData` / `UsageTier`: polling,
caching, throttling and the fullscreen pause move to the Rust side and `useProvider`, leaving only
the drawing. Providers that take part in quota alerts also need an entry in `AI_PROVIDERS`
(`src/engine/DataHub.ts`).

## Conventions and traps

- **Sizes are capped** at `1x1 / 2x1 / 3x1 / auto`. A left or right dock forces every widget to
  1x1 and hides the ones that cannot shrink, so 1x1 has to stand on its own.
- **Never store secrets in `localStorage`**; use `secrets.rs` (DPAPI). `localStorage` is for UI
  state and caches.
- **Do not poll from the component with your own `setInterval`**: `usePolled` / `useProvider`
  already stop while the dock is hidden behind a fullscreen app.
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
