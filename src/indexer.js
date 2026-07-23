// Generic PDP section extraction. No site-specific selectors — heuristics only,
// so the same flow works on any product page.

const EXCLUDE = [
  '#nanolens-host', '#nanolens-overlay-host', 'script', 'style', 'noscript', 'svg',
  'iframe', 'nav', 'header', 'footer', '[role="navigation"]', '[class*="cookie"]',
  '[id*="onetrust"]', '[class*="breadcrumb"]', '[class*="newsletter"]',
  '[class*="banner"]', 'form',
].join(',');

// Class-name fragments that suggest a content section on retail pages.
const SIGNAL_RE = /spec|feature|tech|detail|review|accordion|attribute|benefit|highlight|comparison|description|info|program|energy|dimension|warranty|content/i;
const SIGNAL_TAGS = new Set(['SECTION', 'ARTICLE', 'TABLE', 'DL']);

const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

function classStr(el) {
  return typeof el.className === 'string' ? el.className : '';
}

function isDisplayed(el) {
  // offsetParent is null for display:none subtrees and position:fixed elements.
  return el.offsetParent !== null || getComputedStyle(el).position === 'fixed';
}

// Readable text: innerText for visible elements (respects layout), textContent
// fallback for hidden ones (innerText of display:none is empty).
function readableText(el, hidden) {
  if (el.tagName === 'TABLE' || el.tagName === 'DL' || el.querySelector(':scope > table')) {
    const rows = [...el.querySelectorAll('tr')].map((tr) =>
      [...tr.children].map((c) => norm(c.textContent)).filter(Boolean).join(': ')
    ).filter(Boolean);
    if (rows.length) return rows.join('\n');
    const dts = [...el.querySelectorAll('dt')];
    if (dts.length) return dts.map((dt) => `${norm(dt.textContent)}: ${norm(dt.nextElementSibling?.textContent)}`).join('\n');
  }
  return norm(hidden ? el.textContent : el.innerText || el.textContent);
}

function inferTitle(el, text) {
  const h = el.querySelector('h1,h2,h3,h4,h5,h6,[class*="title"],[class*="heading"],legend,caption,th,strong,b');
  const t = norm(h?.textContent).slice(0, 70);
  if (t && t.length >= 3) return t;
  const aria = norm(el.getAttribute('aria-label'));
  if (aria) return aria.slice(0, 70);
  return text.slice(0, 50) + '…';
}

function hasHeading(el) {
  return !!el.querySelector('h1,h2,h3,h4,h5,h6');
}

export function indexSections() {
  const candidates = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest(EXCLUDE)) continue;
    const tag = el.tagName;
    if (!SIGNAL_TAGS.has(tag) && !SIGNAL_RE.test(classStr(el)) && !(tag === 'DIV' && hasHeading(el))) continue;
    const hidden = !isDisplayed(el);
    if (hidden && el.closest('[aria-hidden="true"]') && !el.closest('[role="tabpanel"]')) continue;
    // Interactive widgets (delivery checkers, OTP modals, notify-me forms) are not product evidence.
    if (el.closest('[role="dialog"], [aria-modal="true"], [class*="modal"], [class*="popup"], [class*="drawer"]')) continue;
    if (el.querySelector('input, select, textarea')) continue;
    const text = readableText(el, hidden);
    if (text.length < 60 || text.length > 6000) continue;
    candidates.push({ el, text, hidden, depth: (() => { let d = 0, n = el; while ((n = n.parentElement)) d++; return d; })() });
  }

  // Containment dedupe: deepest-first greedy accept, so we keep the most
  // specific meaningful block (e.g. one feature card, not the whole grid).
  candidates.sort((a, b) => b.depth - a.depth);
  let accepted = [];
  for (const c of candidates) {
    if (accepted.some((a) => c.el.contains(a.el))) continue;
    accepted.push(c);
  }

  // Content dedupe: lazy-rendered pages ship a hidden twin of the same spec
  // block. Both get scored, both eat a highlight slot, and the hidden one paints
  // a zero-size ghost box. Keep the visible instance whichever came first.
  const byText = new Map();
  for (const c of accepted) {
    const key = c.text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').slice(0, 200);
    const prev = byText.get(key);
    if (!prev || (prev.hidden && !c.hidden)) byText.set(key, c);
  }
  accepted = [...byText.values()];

  // Cap at 40 sections by a simple signal score; merging siblings is the upgrade path.
  if (accepted.length > 40) {
    const score = (c) =>
      (hasHeading(c.el) ? 3 : 0) + (SIGNAL_RE.test(classStr(c.el)) ? 2 : 0) +
      (SIGNAL_TAGS.has(c.el.tagName) ? 2 : 0) + Math.sqrt(c.text.length) / 10 - (c.hidden ? 1 : 0);
    accepted.sort((a, b) => score(b) - score(a));
    accepted.length = 40;
  }

  // Document order for stable, scannable ids.
  accepted.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);

  return accepted.map((c, i) => {
    return {
      id: 's' + (i + 1),
      el: c.el,
      hidden: c.hidden,
      title: inferTitle(c.el, c.text),
      hint: c.text.slice(0, 70),
      text: c.text.length > 900 ? c.text.slice(0, 900) + '…' : c.text,
    };
  });
}
