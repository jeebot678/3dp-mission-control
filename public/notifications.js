/* Toast notifications.
 *
 * Polls /api/notifications every 5s. The server's response is the full
 * current set of role-visible toasts (max 5, FIFO-trimmed server-side).
 * Each poll, the client reconciles its rendered toasts against the response:
 *
 *   - ids in the response that aren't on screen → render with entry anim
 *   - ids on screen that aren't in the response → tear down with exit anim
 *     (someone else dismissed it, or FIFO eviction kicked it out)
 *
 * Clicking the X optimistically removes the toast locally, then POSTs the
 * dismiss to the server. Other clients drop it on their next poll.
 *
 * No localStorage, no auto-dismiss timer, no per-session bookkeeping. Server
 * is the source of truth; client is a render of that state. Page refresh
 * naturally re-renders the same active set.
 */
(function () {
  const POLL_INTERVAL_MS = 5000;

  let container = null;
  let pollTimer = null;
  // id → { el, dismissing }. dismissing flag prevents the next poll from
  // re-rendering a toast we just optimistically removed (server hasn't
  // processed our DELETE yet so it's still in the response).
  const shown = new Map();

  function ensureStyles() {
    if (document.getElementById('toast-styles')) return;
    const style = document.createElement('style');
    style.id = 'toast-styles';
    style.textContent = `
      .toast-container {
        position: fixed;
        top: calc(var(--topbar-h, 64px) + 12px);
        right: 20px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        z-index: 700;
        pointer-events: none;
        max-width: min(380px, calc(100vw - 40px));
      }
      .toast {
        pointer-events: auto;
        background: rgba(20, 20, 24, 0.96);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-left: 3px solid var(--toast-accent, #88aaff);
        border-radius: 8px;
        padding: 12px 14px 12px 14px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        color: #fff;
        font-family: inherit;
        font-size: 13px;
        line-height: 1.4;
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 8px;
        animation: toast-in 0.22s ease-out;
      }
      .toast.toast-leaving {
        animation: toast-out 0.18s ease-in forwards;
      }
      .toast--success { --toast-accent: #2ec27e; }
      .toast--error   { --toast-accent: #ff5c5c; }
      .toast--warning { --toast-accent: #f5b400; }
      .toast--info    { --toast-accent: #88aaff; }
      .toast-title {
        font-weight: 600;
        font-size: 13px;
        color: #fff;
      }
      /* Body is collapsed by default and reveals on hover. The grid trick
         animates from 0fr to 1fr so the transition runs to the body's
         natural height — no magic max-height value needed. */
      .toast-body-wrap {
        display: grid;
        grid-template-rows: 0fr;
        margin-top: 0;
        transition: grid-template-rows 0.22s ease, margin-top 0.22s ease;
      }
      .toast:hover .toast-body-wrap,
      .toast:focus-within .toast-body-wrap {
        grid-template-rows: 1fr;
        margin-top: 4px;
      }
      .toast-body {
        overflow: hidden;
        color: rgba(255, 255, 255, 0.72);
        font-size: 12px;
      }
      .toast-close {
        background: none;
        border: none;
        color: rgba(255, 255, 255, 0.45);
        cursor: pointer;
        padding: 0 2px;
        font-size: 16px;
        line-height: 1;
        align-self: start;
        font-family: inherit;
      }
      .toast-close:hover { color: #fff; }
      @keyframes toast-in {
        from { opacity: 0; transform: translateX(20px); }
        to   { opacity: 1; transform: translateX(0); }
      }
      @keyframes toast-out {
        from { opacity: 1; transform: translateX(0); }
        to   { opacity: 0; transform: translateX(20px); }
      }
    `;
    document.head.appendChild(style);
  }

  function ensureContainer() {
    if (container) return container;
    container = document.createElement('div');
    container.className = 'toast-container';
    container.setAttribute('role', 'status');
    container.setAttribute('aria-live', 'polite');
    document.body.appendChild(container);
    return container;
  }

  function escape(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function severityClass(sev) {
    const s = String(sev || 'info').toLowerCase();
    if (s === 'success' || s === 'error' || s === 'warning' || s === 'info') return `toast--${s}`;
    return 'toast--info';
  }

  function renderToast(n) {
    ensureContainer();
    const el = document.createElement('div');
    el.className = `toast ${severityClass(n.severity)}`;
    el.setAttribute('data-notif-id', n.id);
    el.innerHTML = `
      <div>
        ${n.title ? `<div class="toast-title">${escape(n.title)}</div>` : ''}
        ${n.body ? `<div class="toast-body-wrap"><div class="toast-body">${escape(n.body)}</div></div>` : ''}
      </div>
      <button class="toast-close" type="button" aria-label="Dismiss">&times;</button>
    `;
    el.querySelector('.toast-close').addEventListener('click', () => userDismiss(n.id));
    container.appendChild(el);
    shown.set(n.id, { el, dismissing: false });
  }

  function removeToast(id) {
    const entry = shown.get(id);
    if (!entry) return;
    shown.delete(id);
    entry.el.classList.add('toast-leaving');
    setTimeout(() => {
      if (entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
    }, 180);
  }

  // User-initiated dismissal: optimistically remove locally, then tell the
  // server. We mark the entry as `dismissing` so if the server hasn't
  // processed the POST yet on the next poll, we don't re-render the same
  // toast (the server's response will still include it for one cycle).
  async function userDismiss(id) {
    const entry = shown.get(id);
    if (!entry || entry.dismissing) return;
    entry.dismissing = true;
    removeToast(id);
    try {
      await fetch(`/api/notifications/${encodeURIComponent(id)}/dismiss`, {
        method: 'POST',
        credentials: 'same-origin',
      });
    } catch {
      // Network error — the toast is already gone locally; on next
      // successful poll the server will re-include it and we'll re-render.
      // Acceptable: the user's intent (X) takes precedence in the moment.
    }
  }

  async function poll() {
    let r;
    try {
      r = await fetch('/api/notifications', { credentials: 'same-origin' });
    } catch { return; }
    if (!r.ok) return;
    let data;
    try { data = await r.json(); } catch { return; }
    const incoming = Array.isArray(data.notifications) ? data.notifications : [];
    const incomingIds = new Set(incoming.map(n => n.id));

    // Add anything new — but skip ids we just user-dismissed locally; the
    // server's POST handler hasn't necessarily processed by now.
    for (const n of incoming) {
      const existing = shown.get(n.id);
      if (existing) continue;
      renderToast(n);
    }

    // Remove anything the server no longer has (other-user dismiss, FIFO
    // eviction, or our own POST landing).
    for (const [id, entry] of shown) {
      if (!incomingIds.has(id) && !entry.dismissing) {
        removeToast(id);
      } else if (!incomingIds.has(id) && entry.dismissing) {
        // Server confirmed our dismiss — we already removed the DOM node.
        // Just clear the flag so the entry is fully gone.
        shown.delete(id);
      }
    }
  }

  function init() {
    ensureStyles();
    poll();
    pollTimer = setInterval(poll, POLL_INTERVAL_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
