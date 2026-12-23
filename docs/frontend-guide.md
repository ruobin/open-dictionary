# Frontend study guide

A guided read of the web app (`src/`) and the browser extension
(`extension/src/`), written for someone who wants to explain this code, not
just run it. It goes deeper than stages 5, 10 and 11 of the
[learning guide](./learning-guide.md). To rehearse the answers aloud, use
[interview-frontend.md](./interview-frontend.md).

Reviewed at commit `47ffe4a`. Line numbers drift; function names mostly do not.

**How to use it.** Do parts 1 to 4 in order: they are one story, a word going
from the URL to the screen. Parts 5 to 8 stand alone. Part 9 explains real
bugs and their fixes, which make the best interview stories. Answer each question before opening it.

## The frontend in seven sentences

1. It is a client-rendered React 18 app: Vite, React Router 6, plain CSS, and
   no state, data-fetching, i18n or component library.
2. The URL says which word is shown; everything else is derived from it.
3. Hooks own state, `src/api/` owns the network, components render.
4. A lookup is a small state machine: `idle → loading → success | error`.
5. While loading, the state can already hold a partial entry, so one component
   renders both a half-written and a finished answer.
6. Streaming can fail without the lookup failing: it falls back to plain JSON.
7. The extension shows the same data in someone else's page, so it needs
   Shadow DOM, message passing and a service worker.

---

## 1. Boot and the component tree

**Read** `index.html`, `src/main.tsx`, `src/App.tsx`,
`src/components/ErrorBoundary.tsx`.

### How `main.tsx` becomes the entry point

The real entry point is `index.html`. Two of its lines start the app:

```html
<div id="root"></div>
<script type="module" src="/src/main.tsx"></script>
```

The name `main.tsx` is only a convention; the script tag is what matters.

1. The browser loads `index.html`, with an empty `#root`.
2. The script tag makes it fetch `main.tsx` and everything that file imports.
3. The imports run first, then `main.tsx` runs from top to bottom.
4. `createRoot(rootEl).render(...)` hands `#root` to React.

Module scripts are deferred, so `#root` already exists when the code looks for it.

Browsers cannot run TypeScript or JSX, so Vite steps in. In development its
server compiles `/src/main.tsx` when the browser asks for it. For production,
`vite build` starts from `index.html`, follows the imports, and writes a new
`dist/index.html` that points to a bundled file such as `/assets/index-<hash>.js`.

A refresh on `/word/run` works for the same reason: when no prerendered page
exists, nginx returns `index.html`, the same script runs, and React Router
reads the URL to pick the page.

<details><summary>Why does <code>main.tsx</code> export nothing, while <code>App.tsx</code> does?</summary>

An export matters only when another module imports it. Nothing imports
`main.tsx`: it is loaded for its side effect, mounting React. `main.tsx` needs
the `App` component, so `App.tsx` exports it. `import './styles/app.css'` is
also a side-effect import, which is why it names nothing.
</details>

### The component tree

```
StrictMode > ErrorBoundary > BrowserRouter > I18nProvider > Auth0Provider > App
```

The nesting is a dependency order. The Auth0 wrapper calls `useNavigate`, so it
must be inside the router. `ErrorBoundary` sits outside i18n so it can catch an
i18n failure, which is why its text is hardcoded English.

`App` picks one of two trees: `/admin/*` is a `lazy()` import with its own CSS;
everything else is `DictionaryApp`, which calls `useUserData` and
`useFavorites` once and passes the results down.

<details><summary>Why override <code>onRedirectCallback</code>?</summary>

Auth0's default calls `history.replaceState`. That changes the address bar, but
React Router never hears about it and keeps rendering the old route. Calling
`navigate()` updates both.
</details>

### `ErrorBoundary`: a try/catch for rendering

If you know Java, read it as a `catch` block around part of the component tree:

```java
try {
    renderApp();        // this.props.children
} catch (Exception e) {
    log(e);             // componentDidCatch
    showErrorPage();    // render() when hasError is true
}
```

