/**
 * Color swatch hover preview — one shared floating panel that pops a larger
 * solid block of the exact color plus name + hex for any element with
 * `data-color-hex="#XXXXXX"` (and optional `data-color-name="Cobalt Blue"`).
 *
 * Keeps the small dots in BOM / Parts / Parts List scannable at rest, while
 * giving an unmistakable view of the real color on hover — the tiny 14px
 * circles are easy to misread (navy vs cobalt vs royal blue all look close).
 *
 * Event delegation so new rows rendered after page load pick it up for free.
 */
(function () {
  const PX = 160;          // color block edge in pixels
  const OFFSET = 12;       // gap between the swatch and the preview
  const FADE_MS = 120;

  let tip = null, block = null, nameEl = null, hexEl = null;
  let activeEl = null, hideTimer = null;

  function ensureDom() {
    if (tip) return;
    tip = document.createElement('div');
    tip.className = 'color-preview-tip';
    tip.setAttribute('hidden', '');
    block = document.createElement('div');
    block.className = 'color-preview-block';
    nameEl = document.createElement('div');
    nameEl.className = 'color-preview-name';
    hexEl = document.createElement('div');
    hexEl.className = 'color-preview-hex';
    tip.appendChild(block);
    tip.appendChild(nameEl);
    tip.appendChild(hexEl);
    document.body.appendChild(tip);
  }

  function position(el) {
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth || (PX + 24);
    const th = tip.offsetHeight || (PX + 60);
    // Default: to the right of the swatch, centered vertically.
    let left = r.right + OFFSET;
    let top = r.top + (r.height / 2) - (th / 2);
    if (left + tw > window.innerWidth - 8) left = r.left - tw - OFFSET;
    if (left < 8) left = 8;
    if (top < 8) top = 8;
    if (top + th > window.innerHeight - 8) top = window.innerHeight - th - 8;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function show(el, hex, name) {
    ensureDom();
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    activeEl = el;
    block.style.background = hex;
    nameEl.textContent = name || '';
    nameEl.style.display = name ? '' : 'none';
    hexEl.textContent = hex.toUpperCase();
    tip.removeAttribute('hidden');
    position(el);
    requestAnimationFrame(() => tip.setAttribute('data-show', '1'));
  }

  function hide() {
    if (!tip) return;
    activeEl = null;
    tip.removeAttribute('data-show');
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      tip.setAttribute('hidden', '');
      hideTimer = null;
    }, FADE_MS);
  }

  function normalizeHex(raw) {
    if (!raw) return null;
    let h = String(raw).trim();
    if (!h.startsWith('#')) h = '#' + h;
    // #RGB → #RRGGBB
    if (/^#[0-9a-f]{3}$/i.test(h)) {
      h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
    }
    return /^#[0-9a-f]{6}$/i.test(h) ? h : null;
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest('[data-color-hex]');
    if (!el) return;
    const hex = normalizeHex(el.dataset.colorHex);
    if (!hex) return;
    const name = el.dataset.colorName || '';
    show(el, hex, name);
  });

  document.addEventListener('mouseout', (e) => {
    const el = e.target.closest('[data-color-hex]');
    if (!el) return;
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    hide();
  });

  window.addEventListener('scroll', () => { if (activeEl) position(activeEl); }, { passive: true, capture: true });
  window.addEventListener('resize', () => { if (activeEl) position(activeEl); });
})();
