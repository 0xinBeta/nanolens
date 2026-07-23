# NanoLens

Paste one snippet into the DevTools console on any product page, ask a shopper question, and NanoLens
highlights the sections of the page that answer it and explains what each one shows. It runs on
Chrome's built-in Gemini Nano through the Prompt API, so inference happens on the device: no cloud
model, no API key, and no server beyond static file hosting, and nothing about the page leaves the
browser.

The model is not asked to answer from memory. It gets five tools over the live DOM and has to search,
read, score, and cite before it is allowed to say anything to the shopper. It works on any e-commerce
product detail page, in any language.

## Requirements

- Desktop Chrome 148 or newer. The Prompt API is generally available on the web from Chrome 148: no
  flags, no origin trial, no extension.
- macOS, Windows, or Linux.
- Gemini Nano available locally. The first run may need a one-time model download; NanoLens detects
  that and offers a button with a progress bar.

## Quick start

1. Open any e-commerce product page.
2. Open DevTools and switch to the Console tab (`⌥⌘J` on macOS, `Ctrl+Shift+J` on Windows and Linux).
3. Paste the snippet below and press Enter. If Chrome asks, type `allow pasting` once.
4. Ask a question, for example "Is this energy efficient?"

```js
(() => { if (window.__nanolens) return window.__nanolens.show();
  const s = document.createElement('script');
  s.src = 'https://nanolens.vercel.app/nanolens.js?t=' + Date.now();
  s.onerror = () => fetch('https://nanolens.vercel.app/nanolens.js').then(r => r.text()).then(t => (0, eval)(t));
  document.head.appendChild(s);
})();
```

The snippet is idempotent: pasting it twice re-shows the existing panel instead of mounting a second
one. The `?t=` cache-buster plus `Cache-Control: no-cache` on the bundle means you always load the
current build. The `onerror` branch fetches the source and `eval`s it, which covers pages whose CSP
blocks a remote `<script>` but still allows `connect-src`. To run your own copy, deploy the build
output and change both `nanolens.vercel.app` URLs in the snippet to point at it.

### What you see

A panel mounts bottom-right. It shows a live feed of the model's tool calls
(`search_sections → read_section → score_relevance → highlight_evidence`), then draws numbered boxes
around the evidence sections in the page and streams a short answer. Clicking an evidence chip scrolls
to that highlight and re-pulses it.

`window.__nanolens.lastTrace` holds the full turn-by-turn trace (allowed tools, the model's tool call,
the tool result) for inspection in the console. `window.__nanolens.destroy()` removes everything.

## How it works

```
  DevTools console
        │  paste snippet
        ▼
  nanolens.js            single IIFE, zero runtime deps
        │
        ▼
  index.js  ── mounts once, guards window.__nanolens
        │
        ▼
  ui.js     ── Shadow-DOM panel, styles isolated from the host page
        │        readiness screens, question input, live tool feed, streamed answer
        │
        ├──► env.js       LanguageModel availability gate
        │                 no-api / blocked / unavailable / downloadable / downloading / available
        │
        └──► agent.js     the agent loop
                 │
                 ├─ indexer.js ──► DOM to [{ id: 's1', title, text, el }, ... max 40]
                 │                 generic heuristics, no site-specific selectors
                 │
                 ├─ LanguageModel session (Chrome built-in Gemini Nano, on-device)
                 │     every turn: prompt(input, { responseConstraint: schema })
                 │     schema.tool.enum = tools legal in this phase
                 │     schema id fields  = the real section ids, nothing else
                 │
                 └─ highlighter.js ──► fixed overlay in its own Shadow root
                                       boxes and numbered badges, repositioned on scroll and resize
```

### The tool contract

The model never touches the DOM directly. It emits a JSON tool call, JavaScript executes it against
the indexed sections, and the string result is fed back as the next turn's input.