`getDerivedStateFromError` sets `hasError`, so the next render shows the
fallback. `componentDidCatch` is for side effects such as logging. A Java
exception goes up the call stack to the nearest matching `catch`; a React error
goes up the component tree to the nearest boundary. This app has one, at the
top, so a render error replaces the whole page. A second one around the word
entry would keep the header and search box working.

Where the comparison stops:

- **It does not catch everything.** It covers rendering, lifecycle methods and
  effects, but not event handlers, async code, or errors in the boundary itself.
- **It cannot choose by type.** There is no `catch (IOException e)`; it can only
  inspect the error and rethrow it.
- **Nothing resumes.** The failed children are removed and lose their state.
  Here, "Go home" reloads the site.

It is a class because React has no hook for this.

<details><summary>Why is a failed lookup not handled by the boundary?</summary>

It fails in async code, which a boundary never sees. It is also expected, not a
bug, so `useDictionary` turns it into state (`status: 'error'`) and the page
shows a specific message. The boundary is for unexpected errors.
</details>

## 2. One lookup, from URL to state

**Read** `src/pages/WordPage.tsx`, `src/hooks/useDictionary.ts`,
`src/hooks/useAccessToken.ts`.

`WordPage` reads `:term`, `from` and `to`, and passes them to `useDictionary`.
The core of that hook is worth being able to write from memory:

```ts
useEffect(() => {
  let cancelled = false
  const controller = new AbortController()
  setState({ status: 'loading', ... })
  lookupWordStream(word, src, tgt, { signal: controller.signal, onPartial })
    .then((data) => { if (!cancelled) setState({ status: 'success', data }) })
    .catch((error) => { if (!cancelled) setState({ status: 'error', error }) })
  return () => { cancelled = true; controller.abort() }
}, [word, src, tgt])
```

- **Two guards, two jobs.** `abort()` stops the network work. `cancelled` stops
  a late callback from writing state. You need the flag because a promise that
  has already resolved cannot be aborted.
- **Stable callbacks.** `getToken` is an effect dependency. If its identity
  changed on every render, every render would restart the lookup.
  `useAccessToken` keeps the latest Auth0 values in a ref and returns a
  `useCallback` with no dependencies: stable identity, fresh values.
- **Waiting for auth.** The first lookup waits up to one second for Auth0 to
  load. Without that, a signed-in user's first request would go out anonymous.

<details><summary>StrictMode runs effects twice in development. Why is that harmless here?</summary>

React mounts, cleans up, and mounts again. The cleanup aborts the first request
and mutes its callbacks, so only the second one counts. StrictMode exists to
expose effects whose cleanup is missing.
</details>

<details><summary>On <code>/word/run</code> you navigate to <code>/word/walk</code>. What does the first render contain?</summary>

`word = 'walk'` with the state for *run*, still `success`. Effects run after
the commit, so there is one render where props and state disagree. That gap
caused bug 1 in part 9. The hook now compares keys and reports `loading`.
</details>

## 3. The data layer: cache, stream, fallback

**Read** `src/api/dictionary.ts`, `shared/sse.ts`, then the `it(...)` titles in
`src/api/dictionary.test.ts`.

`lookupWordStream` in order:

1. Read `localStorage`. The key is `dict:v1:<from>:<to>:<word>`, with a 30-day
   limit. A hit returns at once and sends an analytics beacon.
2. Attach the access token if there is one, waiting at most 3 seconds.
3. `fetch` the SSE endpoint with a 30-second timeout.
4. Pass each `partial` event to `onPartial`; keep the `done` payload.
5. No stream route, wrong content type, or a dropped connection: call the plain
   JSON endpoint instead.

- **Why not `EventSource`?** It cannot send an `Authorization` header, and it
  reconnects by itself, which is wrong for a request that costs money.
  `fetch` with a `ReadableStream` gives headers, abort and status codes.
- **Chunks are not messages.** A network chunk can end in the middle of a line,
  or of a UTF-8 character. `readSse` buffers until a newline and uses
  `TextDecoder` with `{ stream: true }`. The tests cut the stream every 17
  bytes to prove it.
