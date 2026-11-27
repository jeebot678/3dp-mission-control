/* Inbox page — read-only v1.
 *
 * Reads from /api/inbox/* (which queries SQLite). The poller writes to
 * SQLite asynchronously, so this page never blocks on a scrape. The only
 * sync-to-poller calls happen on user actions:
 *   - opening a thread → POST .../active (heartbeat, drives 'active' tier)
 *   - clicking refresh → POST .../refresh (immediate poll on demand)
 */
(function () {
  const POLL_LIST_MS = 8_000;        // re-fetch list every 8s for live updates
  const POLL_MESSAGES_MS = 8_000;    // re-fetch open thread's messages every 8s
  const ACTIVE_HEARTBEAT_MS = 25_000;

  const els = {
    list: document.getElementById('inbox-list'),
    messages: document.getElementById('inbox-messages'),
    convHeader: document.getElementById('inbox-conv-header'),
    convName: document.getElementById('inbox-conv-name'),
    convSubject: document.getElementById('inbox-conv-subject'),
    banner: document.getElementById('inbox-auth-banner'),
    statusBrowser: document.getElementById('status-browser'),
    statusEtsy: document.getElementById('status-etsy'),
    statusEbay: document.getElementById('status-ebay'),
    listFooter: document.getElementById('inbox-list-footer'),
    listFooterMeta: document.getElementById('inbox-list-footer-meta'),
    listFooterToggle: document.getElementById('inbox-list-footer-toggle'),
    bannerText: document.getElementById('inbox-auth-banner-text'),
    refreshBtn: document.getElementById('inbox-refresh'),
    launchBtn: document.getElementById('inbox-launch-browser'),
    restartBtn: document.getElementById('inbox-restart-browser'),
    meta: document.getElementById('inbox-meta'),
    tabs: document.querySelectorAll('.inbox-platform-tab'),
  };

  // Visible-limit options for the bottom toggle. 0 = all.
  const LIMIT_OPTIONS = [12, 25, 50, 0];
  const LIMIT_STORAGE_KEY = 'inbox.visibleLimit';

  function loadLimit() {
    const v = parseInt(localStorage.getItem(LIMIT_STORAGE_KEY) || '12', 10);
    return LIMIT_OPTIONS.includes(v) ? v : 12;
  }

  const state = {
    threads: [],
    selectedThreadId: null,
    selectedMessages: [],
    platformFilter: '',  // '', 'etsy', or 'ebay'
    visibleLimit: loadLimit(),
    listTimer: null,
    msgTimer: null,
    heartbeatTimer: null,
  };

  // ------------- API ----------------

  async function api(method, path, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(path, opts);
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`${method} ${path} → ${r.status} ${t.slice(0, 200)}`);
    }
    return r.json();
  }

  function fetchThreads() { return api('GET', '/api/inbox/threads'); }
  function fetchStatus() { return api('GET', '/api/inbox/status'); }
  function fetchMessages(id) { return api('GET', `/api/inbox/threads/${id}/messages`); }
  function postActive(id) { return api('POST', `/api/inbox/threads/${id}/active`); }
  function postRefresh(id) { return api('POST', `/api/inbox/threads/${id}/refresh`); }
  function postLaunchBrowser(restart) { return api('POST', '/api/inbox/cdp-browser/launch', { restart: !!restart }); }
  function postRecheckAuth() { return api('POST', '/api/inbox/recheck-auth'); }

  // ------------- Render ----------------

  function escape(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function relativeTime(ms) {
    if (!ms) return '';
    const d = Date.now() - ms;
    const s = Math.floor(d / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    return `${Math.floor(h / 24)}d`;
  }

  // Status pill: applies the right dot color + label/meta given a state string.
  function setStatusPill(el, state, label, meta, title) {
    if (!el) return;
    const dot = el.querySelector('.inbox-status-dot');
    const labelEl = el.querySelector('.inbox-status-label');
    const metaEl = el.querySelector('.inbox-status-meta');
    if (dot) {
      dot.classList.remove('green', 'yellow', 'red');
      if (state) dot.classList.add(state);
    }
    if (labelEl && label) labelEl.textContent = label;
    if (metaEl) metaEl.textContent = meta || '';
    if (title) el.title = title;
  }

  function renderStatusRow(status) {
    if (!status) return;
    // Browser pill
    if (status.browser_connected) {
      setStatusPill(els.statusBrowser, 'green', 'Browser', 'connected', 'CDP browser reachable on port 18800');
    } else {
      setStatusPill(els.statusBrowser, 'red', 'Browser', 'offline', 'CDP browser not reachable on port 18800 — click Launch CDP Browser');
    }
    // Per-platform pills
    const renderPlatform = (platform, el) => {
      const p = (status.platforms || {})[platform];
      if (!status.browser_connected) {
        setStatusPill(el, null, capitalize(platform), 'unknown', 'Browser is offline — sign-in state unknown');
        return;
      }
      if (!p) {
        setStatusPill(el, null, capitalize(platform), 'unknown', '');
        return;
      }
      if (p.status === 'ok') {
        setStatusPill(el, 'green', capitalize(platform), 'signed in', `Last verified ${p.checked_at ? relativeTime(p.checked_at) + ' ago' : 'never'}`);
      } else if ((p.error_message || '').startsWith('signed_out')) {
        setStatusPill(el, 'yellow', capitalize(platform), 'signed out', 'Sign in to ' + capitalize(platform) + ' on the host browser');
      } else if ((p.error_message || '').startsWith('unreachable')) {
        setStatusPill(el, 'red', capitalize(platform), 'unreachable', p.error_message || '');
      } else {
        setStatusPill(el, null, capitalize(platform), p.status || 'unknown', p.error_message || '');
      }
    };
    renderPlatform('etsy', els.statusEtsy);
    renderPlatform('ebay', els.statusEbay);
  }

  function capitalize(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

  function renderAuthBanner(authByPlatform) {
    const failures = Object.entries(authByPlatform || {}).filter(([_, v]) => v.status === 'failed');
    if (failures.length === 0) {
      els.banner.classList.remove('visible');
      return;
    }
    const lines = failures.map(([platform, info]) => {
      const human = platform.charAt(0).toUpperCase() + platform.slice(1);
      const msg = info.error_message || '';
      let copy;
      if (msg.startsWith('unreachable')) {
        copy = `${human} integration broken — host browser not running on port 18800. Start it.`;
      } else if (msg.startsWith('signed_out')) {
        copy = `${human} integration broken — signed out. Sign in manually on the host browser to restore.`;
      } else {
        copy = `${human} integration broken${msg ? ` — ${escape(msg)}` : ''}.`;
      }
      return copy;
    });
    els.bannerText.innerHTML = lines.join(' · ');
    els.banner.classList.add('visible');
  }

  function renderList() {
    const filtered = state.platformFilter
      ? state.threads.filter(t => t.platform === state.platformFilter)
      : state.threads;

    if (filtered.length === 0) {
      els.list.innerHTML = '<div class="inbox-empty"><div class="inbox-empty-icon">📭</div>No conversations yet</div>';
      els.listFooter.style.display = 'none';
      return;
    }

    // Apply visibility limit. 0 = show all. Always include the currently-
    // selected thread even if it'd otherwise be sliced off (defensive — keeps
    // the message pane consistent with what the user just clicked).
    const visible = state.visibleLimit > 0
      ? filtered.slice(0, state.visibleLimit)
      : filtered;
    if (state.selectedThreadId && !visible.find(t => t.id === state.selectedThreadId)) {
      const sel = filtered.find(t => t.id === state.selectedThreadId);
      if (sel) visible.push(sel);
    }

    els.list.innerHTML = visible.map(t => {
      const selected = t.id === state.selectedThreadId ? ' selected' : '';
      const isUnread = t.unread_count > 0;
      const unreadCls = isUnread ? ' unread' : '';
      const time = relativeTime(t.last_message_at);
      const platformBadge = `<span class="inbox-thread-platform ${t.platform}">${t.platform}</span>`;
      const dirArrow = t.last_message_direction === 'outbound' ? '↗ ' : '';
      const dot = isUnread ? '<span class="inbox-unread-dot" aria-label="unread"></span>' : '';
      return `
        <div class="inbox-thread-row${selected}${unreadCls}" data-thread-id="${t.id}">
          <div class="inbox-thread-top">
            <span class="inbox-thread-name">${platformBadge}${escape(t.participant_name || t.participant_handle || 'Unknown')}${dot}</span>
            <span class="inbox-thread-time">${time}</span>
          </div>
          ${t.subject ? `<div class="inbox-thread-subject">${escape(t.subject)}</div>` : ''}
          <div class="inbox-thread-preview">${dirArrow}${escape(t.last_message_preview || '')}</div>
        </div>
      `;
    }).join('');

    Array.from(els.list.querySelectorAll('.inbox-thread-row')).forEach(row => {
      row.addEventListener('click', () => selectThread(parseInt(row.dataset.threadId, 10)));
    });

    renderListFooter(filtered.length, visible.length);
  }

  function renderListFooter(total, shown) {
    if (!els.listFooter) return;
    els.listFooter.style.display = 'flex';
    const showingAll = state.visibleLimit === 0 || shown >= total;
    els.listFooterMeta.textContent = showingAll
      ? `${total} ${total === 1 ? 'conversation' : 'conversations'}`
      : `Showing ${shown} of ${total}`;

    els.listFooterToggle.innerHTML = LIMIT_OPTIONS.map(n => {
      const label = n === 0 ? 'All' : String(n);
      const active = n === state.visibleLimit ? ' class="active"' : '';
      return `<button type="button" data-limit="${n}"${active}>${label}</button>`;
    }).join('');
    Array.from(els.listFooterToggle.querySelectorAll('button')).forEach(btn => {
      btn.addEventListener('click', () => {
        const n = parseInt(btn.dataset.limit, 10);
        state.visibleLimit = n;
        try { localStorage.setItem(LIMIT_STORAGE_KEY, String(n)); } catch {}
        renderList();
      });
    });
  }

  function renderMessages() {
    const sel = state.threads.find(t => t.id === state.selectedThreadId);
    if (!sel) {
      els.convHeader.style.display = 'none';
      els.messages.innerHTML = '<div class="inbox-empty"><div class="inbox-empty-icon">💬</div>Select a conversation</div>';
      return;
    }
    els.convHeader.style.display = 'block';
    els.convName.textContent = sel.participant_name || sel.participant_handle || 'Unknown';
    els.convSubject.textContent = sel.subject || '';

    if (state.selectedMessages.length === 0) {
      els.messages.innerHTML = '<div class="inbox-empty"><div class="inbox-empty-icon">⏳</div>Loading messages…</div>';
      return;
    }

    const wasNearBottom = isNearBottom(els.messages);
    els.messages.innerHTML = state.selectedMessages.map(m => {
      const cls = m.direction === 'outbound' ? 'outbound' : 'inbound';
      return `<div class="inbox-bubble ${cls}">${escape(m.body)}</div>`;
    }).join('');
    if (wasNearBottom) els.messages.scrollTop = els.messages.scrollHeight;
  }

  function isNearBottom(el) {
    return (el.scrollHeight - el.scrollTop - el.clientHeight) < 80;
  }

  // ------------- State transitions ----------------

  async function refreshList() {
    try {
      // Fire both in parallel — the status probe is cheap (HTTP HEAD-equivalent).
      const [data, status] = await Promise.all([
        fetchThreads(),
        fetchStatus().catch(() => null),
      ]);
      state.threads = data.threads || [];
      renderAuthBanner(data.auth);
      renderStatusRow(status);
      renderList();
      els.meta.textContent = `${state.threads.length} conversations · updated ${new Date().toLocaleTimeString()}`;
    } catch (e) {
      console.warn('inbox list fetch failed:', e.message);
    }
  }

  async function refreshMessages() {
    if (!state.selectedThreadId) return;
    try {
      const data = await fetchMessages(state.selectedThreadId);
      state.selectedMessages = data.messages || [];
      renderMessages();
    } catch (e) {
      console.warn('inbox messages fetch failed:', e.message);
    }
  }

  function selectThread(threadId) {
    if (state.selectedThreadId === threadId) return;
    state.selectedThreadId = threadId;
    state.selectedMessages = [];
    // Force "near bottom" so the next render scrolls to the latest message.
    els.messages.scrollTop = els.messages.scrollHeight;
    renderList();
    renderMessages();
    refreshMessages();

    // Heartbeat — drive the active tier so the poller picks this thread up
    // for 30s polling.
    postActive(threadId).catch(() => {});
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = setInterval(() => {
      postActive(threadId).catch(() => {});
    }, ACTIVE_HEARTBEAT_MS);
  }

  // ------------- Wire up ----------------

  els.tabs.forEach(btn => {
    btn.addEventListener('click', () => {
      els.tabs.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.platformFilter = btn.dataset.platform || '';
      renderList();
    });
  });

  els.refreshBtn.addEventListener('click', async () => {
    els.refreshBtn.disabled = true;
    els.refreshBtn.textContent = '🔄 Refreshing…';
    try {
      // Always recheck auth — kicks the poller out of quarantine if the
      // operator just signed in. Errors are non-fatal.
      await postRecheckAuth().catch(() => {});
      // If a thread is selected, force a synchronous re-poll on it.
      if (state.selectedThreadId) {
        await postRefresh(state.selectedThreadId).catch(() => {});
        await refreshMessages();
      }
      await refreshList();
    } finally {
      els.refreshBtn.disabled = false;
      els.refreshBtn.textContent = '🔄 Refresh';
    }
  });

  // Launch button (in the auth-failure banner) — always does kill+restart so
  // it works whether the browser is missing or stuck in a bad state.
  if (els.launchBtn) {
    els.launchBtn.addEventListener('click', async () => {
      els.launchBtn.disabled = true;
      els.launchBtn.textContent = '🚀 Launching…';
      try {
        const r = await postLaunchBrowser(true);
        if (r.ok) {
          els.launchBtn.textContent = '✓ Launched — sign in on host';
        } else {
          els.launchBtn.textContent = '✗ Failed';
          console.error('cdp launch failed:', r);
        }
      } catch (e) {
        els.launchBtn.textContent = '✗ Error';
        console.error(e);
      } finally {
        setTimeout(() => {
          if (!els.launchBtn) return;
          els.launchBtn.disabled = false;
          els.launchBtn.textContent = '🚀 Launch CDP Browser';
        }, 4000);
      }
    });
  }

  // Restart button in the action bar — same endpoint, always restart=true.
  // Useful when the browser is up but in a weird state (signed-out tab loop,
  // crashed renderer, etc.).
  if (els.restartBtn) {
    els.restartBtn.addEventListener('click', async () => {
      if (!confirm('Kill the host Chrome and launch a fresh one? (You may need to sign in again if your sessions expired.)')) return;
      els.restartBtn.disabled = true;
      els.restartBtn.textContent = '🔁 Restarting…';
      try {
        const r = await postLaunchBrowser(true);
        els.restartBtn.textContent = r.ok ? '✓ Restarted' : '✗ Failed';
      } catch {
        els.restartBtn.textContent = '✗ Error';
      } finally {
        setTimeout(() => {
          els.restartBtn.disabled = false;
          els.restartBtn.textContent = '🔁 Restart Browser';
        }, 3000);
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    refreshList();
    state.listTimer = setInterval(refreshList, POLL_LIST_MS);
    state.msgTimer = setInterval(refreshMessages, POLL_MESSAGES_MS);
  });
})();