| Tool | Args | Returns | Notes on the implementation |
|---|---|---|---|
| `list_sections` | `{}` | one line per indexed section: id and title | Outline only (id and title, no body text), so orientation costs about one short turn of context. |
| `search_sections` | `{ queries: string[1..4] }` | per query, matching section ids and truncated titles | Diacritic-folded case-insensitive substring match, max 6 hits per query. A repeated identical search returns a cached "you already searched this" note instead of spending a turn. Hits are remembered as unread hits. |
| `read_section` | `{ ids: enum[] }` | up to 4 sections, each capped at 700 chars | Never re-delivers an already-read section. Names the ids it did not deliver so the model does not believe it read them. Hard cap of 8 reads. Appends a reminder of still-unread search hits. |
| `score_relevance` | `{ scores: [{ id: enum, score: 0-10, reason: <=12 words }] }` | current top-5 ranking, plus nudges | Accepts scores only for sections it has read or found via search. Scores accumulate across batches. Warns about unread hits and about read-but-unscored sections. |
| `highlight_evidence` | `{ ids: enum[] }` | confirmation and count | Pushes back once if the model omitted its own sections scored 7 or higher. Then filters to score >= 6, sorts best-first, caps at 5. |

Two rules run through all five tools.

Every identifier field is `enum`-constrained to the real section ids. Free-form `type: "string"` ids
get hallucinated; `enum` ids cannot be. And every result is small: a compact outline, ids and titles
from search, four reads of 700 chars each. Nano rejects oversized single inputs pre-flight, and latency
scales with input size, so the protocol never hands it a wall of text.

### The agent loop

There is no `while (true) { model.chat() }`. Each turn is a constrained decision:

```js
const allowed = allowedNow(turn);                       // phase state machine -> legal tools
const call = JSON.parse(await session.prompt(input, {
  responseConstraint: schemaFor(allowed, sectionIds),   // tool enum + id enum
  omitResponseConstraintInput: true,                    // keep the schema out of the context window
  signal,
}));
if (!allowed.includes(call.tool)) { /* reject, tell the model what is legal */ }
const result = tools[call.tool](call.args || {});       // JS executes against the real DOM index
input = `TOOL RESULT (${call.tool}):\n${result}\n\nNext tool call.`;
```

The state machine sets which tools are legal each turn; within that set the model chooses which one to
call.

| State | Legal tools |
|---|---|
| Nothing read yet | `search_sections`, `list_sections`, `read_section` |
| Read something, scored nothing | the above plus `score_relevance` |
| Has scores | `read_section`, `score_relevance`, `highlight_evidence` |
| Near the context budget (over 70% of the 9216-token window) or 2 or fewer turns left | collapse toward the closest legal finish: `highlight_evidence` if anything is scored, otherwise `score_relevance` or `read_section`, otherwise search |

The narrowing rule never collapses to a single tool the model has no way of satisfying. Doing so
produced protocol-error ping-pong until the turn cap, so there is always an escape hatch.

`MAX_TURNS` is 10. If the loop ends without a highlight decision, `finalizeFromScores()` salvages the
run by highlighting everything the model scored 6 or higher. Only if nothing scored 6 or higher does
the UI report "no strong evidence", which is a legitimate answer rather than a failure.

Once highlights are on the page, a final `promptStreaming()` call writes the shopper-facing
explanation, held to 2 to 4 sentences, English, grounded only in sections the model read.

### Example run

Consider the question "Is this energy efficient?" on a page that has both an energy-label spec section
and an energy-saving-technology section.

```
turn 1  → list_sections
        ← every indexed section as id and title (dozens of sections)
turn 2  → search_sections { queries: ["energy", "consumption"] }
        ← per query, the ids and titles of sections whose text matches
turn 3  → read_section { ids: [...] }
        ← the matched sections, each capped at 700 chars
turn 4  → score_relevance { scores: [...] }
        ← current top-5 ranking, plus: unread search hits remain
turn 5  → read_section { ids: [...] }        // follows the unread-hits reminder
turn 6  → score_relevance { scores: [...] }
turn 7  → highlight_evidence { ids: [...] }
        ← numbered boxes on the page, then the streamed answer (ids stripped)
```