- **Typed errors.** `LookupError.code` lets the page choose its message without
  matching strings. A 429 is not retried through the fallback.
- **Storage can throw.** Private mode and full quotas make `localStorage`
  throw, so every access is wrapped and treated as optional.

<details><summary>Why does the timeout start after the token is fetched?</summary>

A slow silent sign-in would otherwise use up the lookup's 30 seconds.
</details>

<details><summary>Why <code>sendBeacon</code> for the cache-hit ping?</summary>

It is queued by the browser and survives the page being closed. The fallback is
`fetch` with `keepalive: true`.
</details>

## 4. Streaming UI: from bursts to smooth text

**Read** `shared/liveReveal.ts`, `src/components/LiveText.tsx`,
`src/components/WordEntry.tsx`, `src/components/PosSection.tsx`.

Snapshots arrive roughly every 60 ms and contain the whole entry so far.
Rendering them directly would look jerky, so `LiveText` reveals new characters
frame by frame:

- `nextShown` is pure maths: at least 90 characters per second, faster when it
  is behind. Being pure, it is tested without a browser.
- The number of visible characters lives in a ref, because the animation loop
  needs the current value without restarting the effect. A `useReducer` counter
  forces the re-render.
- Only the small `LiveText` component re-renders per frame, not the entry.
- `safeSlice` never cuts an emoji in half (surrogate pairs).
- Cache hits and `prefers-reduced-motion` skip the animation.

**Keys matter here.** `WordEntry` has `key={word}`: same word keeps the
instance, so the animation continues when `loading` becomes `success`; a new
word remounts and starts clean. Lists inside use the array index as key. That
is usually discouraged, but these lists only grow at the end and their text
changes while streaming. A key based on the text would remount the item on
every snapshot and restart its animation.

<details><summary>Why <code>requestAnimationFrame</code> and not <code>setInterval</code>?</summary>

It runs once per painted frame and pauses in background tabs. The code
multiplies by elapsed time, so the speed is the same at 60 and 120 Hz, and it
caps that time at 250 ms so a paused tab does not jump.
</details>

<details><summary>Why hide "more examples" while streaming?</summary>

It sends the definition to the server, which checks it against the cached
entry. A half-written definition would never match.
</details>

## 5. State: five kinds, five homes

**Read** `src/hooks/useUserData.ts`, `useFavorites.ts`, `useUsage.ts`,
`src/api/usage.ts`, `src/components/SearchBar.tsx`.

| Kind | Example | Where it lives |
|---|---|---|
| Navigation | word, language pair, browse page | URL |
| Server data, one page | the entry | `useDictionary` |
| Server data, shared | history, favorites | hook in `DictionaryApp`, passed as props |
| Shared by distant components | usage quota, theme | module-level store (`useUsage`, `useTheme`) |
| App-wide values | locale and `t()` | React context |

- **`useUsage` is a hand-made store.** A module variable holds the snapshot, a
  `Set` holds subscribers, and `useSyncExternalStore` connects React to it
  without tearing (two components showing different values in one render).
  `getSnapshot` must return the same object until something changes, or React
  loops forever.
- **Autocomplete** needs three things: a 150 ms debounce, an abort of the
  previous request, and `userTypedRef` so the list opens only when the user
  typed, not when the value came from the URL.
- **`onMouseDown`, not `onClick`, on suggestions.** The input's `blur` closes
  the list before a click would arrive. `mousedown` comes first, and
  `preventDefault` keeps the focus in the input.
- **Login round trip.** Clicking the star while signed out stores the word in
  `sessionStorage`, redirects, and applies it on return.

<details><summary>When would you add TanStack Query or Zustand?</summary>

TanStack Query when more screens need caching, retries, deduplication and
invalidation; the admin pages already repeat the same loading and error code.
A client store is harder to justify, since very little state is purely client
state and shared.
</details>

## 6. Styling, themes, i18n, accessibility

