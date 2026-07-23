import css from './styles.css';
import { checkEnv, requestDownload } from './env.js';
import { runQuestion } from './agent.js';
import { indexSections } from './indexer.js';
import { scrollToHighlight, clearHighlights, destroyOverlay } from './highlighter.js';

const ICONS = {
  // Two nested rotated squares — the brand mark, reused at 38px (header) and 20px (fab).
  mark: '<svg viewBox="0 0 42 42" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M21 3 39 21 21 39 3 21Z"/><path d="M21 12 30 21 21 30 12 21Z"/></svg>',
  reset: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  min: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
};

// Two, not four: each chip is its own ~44px row, and the block has to be about
// the size of the .qrow that replaces it — otherwise the ask block (and so the
// stage) jumps ~130px at the start of every run.
const SUGGESTIONS = [
  'Is this energy efficient?',
  'What should I compare before buying?',
];

const esc = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

export function mount() {
  const host = document.createElement('div');
  host.id = 'nanolens-host';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${css}</style>
    <div class="panel" role="dialog" aria-label="NanoLens assistant" tabindex="-1">
      <div class="head">
        <div class="brand">
          <span class="mark">${ICONS.mark}</span>
          <div>
            <div class="eyebrow">Local Nano / device-only</div>
            <div class="wordmark">NanoLens</div>
          </div>
          <div class="acts">
            <button class="iconbtn" data-act="reset" aria-label="New question" title="New question">${ICONS.reset}</button>
            <button class="iconbtn" data-act="min" aria-label="Hide (Esc)" title="Hide (Esc)">${ICONS.min}</button>
            <button class="iconbtn" data-act="close" aria-label="Close NanoLens" title="Close NanoLens">${ICONS.close}</button>
          </div>
        </div>
        <p class="privacy"><span class="pdot"></span>Questions, page text, and answers remain on this device.</p>
        <div class="badge" aria-live="polite"><span class="dot"></span><span class="status-text">Checking model</span></div>
        <div class="rail"><i></i></div>
      </div>
      <div class="ask">
        <div class="labelrow">
          <span class="lbl">Question / product evidence</span>
          <span class="hint">⌘/Ctrl + Enter</span>
        </div>
        <div class="composer">
          <textarea rows="3" maxlength="200" aria-label="Your question" placeholder="Ask about a claim on this product page…" disabled></textarea>
          <button class="send" disabled>Inspect</button>
        </div>
        <p class="qrow"></p>
        <div class="chips">${SUGGESTIONS.map((q) => `<button class="chip" disabled>${esc(q)}</button>`).join('')}</div>
      </div>
      <div class="body"></div>
    </div>
    <button class="fab hidden" aria-label="Open NanoLens"><span class="mark">${ICONS.mark}</span>NanoLens</button>`;
  document.documentElement.appendChild(host);

  const $ = (sel) => root.querySelector(sel);
  const panel = $('.panel'), body = $('.body'), input = $('textarea'), send = $('.send'), fab = $('.fab');
  const askZone = $('.ask'), qrow = $('.qrow');
  const badge = $('.badge'), rail = $('.rail');
  let running = null; // AbortController of active run
  let ready = false;

  // rail: idle 22% · work indeterminate · done 100% · error 100% danger
  const setStatus = (text, mode = 'ok', railState) => {
    $('.status-text').textContent = text;
    $('.dot').className = 'dot' + (mode === 'ok' ? '' : ' ' + mode);
    badge.className = 'badge' + (mode === 'ok' ? '' : ' ' + mode);
    rail.className = 'rail ' + (railState || (mode === 'busy' ? 'work' : mode === 'err' ? 'error' : 'idle'));
  };

  const setInputEnabled = (on) => {
    input.disabled = !on;
    // Only a running query greys INSPECT out — an empty box leaves the lime block
    // intact (ask() ignores empty input anyway).
    send.disabled = !on;
    root.querySelectorAll('.chip').forEach((c) => { c.disabled = !on; });
    // Disabling the focused control drops focus to document.body, outside the
    // shadow root — the Escape listener would never fire again. Park it on the
    // dialog (tabindex="-1") so Esc keeps minimizing during a run.
    if (!on) panel.focus();
  };

  // Every static stage view = the rule (::before) + a kicker + content, wrapped
  // in ONE scrolling sheet so the stage stays a flex column of fixed-frame parts.
  const stage = (kicker, html, danger) => {
    body.className = 'body'; // drops .has-answer — the pane split is per-run
    body.innerHTML = `<div class="sheet" tabindex="0" role="region" aria-label="${esc(kicker)}">
      <div class="kick${danger ? ' danger' : ''}">${kicker}</div>${html}</div>`;
  };

  // ---------- static state screens ----------

  const renderIdle = () => {
    // Recomputed per render — a lazy-loading page grows sections after mount.
    let zones = '—';
    try { zones = indexSections().length; } catch { /* keep the dash */ }
    askZone.classList.remove('started'); // idle again → the chips come back
    stage('Evidence index ready', `
      <h2 class="display">Ask for the proof, not the pitch.</h2>
      <p class="lede">Lens will answer from this product page and mark the exact passages it used.</p>
      <div class="data">
        <div class="row"><span class="k">Observed page</span><span class="v">${esc(document.title)}</span></div>
        <div class="row"><span class="k">Evidence zones</span><span class="v">${zones}</span></div>
      </div>`);
  };

  const renderReady = () => {
    ready = true;
    setStatus('Ready / local');
    renderIdle();
    setInputEnabled(true);
    input.focus();
  };

  const renderUnsupported = (env) => {
    setStatus('Model unavailable', 'err');
    if (env.status === 'blocked') {
      // The site chose this — there are no setup steps that would help.
      stage('Blocked by this site', `
        <div class="notice">
          <h3>This page turned built-in AI off.</h3>
          <p>This page sends a <code>Permissions-Policy</code> header that turns off the <code>language-model</code> feature for its origin, so NanoLens cannot start here.</p>
          <button class="btn ghost" data-act="recheck">Check again</button>
        </div>`, true);
      body.querySelector('[data-act="recheck"]').addEventListener('click', boot);
      return;
    }
    const why = env.status === 'no-api'
      ? 'This browser does not expose Chrome’s built-in AI (Prompt API).'
      : 'This device cannot run Gemini Nano right now.';
    stage('Model unavailable', `
      <div class="notice">
        <h3>This browser has no on-device model.</h3>
        <p>${why}</p>
        ${env.detail ? `<p class="err-detail">${esc(env.detail)}</p>` : ''}
        <ol>
          <li>Use <b>Google Chrome 148 or newer</b> on desktop (Windows, macOS or Linux, ~22&nbsp;GB free disk; the model downloads once and runs fully on-device).</li>
          <li>Revisit this page and paste the snippet again.</li>
        </ol>
        <p class="fine">On Chrome 138–147 only: enable <code>chrome://flags/#prompt-api-for-gemini-nano</code> and <code>chrome://flags/#optimization-guide-on-device-model</code>, then relaunch.</p>
        <button class="btn ghost" data-act="recheck">Check again</button>
      </div>`, true);
    body.querySelector('[data-act="recheck"]').addEventListener('click', boot);
  };

  const renderDownload = (env) => {
    setStatus('Download required', 'busy');
    stage('Model download required', `
      <div class="notice">
        <h3>One download, then it runs offline.</h3>
        <p>Chrome needs to fetch the on-device model once (~1.5–4&nbsp;GB, kept locally, shared by every site). ${env.status === 'downloading' ? 'A download is already in progress.' : ''}</p>
        <div class="progress hidden"><div style="width:0%"></div></div>
        <button class="btn" data-act="dl">${env.status === 'downloading' ? 'Attach to download' : 'Download Gemini Nano'}</button>
      </div>`);
    body.querySelector('[data-act="dl"]').addEventListener('click', async (e) => {
      const btn = e.currentTarget, bar = body.querySelector('.progress');
      btn.disabled = true; btn.textContent = 'Downloading…'; bar.classList.remove('hidden');
      try {
        await requestDownload((loaded) => { bar.firstElementChild.style.width = Math.round(loaded * 100) + '%'; });
        renderReady();
      } catch (err) {
        renderUnsupported({ status: 'unavailable', detail: err.message });
      }
    });
  };

  // ---------- run flow ----------

  const stepEl = (html) => {
    const div = document.createElement('div');
    div.className = 'step';
    div.innerHTML = `<span class="ico"><span class="spinner"></span></span><span class="tx">${html}</span>`;
    return div;
  };

  const toolSummary = (name, args, result, state) => {
    if (name === 'list_sections') {
      const n = result.split('\n').length - 1;
      return `found <b>${n}</b> section${n === 1 ? '' : 's'}`;
    }
    if (name === 'search_sections') return esc((args?.queries || []).map((q) => `“${q}”`).join(' · '));
    if (name === 'read_section') return esc((args?.ids || []).join(', '));
    if (name === 'score_relevance') {
      const top = [...(state?.scores?.values?.() || [])].sort((a, b) => b.score - a.score).slice(0, 4);
      return top.map((x) => `${x.id}:${Number(x.score)}`).join(' · ') || 'recorded';
    }
    if (name === 'highlight_evidence') {
      // What actually rendered — the executor drops ids the model asked for.
      const n = Number(state?.highlighted?.length) || 0;
      return `<b>${n}</b> evidence section${n === 1 ? '' : 's'}`;
    }
    return '';
  };

  async function ask(question) {
    question = question.trim();
    if (!question || !ready) return;
    running?.abort(new DOMException('superseded', 'AbortError'));
    const ctrl = (running = new AbortController());
    clearHighlights();
    input.value = '';
    setInputEnabled(false);
    setStatus('Working / local', 'busy');
    askZone.classList.add('started'); // chips were a first-run affordance
    qrow.innerHTML = `“${esc(question)}”`; // fixed row — never scrolls away
    qrow.title = question; // clamped to 2 lines; the full text stays reachable on hover
    // Results view: a fixed frame of panes. Each pane scrolls on its own, so
    // nothing here ever scrolls the stage and pushes the answer out of sight.
    // No .has-answer yet → the tool pane takes the whole stage (see styles.css).
    body.className = 'body';
    body.innerHTML = `
      <div class="pane tools">
        <div class="pane-hd"><span class="ttl">Gemini Nano · tool calls</span><span class="ct">0</span></div>
        <div class="pane-bd feed" tabindex="0" role="region" aria-label="Tool call log"></div>
      </div>`;
    const feed = body.querySelector('.feed');
    const feedCount = body.querySelector('.tools .ct');
    let current = null;
    let answerPane = null, answerBody = null;
    const answerBox = document.createElement('div');
    answerBox.className = 'answer';

    // Rows land in the tool pane's own scroller — never the stage.
    const pushStep = (el) => {
      feed.appendChild(el);
      feedCount.textContent = feed.querySelectorAll('.step').length;
      feed.scrollTop = feed.scrollHeight;
    };

    // Pending rows settle into a check glyph; '' just clears them (error path).
    // agent.js never emits tool_done for `retry`, so it must not settle into a check.
    const settle = (glyph = ICONS.check) =>
      feed.querySelectorAll('.spinner').forEach((s) => { s.outerHTML = s.closest('.step')?.dataset.retry ? '' : glyph; });

    // Lazily opened, and reused for the empty/error notices under a re-titled
    // header — `done` can arrive with no answer_start (the recovery path).
    const openAnswer = (title = 'Gemini Nano / answer', danger = false) => {
      if (!answerPane) {
        answerPane = document.createElement('div');
        answerPane.className = 'pane answerpane';
        answerPane.innerHTML = `<div class="pane-hd inv"><span class="ttl"></span></div>
          <div class="pane-bd" tabindex="0" role="region"></div>`;
        answerBody = answerPane.querySelector('.pane-bd');
        answerBody.appendChild(answerBox);
        body.appendChild(answerPane);
        body.classList.add('has-answer'); // tool pane drops back to its capped box
      }
      answerPane.querySelector('.ttl').textContent = title;
      answerPane.querySelector('.pane-hd').classList.toggle('danger', danger);
      answerBody.setAttribute('aria-label', title);
      return answerBody;
    };

    try {
      await runQuestion(question, {
        signal: ctrl.signal,
        onEvent: (ev) => {
          if (ctrl.signal.aborted) return;
          if (ev.type === 'phase') {
            pushStep(stepEl(esc(ev.label)));
          } else if (ev.type === 'tool') {
            settle();
            current = stepEl(`<b>${esc(ev.name)}</b>`);
            if (ev.name === 'retry') current.dataset.retry = '1';
            pushStep(current);
          } else if (ev.type === 'tool_done') {
            if (current) {
              current.querySelector('.ico').innerHTML = ICONS.check;
              current.querySelector('.tx').innerHTML =
                `<b>${esc(ev.name)}</b><span class="sub">${toolSummary(ev.name, ev.args, ev.result, ev.state)}</span>`;
            }
          } else if (ev.type === 'highlighted') {
            settle();
          } else if (ev.type === 'answer_start') {
            openAnswer();
            answerBox.innerHTML = '<span class="caret"></span>';
          } else if (ev.type === 'answer_chunk') {
            answerBox.innerHTML = esc(ev.answer) + '<span class="caret"></span>';
            answerBody.scrollTop = answerBody.scrollHeight; // this pane only
          } else if (ev.type === 'done') {
            // The recovery path emits done without a preceding answer_start.
            openAnswer();
            answerBox.innerHTML = (ev.answer || '').trim()
              ? esc(ev.answer)
              : 'The answer stream timed out — the marked passages below are the evidence.';
            answerBody.scrollTop = answerBody.scrollHeight;
            if (ev.items.length) {
              // Its own pane, taking the leftover height. Starts at the top and
              // never auto-scrolls — the answer above it stays put.
              const evp = document.createElement('div');
              evp.className = 'pane evpane';
              evp.innerHTML = `<div class="pane-hd"><span class="ttl">Marked passages</span><span class="ct">${ev.items.length}</span></div>
                <div class="pane-bd" tabindex="0" role="region" aria-label="Marked passages">
                  <div class="evidence">${ev.items.map((it, i) => `
                    <button class="ev" data-i="${i}" title="Scroll to evidence">
                      <span class="n">${i + 1}</span>
                      <span class="t">${esc(it.title)}${it.reason ? `<span class="why">${esc(it.reason)}</span>` : ''}</span>
                    </button>`).join('')}</div>
                </div>`;
              evp.querySelectorAll('.ev').forEach((b) => b.addEventListener('click', () => scrollToHighlight(+b.dataset.i)));
              body.appendChild(evp);
            }
            // On a viewport too short to seat all three panes the stage itself
            // scrolls; park it on the answer rather than the tool log. Adjusts
            // the stage's own scrollTop only — never the host page.
            if (answerPane && body.scrollHeight > body.clientHeight + 2) {
              body.scrollTop += answerPane.getBoundingClientRect().top - body.getBoundingClientRect().top;
            }
            setStatus(`${ev.items.length} passage${ev.items.length === 1 ? '' : 's'} marked`, 'ok', 'done');
          } else if (ev.type === 'empty') {
            settle();
            openAnswer('No matching evidence').innerHTML =
              `<div class="notice"><h3>Nothing on this page proves that.</h3><p>${esc(ev.reason)}</p></div>`;
            setStatus('No evidence found', 'ok', 'done');
          } else if (ev.type === 'error') {
            throw new Error(ev.message);
          }
        },
      });
    } catch (e) {
      if (e.name === 'AbortError' || ctrl.signal.aborted) return;
      settle('');
      const bd = openAnswer('Run failed', true);
      bd.innerHTML = `<div class="notice"><h3>That run did not finish.</h3>
        <p class="err-detail">${esc(e.message)}</p>
        <button class="btn ghost">Try again</button></div>`;
      bd.querySelector('.btn').addEventListener('click', () => ask(question));
      setStatus('Run failed', 'err');
    } finally {
      if (running === ctrl) { running = null; setInputEnabled(true); }
    }
  }

  // ---------- boot + chrome ----------

  async function boot() {
    setStatus('Checking model', 'busy');
    stage('Checking device', '<div class="notice"><p><span class="spinner" style="display:inline-block;vertical-align:-1px"></span>&nbsp; Checking on-device model availability…</p></div>');
    const env = await checkEnv();
    if (env.status === 'available') renderReady();
    else if (env.status === 'downloadable' || env.status === 'downloading') renderDownload(env);
    else renderUnsupported(env);
  }

  const minimize = () => { panel.classList.add('hidden'); fab.classList.remove('hidden'); fab.focus(); };
  const show = () => { panel.classList.remove('hidden'); fab.classList.add('hidden'); (ready && !input.disabled ? input : panel).focus(); };
  const destroy = () => {
    running?.abort(new DOMException('closed', 'AbortError'));
    destroyOverlay();
    host.remove();
    delete window.__nanolens;
  };

  const reset = () => {
    running?.abort(new DOMException('reset', 'AbortError'));
    running = null;
    clearHighlights();
    input.value = '';
    askZone.classList.remove('started'); // also when we bail out below
    qrow.innerHTML = '';
    qrow.title = '';
    if (!ready) return;
    setStatus('Ready / local');
    renderIdle();
    setInputEnabled(true);
    input.focus();
  };

  send.addEventListener('click', () => ask(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.shiftKey) return; // newline
    e.preventDefault();
    ask(input.value);
  });
  input.addEventListener('input', () => { send.disabled = !ready; });
  $('[data-act="reset"]').addEventListener('click', reset);
  $('[data-act="min"]').addEventListener('click', minimize);
  $('[data-act="close"]').addEventListener('click', destroy);
  fab.addEventListener('click', show);
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape') minimize(); });
  root.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => ask(c.textContent)));

  const api = { show, destroy };

  boot();
  return api;
}