A correct energy run highlights both the energy-label or consumption spec rows and the
energy-saving-technology card, because the evidence lives in both the spec table and the feature card.
The `read_section` prompt says as much ("evidence usually lives in BOTH feature and technology cards
AND spec tables"), and the unread-hits reminders push the model to keep reading past the first match.
One-shot guessing tends to pick one or the other.

A typical run is about 7 model calls and roughly 10 to 15 seconds. A stalled model call is caught by a
watchdog and rescued by a fresh-session recovery pass that still renders highlights and an answer.

## Notable engineering decisions

### Manual constrained-JSON tool loop, not the Prompt API's native `tools` option

Chrome's Prompt API explainer documents a `tools: [{ name, description, inputSchema, execute }]`
option. It is not implemented in Chrome stable. `create({ tools: [...] })` resolves without throwing,
but only because WebIDL silently drops unknown dictionary members (`create({ thisOptionDoesNotExist:
123 })` also resolves). The `execute` callback never fires. Worse, once the model believes it has
tools, it emits hallucinated ` ```tool_code ` blocks calling `google_search`, which are leaked
training artifacts, not anything Chrome exposes. So NanoLens does what the official Chrome samples do:
one constrained JSON tool call per turn via `responseConstraint`, the shipped primitive.

### Enum-constrain every identifier field

On a non-English page, Nano reads the content fine but cannot reliably emit non-Latin identifier
strings. On the Turkish test page, free-form string ids were hallucinated: the model returned ids that
were never in the provided list. Adding `enum: SECTION_IDS` to the schema took invented ids to zero.
So the section ids are Latin (`s1` through `s40`) and every id field is enum-constrained.

### The model translates keywords; JavaScript does the matching

`search_sections` is deterministic diacritic-folded substring search. The system prompt tells the
model to translate its keywords into the page's language (for example energy to enerji). Deciding
which concepts to look for stays with the model; the string matching, where the model is unreliable,
stays in code. Folding also means the model's ASCII `"tuketim"` matches the page's `"tüketim"`.

### Search first, never dump the page

Nano rejects oversized single inputs pre-flight, and latency scales roughly linearly with input size.
The flow is therefore search (ids and titles only), then read a handful of sections at 700 chars each,
then score, then highlight. `measureContextUsage()` runs as a cheap pre-flight guard before every
prompt against the 9216-token window, trimming input rather than letting a call fail.

### A phase state machine as protocol, not script

The model cannot highlight before it has scored, and cannot score sections it has not read. Those
constraints are enforced by the schema's `tool` enum, not by prompt politeness. Within the legal set
the model is free: it chooses the keywords, the sections, the scores, and the final evidence set.

### Nudges rather than hard rules, where quality is at stake

Three mechanisms raise run quality without taking the decision away from the model. Search results and
score results both append a reminder that some hits are still unread, because the failure mode was
reading two sections and highlighting from an incomplete picture. `score_relevance` flags sections that
were read but never scored, since an unscored read is invisible to every downstream decision. And if
the model highlights fewer than 2 sections while having scored 2 or more at 7 or higher, it is asked
once to include them, because an eager pushback made it pad the list with sections its own `reason`
fields called weak. A precision filter then holds it to its own numbers: score 6 or higher, sorted,
capped at 5.

### Fail legibly, in named states

`checkEnv()` distinguishes no Prompt API, blocked by the site's `Permissions-Policy:
language-model=()`, device cannot run it, downloadable, downloading, and available. Each renders a
different screen. The blocked case is worth separating because no amount of setup instructions would
help; it is the site's choice. Model download is gated behind a real user click with a progress bar.

### Robustness details

A watchdog turns a stalled model call into a recoverable error instead of a permanent "Thinking...".
A transient prompt failure is retried once on the same input. `QuotaExceededError` retries smaller on
the same session, since a rejected input is never committed and the session state survives. Asking a
new question aborts the in-flight run. Highlight boxes are positioned synchronously and driven by
`scroll` and `resize` listeners as well as rAF, because rAF is throttled in unfocused tabs and the
boxes would otherwise sit at 0,0 until you scrolled. Sections that detach from the DOM mid-run are
dropped so badge numbers never desync from the evidence list. `prefers-reduced-motion` is respected,
the panel is dark and light aware, and all UI lives in a Shadow root so the host page's CSS cannot
touch it and vice versa.

## Limitations

Nano is nondeterministic. The web Prompt API has no `temperature` or `topK` control (they are accepted
and silently ignored, and `LanguageModel.params()` does not exist there). Two runs of the same question
can pick different keywords and therefore a slightly different evidence set. The scoring floor, the
pushback, and the salvage path bound how far that drifts, but they do not make it deterministic. Expect
run-to-run variation.

Answer prose can drift beyond the evidence. The highlights are always grounded, since every box maps to
a section the model searched, read, and selected, but the final streamed sentence is still small-model
text generation. Despite an explicit "use only numbers that appear in sections you read" instruction,
Nano occasionally embellishes a detail the page never states. Treat the highlighted sections as the
source of truth; the answer is a summary of them, not an authority.

Section extraction is heuristic. `indexer.js` uses generic signals: semantic tags, class-name fragments
(`spec|feature|tech|accordion|...`), presence of a heading, text-length bounds, and deepest-first
containment dedupe. This is deliberate, so the same bundle works on any product page without
site-specific selectors. The cost is that on an unusual layout it can pick a container that is slightly
too big or too small, so a highlight box may frame more than the exact evidence.

Collapsed accordions are coarse. Hidden content is indexed via `textContent`, and the highlighter makes
a best-effort attempt to click the controlling tab or accordion trigger before drawing a box. When a
whole spec table lives behind one accordion, the smallest thing that can be highlighted is the whole
panel, not the single row that proves the point.

There is a 40-section cap. Pages with more content blocks get truncated by a simple signal score.
Merging sibling blocks would be the better fix; today it is a cap.

Answers are English only, by design. Nano's officially supported languages are limited, and declaring
`'tr'` in `expectedInputs` makes `create()` throw outright. It reads a non-English page fine and
answers the shopper in English.

Desktop Chrome only. No Android, no iOS, no Safari or Firefox. That is the Prompt API's footprint, not
a NanoLens choice.

Section text is capped at 900 chars at index time and 700 chars per read. A spec value buried past that
cap is invisible to the model.

## Project structure

```
src/
  index.js        entry point, mounts once, exposes window.__nanolens
  ui.js           Shadow-DOM panel: readiness screens, tool feed, streamed answer, evidence chips
  env.js          Gemini Nano readiness gate and gated model download
  agent.js        system prompt, tool implementations, response schemas, the turn loop
  indexer.js      generic DOM to sections extraction (no site-specific selectors)
  highlighter.js  overlay host, positioning, badges, scroll-to-evidence
  styles.css      panel styles (inlined into the Shadow root at build time)
public/
  index.html      landing page with the copyable console snippet
build.mjs         esbuild to a single IIFE bundle
vercel.json       CORS and no-cache headers on /nanolens.js
```

## Build and deploy

```bash
npm install
npm run build      # esbuild -> dist/nanolens.js (single IIFE) + copies public/ into dist/
npm run deploy     # build, then vercel deploy --prod --yes
```

One dev dependency (esbuild) and zero runtime dependencies. The bundle is a single IIFE targeting
`chrome120` with the CSS inlined as text, so a `<script src>` and a bare `eval` both work. `vercel.json`
sets `Access-Control-Allow-Origin: *` and `Cache-Control: no-cache, must-revalidate` on `/nanolens.js`:
CORS so the `fetch` and `eval` fallback works cross-origin, no-cache so you never get a stale build.
