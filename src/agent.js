// Manual tool-calling loop for Gemini Nano. Native `tools` support silently
// fails in current Chrome (model emits tool_code text instead of calling), so
// each turn constrains Nano to a JSON tool call via responseConstraint, we
// execute it, feed the result back, and repeat. A phase state machine narrows
// which tools are legal per turn (protocol); Nano decides what to search for,
// which sections to read, how to score them, and what to highlight (intelligence).
//
// Empirically, Nano throws kErrorUnknown / stalls on large single inputs, so
// every tool result is kept small: compact outline, search returns ids+titles,
// reads are capped at 4 sections x 700 chars.

import { indexSections } from './indexer.js';
import { applyHighlights } from './highlighter.js';

const MAX_TURNS = 10;
const READ_CHAR_CAP = 700;
const READ_BATCH = 4;
const HIGHLIGHT_CAP = 5;
// Nano leaks internal section ids into shopper-facing prose.
const stripIds = (s) => s.trim().replace(/\(?\bs\d{1,2}\b\)?/g, '').replace(/ {2,}/g, ' ').trim();
const SYSTEM_PROMPT = `You are NanoLens, an evidence-finding assistant embedded on a retail product page.
The page content may be in Turkish or another language. Always answer the shopper in English.
Your job: find every page section containing evidence that answers the shopper's question, then highlight them.

You act ONLY by calling tools, one per turn, as JSON: {"tool": "...", "args": {...}}.

Tools:
- search_sections {"queries": ["enerji", "tuketim"]} -> case-insensitive text search across all page sections, returns matching section ids and titles. IMPORTANT: translate your keywords into the page's language (e.g. for a Turkish page: energy->enerji, consumption->tuketim, water->su, wash->yikama, smart->akilli, saving->tasarruf). Use 2-4 short single-word queries. Never repeat a search you already ran.
- list_sections {} -> outline of every section (id, title) for orientation.
- read_section {"ids": ["s3", "s7"]} -> text of up to 4 sections. Read every search hit that might hold evidence. Evidence usually lives in BOTH feature/technology cards AND spec/performance tables - check both kinds. Never read a section twice.
- score_relevance {"scores": [{"id": "s3", "score": 9, "reason": "..."}]} -> record 0-10 relevance for sections you READ. reason: max 12 words, English. Scores accumulate. Score 6+ ONLY if the section directly contains evidence for the question; a section that merely mentions the product but not the asked topic must score 4 or less. A section naming a technology that delivers the asked benefit (e.g. energy saving) is strong evidence.
- highlight_evidence {"ids": ["s12", "s22"]} -> highlight the final evidence, best first. Include EVERY section scored 6+. If nothing scored 6+, pass empty ids.

Strategy: search with translated keywords -> read the hits (about 4-6 sections total, in batches of 4) -> score them all -> highlight. Prefer concrete evidence (spec values, consumption numbers, named technologies) over generic marketing.`;

// Section ids MUST be enum-constrained: free-form string ids get hallucinated
// (Nano invents Turkish-looking ids); enum flips id matching from 0% to 100%.
const schemaFor = (tools, sectionIds) => ({
  type: 'object',
  required: ['tool'],
  properties: {
    tool: { type: 'string', enum: tools },
    args: {
      type: 'object',
      properties: {
        queries: { type: 'array', items: { type: 'string' }, maxItems: 4 },
        ids: { type: 'array', items: { type: 'string', enum: sectionIds }, maxItems: 5 },
        scores: {
          type: 'array', maxItems: 10,
          items: {
            type: 'object', required: ['id', 'score', 'reason'],
            properties: { id: { type: 'string', enum: sectionIds }, score: { type: 'number' }, reason: { type: 'string' } },
          },
        },
      },
    },
  },
});

// Fold diacritics so the model's ASCII keywords ("tuketim") hit Turkish text ("tüketim").
const fold = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i');

