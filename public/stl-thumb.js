/**
 * STL thumbnail hover tooltip — one shared floating tooltip, populated on
 * demand for any element with `data-thumb-part="<part_id>"`. Rendered
 * thumbnails live at /thumbnails/<part_id>.png. Missing thumbnails show a
 * brief placeholder then hide themselves.
 *
 * Event delegation on document, so elements added after load (BOM expands,
 * table re-renders) pick up the hover behavior automatically.
 */
(function () {
  const THUMB_PX = 200;           // rendered PNGs are 512, we display at 200
  const OFFSET = 12;              // gap between hover target and tooltip
  const FADE_MS = 120;

  let tip = null, img = null, label = null, activeEl = null, hideTimer = null;
  // Per-partId cache-bust version. Bumped by window.bustStlThumb() after a
  // re-render lands so the next hover (or the active tooltip, if it's
  // currently showing this part) reloads the PNG with a fresh URL. The
  // browser can't cache `/thumbnails/X.png?v=1` and `/thumbnails/X.png?v=2`
  // as the same resource, which is the whole point.
  const bustVersion = new Map();
  function urlForPart(partId) {
    const base = '/thumbnails/' + encodeURIComponent(partId) + '.png';
    const v = bustVersion.get(partId);
    return v ? base + '?v=' + v : base;
  }

  function ensureDom() {
    if (tip) return;
    tip = document.createElement('div');
    tip.className = 'stl-thumb-tip';
    tip.setAttribute('hidden', '');
    img = document.createElement('img');
    img.className = 'stl-thumb-tip-img';
    img.alt = '';
    label = document.createElement('div');
    label.className = 'stl-thumb-tip-label';
    tip.appendChild(img);
    tip.appendChild(label);
    document.body.appendChild(tip);
  }

  function position(el) {
    const r = el.getBoundingClientRect();
    const tipW = tip.offsetWidth || (THUMB_PX + 20);
    const tipH = tip.offsetHeight || (THUMB_PX + 40);
    // Default: place to the right of the element, vertically centered.
    let left = r.right + OFFSET;
    let top = r.top + (r.height / 2) - (tipH / 2);
    // If it'd clip the right edge, flip to the left.
    if (left + tipW > window.innerWidth - 8) left = r.left - tipW - OFFSET;
    // Clamp to viewport.
    if (left < 8) left = 8;
    if (top < 8) top = 8;
    if (top + tipH > window.innerHeight - 8) top = window.innerHeight - tipH - 8;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function show(el, partId, partName) {
    ensureDom();
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    activeEl = el;

    // Reset image state so we can tell a 404 apart from a slow load.
    img.onload = () => { if (activeEl === el) position(el); };
    img.onerror = () => {
      // No thumbnail yet — hide rather than show a broken image icon.
      if (activeEl === el) hide(true);
    };
    img.src = urlForPart(partId);

    label.textContent = partName
      ? `${partName} · ${partId}`
      : partId;

    tip.removeAttribute('hidden');
    // Position once so the tip has dimensions, then reposition after image
    // loads in case its final size matters (it shouldn't — CSS fixes it — but
    // it's cheap insurance for pre-image-load sizing).
    position(el);
    // Next frame to trigger the CSS fade-in.
    requestAnimationFrame(() => tip.setAttribute('data-show', '1'));
  }

  function hide(immediate) {
    if (!tip) return;
    activeEl = null;
    tip.removeAttribute('data-show');
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      tip.setAttribute('hidden', '');
      hideTimer = null;
    }, immediate ? 0 : FADE_MS);
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest('[data-thumb-part]');
    if (!el) return;
    const id = el.dataset.thumbPart;
    if (!id) return;
    const name = el.dataset.thumbName || el.getAttribute('title') || el.textContent?.trim() || '';
    show(el, id, name);
  });

  document.addEventListener('mouseout', (e) => {
    const el = e.target.closest('[data-thumb-part]');
    if (!el) return;
    // Still inside the same hover target? Ignore bubble-up from children.
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    hide();
  });

  // Re-position on scroll so the tooltip doesn't drift off its target. Only
  // work to do if a tooltip is visible; passive listener keeps it cheap.
  window.addEventListener('scroll', () => { if (activeEl) position(activeEl); }, { passive: true, capture: true });
  window.addEventListener('resize', () => { if (activeEl) position(activeEl); });

  // Public hook — called by the catalog page after a successful thumbnail
  // re-render. Bumps the per-partId version so any subsequent hover loads
  // the fresh PNG via a new URL, AND if the tooltip is currently showing
  // this part, swap its src in place so the user sees the change without
  // having to re-hover.
  window.bustStlThumb = function bustStlThumb(partId) {
    if (!partId) return;
    bustVersion.set(partId, Date.now());
    if (activeEl && img && activeEl.dataset.thumbPart === partId) {
      img.src = urlForPart(partId);
    }
  };
})();
