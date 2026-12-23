# Frontend interview talking points

For frontend rounds. The explanations behind each point are in
[frontend-guide.md](./frontend-guide.md); read that first, because every line
here invites a follow-up question.

## Pitch (30 seconds)

> Open Dictionary is an AI dictionary for language learners: a React and
> TypeScript web app and a Chrome extension on one API. The interesting
> frontend problem is that a new word takes a language model seconds to write.
> So I stream the entry and render it while it is still incomplete, with
> caching, cancellation and a fallback so that streaming never makes the app
> less reliable.

## Three stories to prepare

### 1. Rendering an answer that is not finished

- **Problem.** The first lookup of a word is slow. A spinner wastes that time.
- **What it does.** The server sends snapshots of the whole entry over SSE. The
  client reads them with `fetch` and a stream reader and renders them with the
  same component as the final entry.
- **Hard parts.** Chunks that split a line or a character; a user who navigates
  away mid-stream; text arriving in bursts, smoothed with
  `requestAnimationFrame`; keys chosen so the animation survives completion.
- **Trade-off.** Snapshots send more bytes than deltas, but losing one does no
  harm and the client needs no merge logic.
- **Reliability.** Any transport failure falls back to the JSON endpoint.

### 2. A bug with a lesson

Pick one and tell it as symptom, cause, fix, lesson.

- **Stale edit form** (`0647b35`). Editing a second provider showed the first
  one's fields. `useState(initial)` reads its argument only on mount. Fixed with
  a `key` per provider. *Lesson: a key controls identity, not only lists.*
- **Blank browse page** (`913dd6d`). Crawlers saw the prerendered page; people
  saw it vanish. `createRoot` replaces server HTML, and the client had no
  matching route. *Lesson: test the page after JavaScript runs.*
- **Failed lookup saved to history** (found in review, now fixed). After
  navigation there was one render with the new word and the old `success`
  state, and an effect acted on it. *Lesson: state must say which input it
  belongs to.* The fix stores the lookup key in the state. Practise explaining
  it without notes; it is the strongest of the three.

### 3. UI inside other people's pages

The extension draws a card in any website. Shadow DOM isolates styles; a
service worker owns network and tokens; a long-lived `Port` carries the stream,
and closing the card cancels the request. Audio failed on sites with a strict
CSP, so playback moved to an offscreen document.

## Decisions and their trade-offs

| Decision | Why | What it costs | What would change it |
|---|---|---|---|
| Client rendering plus prerendered pages | Simple hosting; crawlers never trigger a paid call | Static HTML is replaced, not hydrated | If first paint for search visitors matters more: SSR or hydration |
| No state library | URL, a few hooks and one small store are enough | Loading code repeats in the admin pages | More shared server data: TanStack Query |
| `fetch` stream, not `EventSource` | Auth header, abort, status codes, no automatic retry | Had to write a 60-line parser | Nothing likely |
| Own i18n | Missing keys fail the build; no dependency | No plurals; all languages ship | More languages: load per locale |
| Plain CSS with variables | Two themes, no runtime cost | One large file, global names | A bigger team: CSS Modules |
| Tokens in `localStorage` | Sign-in survives reloads without third-party cookies | Readable by XSS; limited by a strict CSP | Higher risk data: a backend session cookie |

## Likely questions

**How do you prevent race conditions between lookups?**
Effect cleanup aborts the request and sets a flag. Abort saves work; the flag
protects state when the response has already arrived.

**Why does the search box use `mousedown`?**
Blur closes the list before `click` fires. `mousedown` runs first.

**Index as key: isn't that wrong?**
Wrong when items reorder or are removed. These lists only grow at the end and
their text changes while streaming, so the index is the stable identity.

**`useRef` or `useState`?**
State when the screen depends on it. Ref for a value a callback or loop needs
without causing a render, such as the latest token getter.

**Context, props or an external store?**
Context for rarely changing values like locale. Props for one or two levels.
A store with `useSyncExternalStore` for the quota, read in distant places and
changed from outside React.

**How would you make it faster?**
Measure first. First load is about 145 kB of gzipped JavaScript. The Auth0 SDK
is 54 kB of that, so I would load it later, then split the four languages, then
look at hydration to stop prerendered content flashing.

**How is it tested?**
Say it plainly: logic is well covered (stream parser, reveal maths, lookup
client, extension messaging). Testing Library covers the interactions that had
bugs: search box, favorites, history, navigation. There are no browser tests
yet; one Playwright path for a lookup is next.

**How accessible is it?**
Focus styles, labels, reduced motion, `lang`, AA contrast for the main colours,
a combobox that announces the active option, and one announcement per result.
It has not had a full audit or been tested with screen reader users.

**When would you announce streamed text to a screen reader?**
Not on every snapshot; that would be constant noise. Announce "loading", then
once when the entry is complete.

**What would you do differently?**
Share the entry type and lookup client between web and extension instead of
keeping copies, add the hooks lint rule from the start, and test interactions
earlier.

## Live coding drawn from this project

Practise each from an empty file, about 20 to 30 minutes:

1. `useDebounce`, then an autocomplete with abort and arrow keys
2. a `useFetch` hook with cancellation and a discriminated-union state
3. an optimistic toggle with rollback
4. a stream reader that handles lines split across chunks
5. a small store with `subscribe`, `getSnapshot` and `useSyncExternalStore`

## Frontend system design

If asked to design autocomplete, a chat UI or a dictionary, use this project's
order: requirements, URL and state, API shape, cache and invalidation, loading
and error states, races, accessibility, performance, testing. Name one thing
you built and one you would now do differently.

## Honesty

- If asked how it was built, say you used AI coding agents, then reviewed the
  code and traced its behaviour. Expect "walk me through this file" next; the
  exercises in the guide are the preparation for that.
- Do not quote user numbers, load times or Lighthouse scores: none have been
  measured here. The bundle sizes are real; rerun `npm run build` before
  quoting them.
- The review and its fixes were done with an AI agent too. Claim a bug as your
  story only once you can explain its cause and fix without notes.