**Read** the top 80 lines and the media queries of `src/styles/app.css`,
`src/hooks/useTheme.ts`, `src/i18n/I18nContext.tsx`.

- **Themes are CSS variables.** The OS preference is applied by a media query
  before any JavaScript runs. An explicit choice sets `data-theme` on `<html>`.
  Someone whose saved choice differs from their OS can see a brief flash,
  because the CSP forbids the usual inline script. An external blocking script
  or a cookie would fix it.
- **i18n is typed.** `TranslationKey` is `keyof typeof en`, and the other
  languages are `Record<TranslationKey, string>`, so a missing translation is a
  compile error. The limits: no plural rules, and all four languages ship to
  everyone.
- **Layout** is a two-column grid that becomes one column at 860 px, with
  `100dvh` and safe-area insets for phones.
- **Accessibility done:** `:focus-visible`, `aria-pressed` on the star, labels
  on icon buttons, `<html lang>`, reduced motion, a combobox that announces the
  active option, and a status line that announces the result once.

[ui-i18n-and-themes.md](./ui-i18n-and-themes.md) has the design and
the colour tokens.

## 7. Performance, SEO, security

**Read** `vite.config.ts`, `scripts/render.ts` (`injectPage`), `nginx.conf`.

Production build, gzipped:

| Chunk | Size | Loaded |
|---|---:|---|
| `react` (React, DOM, Router) | 51.8 kB | always |
| `auth` (Auth0 SDK) | 54.0 kB | always |
| `index` (app code, 4 languages) | 34.2 kB | always |
| CSS | 4.9 kB | always |
| `admin` | 20.0 kB | only on `/admin` |

First load is about 140 kB of JavaScript, and the largest piece is the login
SDK, which anonymous visitors do not need straight away.

- **Vendor chunks** keep their hash when only app code changes, so returning
  visitors download less. nginx caches hashed files for a year.
- **Prerendering, not SSR.** A deploy-time script writes static HTML for cached
  words. React then uses `createRoot`, which throws that HTML away and renders
  again. Crawlers get content without costing an LLM call; a real visitor may
  see the content replaced by "Loading…" before it returns. Hydration would
  avoid this, but needs the entry embedded in the page and a first render that
  matches the HTML exactly.
- **XSS.** React escapes all text, nothing uses `dangerouslySetInnerHTML`, the
  dictionary link is checked for `http(s)`, and the CSP allows only same-origin
  scripts. That matters more because Auth0 tokens are in `localStorage`, where
  any injected script could read them.
- **The admin gate in the browser is only for convenience.** The server checks.

## 8. The browser extension

**Read** in `extension/src/`: `shared/messages.ts`,
`content/selectionListener.tsx`, `shared/lookupStream.ts`,
`background/streamPort.ts`, `background/serviceWorker.ts`,
`background/audioPlayer.ts`.

```
content script (host page)  --Port-->  service worker  --fetch/SSE-->  API
 icon and card in Shadow DOM            cache, auth, settings
                                              |
                                              +--> offscreen document (audio)
```

- **Shadow DOM** keeps the page's CSS out and ours in. Events crossing the
  boundary are retargeted, so the outside-click check uses `composedPath()`.
- **React without an app.** The content script creates two roots and calls
  `root.render()` again with new props; plain module variables hold the state.
- **A `Port` instead of `sendMessage`,** because a stream has many replies.
  Closing the card disconnects the port, which aborts the fetch in the worker.
- **The worker can be shut down at any time.** Anything that must survive is in
  `chrome.storage`. If the port drops mid-lookup, the client repeats the lookup
  as a one-shot message.
- **`return true` in `onMessage`** keeps the reply channel open for an async
  answer. Forgetting it is the classic extension bug.
- **Audio in an offscreen document,** because a strict host page's CSP blocks
  media from the pronunciation CDN even when our script asks for it.

Cost to know: the content script matches `<all_urls>` and loads React, about
50 kB gzipped (local build of 2026-10-29), on every page. Drawing the icon in
plain DOM and importing React on the first click would remove most of it.