// Nano occasionally never resolves a prompt; a watchdog turns that into a
// recoverable error instead of an infinite "Thinking…".
const withTimeout = (promise, ms, label) => {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms / 1000}s`)), ms); }),
  ]);
};

export async function runQuestion(question, { onEvent, signal }) {
  const emit = (type, data) => onEvent?.({ type, ...data });
  const trace = [];
  const saveTrace = () => { if (window.__nanolens) window.__nanolens.lastTrace = trace; };

  emit('phase', { label: 'Indexing page sections' });
  const sections = indexSections();
  const byId = new Map(sections.map((s) => [s.id, s]));
  const sectionIds = sections.map((s) => s.id);
  if (!sections.length) { emit('empty', { reason: 'No readable sections found on this page.' }); return; }

  // temperature/topK are silently ignored on the web Prompt API — don't imply otherwise.
  const session = await LanguageModel.create({
    initialPrompts: [{ role: 'system', content: SYSTEM_PROMPT }],
    signal,
  });

  // Oversize inputs are rejected pre-flight by Nano; measuring is cheap and accurate.
  const fitInput = async (text) => {
    const room = session.contextWindow - session.contextUsage - 600;
    if (room <= 0) return text.slice(0, 1500);
    const used = await session.measureContextUsage(text);
    return used > room ? text.slice(0, Math.floor(text.length * room / used)) : text;
  };

  const state = { read: new Set(), scores: new Map(), highlighted: null, pushedBack: false, hits: new Set(), searched: new Map(), listed: null };
  const unreadHits = () => [...state.hits].filter((id) => !state.read.has(id));
  // A section read but never scored is invisible to every downstream decision.
  const unscoredReads = () => [...state.read].filter((id) => !state.scores.has(id));

  const tools = {
    // The outline never changes; re-listing it just burns a turn.
    list_sections: () => {
      if (state.listed) return `Already listed. ${state.listed}`;
      state.listed = 'PAGE SECTIONS:\n' + sections.map((s) => `${s.id} | ${s.title.slice(0, 48)}${s.hidden ? ' [hidden]' : ''}`).join('\n');
      return state.listed;
    },
    search_sections: ({ queries = [] }) => {
      const qs = queries.slice(0, 4).map(fold).filter((q) => q.length > 1);
      if (!qs.length) return 'ERROR: pass 1-4 short keyword strings in "queries".';
      // Nano re-runs identical searches and burns whole turns on them.
      const key = qs.join('|');
      if (state.searched.has(key)) {
        return `Already searched those terms. ${state.searched.get(key)} Do not search again — read unread hits or score.`;
      }
      const lines = qs.map((q) => {
        const hits = sections.filter((s) => fold(s.text + ' ' + s.title).includes(q)).slice(0, 6);
        hits.forEach((h) => state.hits.add(h.id));
        return `"${q}": ${hits.length ? hits.map((h) => `${h.id} (${h.title.slice(0, 40)})`).join(', ') : 'no matches'}`;
      });
      const out = 'SEARCH RESULTS (read ALL of these hits before scoring):\n' + lines.join('\n');
      state.searched.set(key, out);
      return out;
    },
    read_section: ({ ids = [] }) => {
      const fresh = [...new Set(ids)].filter((id) => byId.has(id) && !state.read.has(id));
      const remind = () => unreadHits().length
        ? ` Unread search hits: ${unreadHits().slice(0, 5).join(', ')}.` : '';
      if (!fresh.length) return `ERROR: those sections are unknown or already read.${remind()}`;
      if (state.read.size >= 8) return 'Read limit reached. Call score_relevance now.';
      const picked = fresh.slice(0, READ_BATCH).map((id) => byId.get(id));
      picked.forEach((s) => state.read.add(s.id));
      // Say what was dropped — silently truncating makes the model believe it read them.
      const dropped = fresh.slice(READ_BATCH);
      const undelivered = dropped.length ? `\nNOT delivered: ${dropped.join(', ')} — call read_section again for it.` : '';
      return picked.map((s) => `== ${s.id}: ${s.title} ==\n${s.text.slice(0, READ_CHAR_CAP)}`).join('\n\n') + undelivered + remind();
    },
    score_relevance: ({ scores = [] }) => {
      // Search hits count too: a title-level match is enough to judge relevance,
      // and rejecting those scores sent the model into a read/score deadlock.
      const valid = scores.filter((x) => byId.has(x.id) && (state.read.has(x.id) || state.hits.has(x.id)));
      valid.forEach((x) => state.scores.set(x.id, x)); // merge — model may score in batches
      if (!valid.length) return 'ERROR: score only sections you have read or found via search.';
      const top = [...state.scores.values()].sort((a, b) => b.score - a.score).slice(0, 5);
      const nudge = unreadHits().length && state.read.size < 6
        ? ` Search hits ${unreadHits().slice(0, 4).join(', ')} are still unread — read them before highlighting if they could hold evidence.` : '';
      const unscored = unscoredReads().length
        ? ` Read but unscored: ${unscoredReads().join(', ')} — score them before highlighting.` : '';
      return `Recorded. Current ranking: ${top.map((x) => `${x.id}(${x.score})`).join(', ')}.${nudge}${unscored}`;
    },
    highlight_evidence: ({ ids = [] }) => {
      // Protocol pushback, only when the model clearly under-selected — an eager
      // pushback made it pad the list with sections its own reasons called weak.
      const best = [...state.scores.values()].filter((x) => x.score >= 7);
      const missing = best.filter((x) => !ids.includes(x.id)).map((x) => x.id);
      if (ids.length < 2 && missing.length && best.length >= 2 && !state.pushedBack) {
        state.pushedBack = true;
        return `ERROR: you scored ${missing.join(', ')} at 7+ but did not include them. Call highlight_evidence again with ALL strong evidence.`;
      }
      // An empty selection while strong scores are on record is a protocol slip,
      // not a verdict — never let it end the run with nothing rendered.
      const scored = [...state.scores.values()].filter((x) => x.score >= 6).sort((a, b) => b.score - a.score);
      let want = [...new Set(ids)];
      const overridden = !want.length && scored.length;
      if (overridden) want = scored.slice(0, HIGHLIGHT_CAP).map((x) => x.id);

      // Every requested id is either kept or explained — never silently dropped.
      // An explicit pick is itself an endorsement, so a section the model has
      // actually seen is adopted even without a recorded score.
      const notes = [], scoredPicks = [], adopted = [];
      for (const id of want) {
        const s = byId.get(id), sc = state.scores.get(id);
        if (!s) notes.push(`${id} (unknown id)`);
        else if (sc && sc.score < 6) notes.push(`${id} (scored ${sc.score}, below 6)`);
        else if (sc) scoredPicks.push({ ...s, score: sc.score, reason: sc.reason });
        else if (state.read.has(id) || state.hits.has(id)) adopted.push({ ...s, reason: 'selected as evidence' });
        else notes.push(`${id} (never read or found)`);
      }
      scoredPicks.sort((a, b) => b.score - a.score);
      const kept = [...scoredPicks, ...adopted]; // scored first, then the model's own order
      kept.slice(HIGHLIGHT_CAP).forEach((s) => notes.push(`${s.id} (over cap)`));
      let final = kept.slice(0, HIGHLIGHT_CAP);
      let note = notes.length ? ` Dropped: ${notes.join(', ')}.` : '';
      if (!final.length && want.length) {
        final = want.map((id) => byId.get(id)).filter(Boolean).slice(0, 3)
          .map((s) => ({ ...s, score: state.scores.get(s.id)?.score, reason: state.scores.get(s.id)?.reason }));
        if (final.length) note = ' None of your picks scored 6+; highlighting them as-is.';
      }
      state.highlighted = final;
      if (overridden) return `Empty selection overridden by your recorded scores: ${final.map((s) => s.id).join(', ')}.${note}`;
      return final.length ? `Highlighted ${final.length} section${final.length === 1 ? '' : 's'}.${note}` : `Nothing highlighted.${note}`;
    },
  };

  const allowedNow = (turn) => {
    const nearBudget = session.contextUsage > session.contextWindow * 0.7 || turn >= MAX_TURNS - 2;
    // Never narrow to a single tool the model has no way of satisfying — always
    // leave an escape hatch, or the loop ping-pongs errors until MAX_TURNS.
    if (nearBudget) return state.scores.size ? ['highlight_evidence']
      : state.read.size ? ['score_relevance', 'read_section']
      : ['search_sections', 'list_sections', 'read_section'];
    if (!state.read.size) return ['search_sections', 'list_sections', 'read_section'];
    if (!state.scores.size) return ['search_sections', 'list_sections', 'read_section', 'score_relevance'];
    return ['read_section', 'score_relevance', 'highlight_evidence'];
  };

  // The loop can die mid-flight (watchdog / oversize input) with sections read
  // but nothing scored. One clean session, one shot at picks + answer together,
  // beats handing the shopper a bare error.
  const freshFinish = async () => {
    if (!state.read.size) return false;
    let s2;
    try {
      session.destroy(); // free the wedged session before asking for another
      s2 = await LanguageModel.create({ initialPrompts: [{ role: 'system', content: SYSTEM_PROMPT }] });
      // Unread search hits belong in here too: on a wedged run the best evidence
      // is often a hit the model never got to read, and recovery must still see it.
      const digest = [
        ...[...state.read].map((id) => byId.get(id)).map((s) => `${s.id} | ${s.title} | ${s.text.slice(0, 300)}`),
        ...unreadHits().map((id) => byId.get(id)).map((s) => `${s.id} | ${s.title} | ${s.hint}`),
      ].join('\n');
      const raw = await withTimeout(s2.prompt(
        `Shopper question: "${question}"\n\nPage sections you have seen:\n${digest}\n\nPick the section ids that answer the question and write a 40-word English answer.`,
        {
          responseConstraint: {
            type: 'object', required: ['ids', 'answer'],
            properties: {
              ids: { type: 'array', items: { type: 'string', enum: sectionIds }, maxItems: HIGHLIGHT_CAP },
              answer: { type: 'string' },
            },
          },
          omitResponseConstraintInput: true, signal,
        },
      ), 30000, 'recovery call');
      const out = JSON.parse(raw);
      trace.push({ recovery: out }); saveTrace();
      const picks = [...new Set(out.ids || [])].map((id) => byId.get(id)).filter((s) => s?.el.isConnected);
      if (!picks.length) return false;
      state.highlighted = picks;
      if (signal?.aborted) return true;
      emit('highlighted', { items: picks, count: applyHighlights(picks) });
      emit('done', { answer: stripIds(String(out.answer || '')), items: picks, trace });
      return true;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      trace.push({ recoveryError: String(e) }); saveTrace();
      return false;
    } finally {
      s2?.destroy();
    }
  };

  const finalizeFromScores = () => {
    const strong = [...state.scores.values()].filter((x) => x.score >= 6)
      .sort((a, b) => b.score - a.score).map((x) => x.id);
    state.pushedBack = true; // last-resort salvage: commit, never push back
    if (strong.length) tools.highlight_evidence({ ids: strong });
    return !!state.highlighted;
  };

  try {
    let input = `Shopper question: "${question}"\nBegin.`;
    let quotaRetried = false;
    for (let turn = 1; turn <= MAX_TURNS && !state.highlighted; turn++) {
      const allowed = allowedNow(turn);
      if (allowed.length === 1 && turn > 1) input += `\n(You must call ${allowed[0]} now.)`;
      const opts = { responseConstraint: schemaFor(allowed, sectionIds), omitResponseConstraintInput: true, signal };

      let raw, call;
      try {
        input = await fitInput(input);
        // kErrorUnknown is a transient Nano failure on prompt(); retry the SAME
        // input once — the model never produced output, so no "bad reply" framing.
        try {
          raw = await withTimeout(session.prompt(input, opts), 30000, 'model call');
        } catch (e1) {
          if (e1.name === 'AbortError' || e1.name === 'QuotaExceededError' || /timed out/.test(String(e1))) throw e1;
          trace.push({ turn, transientError: String(e1) }); saveTrace();
          raw = await withTimeout(session.prompt(input, opts), 30000, 'model call');
        }
        call = JSON.parse(raw);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        trace.push({ turn, input: input.slice(0, 1500), raw, error: String(e) }); saveTrace();
        // A rejected oversize input is not committed and does not corrupt the
        // session — one smaller retry on the same session is the cheap fix.
        if (e.name === 'QuotaExceededError' && !quotaRetried) {
          quotaRetried = true;
          input = input.slice(0, 1500);
          turn--;
          continue;
        }
        if (/timed out/.test(String(e)) || e.name === 'QuotaExceededError') {
          // Session is wedged or out of context — salvage what we have.
          if (finalizeFromScores()) break;
          if (await freshFinish()) return;
          throw e;
        }
        emit('tool', { name: 'retry', detail: String(e).slice(0, 120) });
        input = 'Your last reply was not a valid tool call. Reply with exactly one JSON tool call.';
        continue;
      }
      trace.push({ turn, allowed, call }); saveTrace();
      if (!allowed.includes(call.tool)) { input = `Tool ${call.tool} is not allowed now. Allowed: ${allowed.join(', ')}.`; continue; }

      emit('tool', { name: call.tool, args: call.args });
      // A throwing tool must not kill the run — hand the error back to the model.
      try {
        const result = tools[call.tool](call.args || {});
        trace[trace.length - 1].result = result.slice(0, 1500); saveTrace();
        emit('tool_done', { name: call.tool, args: call.args, result, state });
        input = `TOOL RESULT (${call.tool}):\n${result}\n\nNext tool call.`;
      } catch (e) {
        trace[trace.length - 1].result = `TOOL ERROR: ${e.message}`; saveTrace();
        input = `TOOL ERROR (${call.tool}): ${e.message}. Try a different call.`;
      }
    }

    if (!state.highlighted && !finalizeFromScores()) {
      // Nothing scored 6+ is a legitimate "no evidence" answer, not a crash.
      emit(state.scores.size ? 'empty' : 'error', state.scores.size
        ? { reason: 'Nothing on this page scored as strong evidence.' }
        : { message: 'The model never reached a final highlight decision.' });
      return;
    }

    // Sections can detach while the model works; a stale element would desync
    // the badge numbers from the evidence list.
    state.highlighted = state.highlighted.filter((s) => s.el.isConnected);

    if (!state.highlighted.length) {
      emit('empty', { reason: 'No section on this page holds strong evidence for that question.' });
      return;
    }

    if (signal?.aborted) return; // don't resurrect the overlay after close/supersede
    const count = applyHighlights(state.highlighted);
    emit('highlighted', { items: state.highlighted, count });

    // Final shopper-facing answer, streamed (watchdog on the whole stream).
    emit('answer_start', {});
    let answer = '';
    try {
      await withTimeout((async () => {
        const stream = session.promptStreaming(
          `The evidence is now highlighted for the shopper. Write the final answer to: "${question}".
2-4 sentences, max 75 words, English, based ONLY on sections you read. Say what each highlighted section shows. Use only numbers that appear in sections you read — never invent figures. Never mention section ids (like s12) in the final answer. Plain text, no JSON, no markdown.`,
          { signal },
        );
        for await (const chunk of stream) { answer += chunk; emit('answer_chunk', { chunk, answer: answer.trim() }); }
      })(), 45000, 'final answer');
    } catch (e) {
      // Highlights are already on the page — finish with whatever text we got.
      if (e.name === 'AbortError') throw e;
      trace.push({ answerError: String(e) });
    }
    emit('done', { answer: stripIds(answer), items: state.highlighted, trace });
  } finally {
    saveTrace();
    try { session.destroy(); } catch { /* freshFinish may have destroyed it already */ }
  }
}
