// Evidence highlight overlay: fixed-position boxes + numbered badges in an
// isolated top-layer host, repositioned every frame while active.

let host = null;
let raf = 0;
let items = [];

// Held live — the user can flip Reduce Motion mid-session, and the snippet stays injected.
const RM = matchMedia('(prefers-reduced-motion: reduce)');

function ensureHost() {
  if (host?.isConnected) return host;
  host = document.createElement('div');
  host.id = 'nanolens-overlay-host';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    :host { position: fixed; inset: 0; pointer-events: none; z-index: 2147483645; }
    .box { position: fixed; border: 2px solid #14140D; border-radius: 0;
      background: rgba(199, 242, 76, 0.18); box-shadow: 4px 4px 0 rgba(20, 20, 13, 0.45);
      transition: opacity 200ms ease; }
    .box.pulse { animation: nl-pulse 1s ease 2; }
    @keyframes nl-pulse {
      0%, 100% { background: rgba(199, 242, 76, 0.18); box-shadow: 4px 4px 0 rgba(20, 20, 13, 0.45); }
      50% { background: rgba(199, 242, 76, 0.42); box-shadow: 8px 8px 0 rgba(20, 20, 13, 0.55); }
    }
    .badge { position: absolute; top: -15px; left: 10px; display: flex; align-items: center; gap: 6px;
      background: #14140D; color: #FFFDF5;
      font: 600 11px/1 ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
      letter-spacing: 0.06em; padding: 6px 10px; border-radius: 0; white-space: nowrap;
      max-width: 320px; }
    .badge .t { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .badge .n { flex: none; display: inline-flex; align-items: center; justify-content: center;
      width: 16px; height: 16px; background: #C7F24C; color: #14140D;
      font: 700 10.5px/1 ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
      letter-spacing: 0; border-radius: 0; }
    @media (prefers-reduced-motion: reduce) {
      .box { transition: none; }
      .box.pulse { animation: none; }
    }
  </style>`;
  document.documentElement.appendChild(host);
  return host;
}

function reposition() {
  for (const it of items) {
    const r = it.el.getBoundingClientRect();
    const gone = r.width === 0 && r.height === 0;
    it.box.style.opacity = gone ? '0' : '1';
    it.box.style.left = r.left - 4 + 'px';
    it.box.style.top = r.top - 4 + 'px';
    it.box.style.width = r.width + 8 + 'px';
    it.box.style.height = r.height + 8 + 'px';
  }
}

function tick() {
  reposition();
  raf = items.length ? requestAnimationFrame(tick) : 0;
}

// Best-effort reveal of evidence hidden inside an inactive tab panel.
function revealIfHidden(el) {
  if (el.offsetParent !== null) return;
  const panel = el.closest('[role="tabpanel"], [aria-hidden="true"]');
  if (!panel?.id) return;
  const sel = CSS.escape(panel.id);
  const ctrl = document.querySelector(`[aria-controls="${sel}"][role="tab"], [aria-controls="${sel}"][aria-expanded]`);
  if (ctrl && !ctrl.closest('form')) ctrl.click();
}

export function applyHighlights(sections) {
  clearHighlights();
  const root = ensureHost().shadowRoot;
  items = sections.filter((s) => s.el.isConnected).map((s, i) => {
    revealIfHidden(s.el);
    const box = document.createElement('div');
    box.className = 'box pulse';
    box.innerHTML = `<span class="badge"><span class="n">${i + 1}</span><span class="t"></span></span>`;
    box.querySelector('.t').append(s.title);
    root.appendChild(box);
    return { el: s.el, box };
  });
  // rAF is throttled in unfocused/background tabs, so the boxes would sit
  // unpositioned at 0,0 until the user scrolls. Place them now, and let scroll
  // and resize drive them directly as well as via the rAF loop.
  reposition();
  document.addEventListener('scroll', reposition, { capture: true, passive: true });
  addEventListener('resize', reposition);
  if (items.length && !raf) raf = requestAnimationFrame(tick);
  scrollToHighlight(0);
  return items.length;
}

export function scrollToHighlight(i) {
  const it = items[i];
  if (!it) return;
  it.el.scrollIntoView({ behavior: RM.matches ? 'auto' : 'smooth', block: 'center' });
  it.box.classList.remove('pulse');
  void it.box.offsetWidth; // restart animation
  it.box.classList.add('pulse');
}

export function clearHighlights() {
  cancelAnimationFrame(raf);
  raf = 0;
  items = [];
  document.removeEventListener('scroll', reposition, { capture: true });
  removeEventListener('resize', reposition);
  if (host?.isConnected) host.shadowRoot.querySelectorAll('.box').forEach((b) => b.remove());
}

export function destroyOverlay() {
  clearHighlights();
  host?.remove();
  host = null;
}