---

## 9. Bugs found in review, and their fixes

A review at `47ffe4a` found these. All but the last part of 13 are now fixed.
Bugs 1 to 8 were first reproduced by running the real hooks and components in
jsdom; the regression tests are in `src/App.test.tsx`,
`src/hooks/hooks.test.tsx` and `src/components/SearchBar.test.tsx`. Read each
as symptom, cause, fix.

| # | What went wrong | Where | Fix |
|---|---|---|---|
| 1 | Going from a found word to a missing one added the missing word to history. The effect saw the new word with the old `success` | `useDictionary` | The state carries its lookup key; a mismatch is reported as `loading` |
| 2 | A failed favorite request left the star on | `useFavorites` | Undo the change in `catch`; one request per word at a time |
| 3 | The favorite request was sent inside a `setState` updater. Updaters must be pure; StrictMode runs them twice, so development sent two POSTs | `useFavorites` | Request moved out of the updater |
| 4 | Pressing Enter within 150 ms of typing reopened the suggestions over the result | `SearchBar` | Submit clears `userTypedRef`; late responses check it |
| 5 | An aborted suggestion request resolved to `[]` and closed the list while typing | `SearchBar` | Results of an aborted request are ignored |
| 6 | A word looked up before the stored history arrived was overwritten, and a change in the last 500 ms was lost. After a failed load, the next save replaced the stored history | `useUserData` | Merge on load; save on `pagehide`, hidden tab and unmount; never save after a failed load |
| 7 | An unknown URL showed an empty page | `App.tsx` | `path="*"` route and `NotFoundPage` |
| 8 | Each component using `useUsage` caused its own request. The two theme buttons held separate state | `useUsage`, `useTheme` | Requests are shared; the theme is a module store |
| 9 | Collocation and word-family links dropped the language pair | `wordHref` | It takes the pair |
| 10 | The typo suggestion reloaded the whole app | `WordPage` | `<Link>` |
| 11 | Screen readers did not hear the highlighted suggestion or the result, and audio labels were English only | `SearchBar`, `WordPage`, `AudioButton` | `aria-activedescendant`, a `role="status"` line, translated labels |
| 12 | Contrast below WCAG AA (4.5:1): muted text 3.6:1, hovered primary button in dark mode 2.4:1 | `app.css` | New token values, all at least 4.7:1 |
| 13 | No interaction tests, no ESLint, no browser tests | tooling | Testing Library tests and the React hooks lint rules, both in CI. **Still open:** browser tests |

Saving while a signed-in user closes the tab is best effort: the request needs
a token first, and the browser may stop the page before it is ready.

## 10. Exercises

Use a branch for each.

1. **Break bug 1 again.** Remove the `state.key !== key` line in
   `useDictionary`, run `npx vitest run src/App.test.tsx`, and explain the
   failure. Why could another `setState` inside an effect not fix it?
2. **Move the favorite request back** into the updater. Which test fails, and
   why would users never have seen it in production?
3. **Draw bugs 4 and 5 on a timeline:** keystroke, timer, request, abort, response.
4. **Try the search box with VoiceOver** (Cmd+F5) and arrow keys.
5. **Rebuild `useDictionary` from an empty file**, then compare.
6. **Rewrite `useDictionary` with `useReducer`** and a discriminated union, so
   "success with no data" cannot be represented. `Popup.tsx` in the extension
   already types its state this way.
7. **Load the Auth0 SDK later** and measure the change with `npm run build`.
8. **Add one Playwright test** for a lookup, the open part of finding 13.

## Ready when you can

- [ ] draw the path of a lookup from URL to pixels, including both caches
- [ ] write the cancellable fetch effect from memory
- [ ] explain why index keys are right in `WordEntry`
- [ ] say why `EventSource` was not used
- [ ] explain `useSyncExternalStore` and tearing in two sentences
- [ ] describe prerendering against SSR and hydration, and what this app loses
- [ ] explain three bugs from part 9 and their fixes without notes
