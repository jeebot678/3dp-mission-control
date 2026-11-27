/* App shell: renders the left sidebar + slim topbar.
   Fetches /api/auth/me so we can (1) filter nav items to pages the signed-in
   user's roles grant, (2) show the user badge + logout in the topbar, and
   (3) inject the Permissions / Royalties items when role-appropriate.

   Runs synchronously during body parse so #printer-ribbon is in the DOM
   before printers.js / app.js fire DOMContentLoaded handlers. Auth-dependent
   filtering happens async after fetch() resolves — until then, nav is empty
   on pages loaded before the first auth response (rare; fetch is fast). */
(function () {
  const NAV_ITEMS = [
    {
      id: 'dashboard',
      href: '/',
      label: 'Dashboard',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>',
    },
    {
      id: 'analytics',
      href: '/analytics.html',
      label: 'Analytics',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="21" x2="21" y2="21"/><rect x="5" y="12" width="3" height="7"/><rect x="10.5" y="7" width="3" height="12"/><rect x="16" y="3" width="3" height="16"/></svg>',
    },
    {
      id: 'inbox',
      href: '/inbox.html',
      label: 'Inbox',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13l2.5-7a2 2 0 0 1 1.9-1.4h9.2A2 2 0 0 1 18.5 6L21 13"/><path d="M3 13v5a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/><path d="M3 13h5l1.5 2h5l1.5-2H21"/></svg>',
    },
    {
      id: 'tickets',
      href: '/tickets.html',
      label: 'Tickets',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4z"/><line x1="12" y1="6" x2="12" y2="9"/><line x1="12" y1="12" x2="12" y2="14"/><line x1="12" y1="17" x2="12" y2="18"/></svg>',
    },
    {
      id: 'orders',
      href: '/orders.html',
      label: 'Orders',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><polyline points="14 3 14 8 19 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/><line x1="8" y1="9" x2="11" y2="9"/></svg>',
    },
    {
      id: 'inventory',
      href: '/inventory.html',
      label: 'Inventory',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8L12 3 3 8v8l9 5 9-5V8z"/><polyline points="3 8 12 13 21 8"/><line x1="12" y1="13" x2="12" y2="21"/><line x1="7.5" y1="5.5" x2="16.5" y2="10.5"/></svg>',
    },
    {
      id: 'catalog',
      href: '/catalog.html',
      label: 'Database',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h6a3 3 0 0 1 3 3v14a2 2 0 0 0-2-2H4z"/><path d="M20 4h-6a3 3 0 0 0-3 3v14a2 2 0 0 1 2-2h7z"/></svg>',
    },
    {
      id: 'royalties',
      href: '/royalties.html',
      label: 'Royalties',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.4 5.6 6.1.5-4.6 4 1.4 6-5.3-3.2L6.7 19l1.4-6L3.5 9.1l6.1-.5z"/></svg>',
    },
    {
      id: 'jobs',
      href: '/jobs.html',
      label: 'Jobs',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="3" y1="12" x2="21" y2="12"/></svg>',
    },
    {
      id: 'payouts',
      href: '/payouts.html',
      label: 'Payouts',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M14 9a2 2 0 0 0-2-1.5c-1.5 0-2.5 1-2.5 2s1 1.5 2.5 1.8 2.5.8 2.5 1.8-1 2-2.5 2A2 2 0 0 1 10 14.5"/><line x1="12" y1="6.5" x2="12" y2="7.5"/><line x1="12" y1="16.5" x2="12" y2="17.5"/></svg>',
    },
    {
      id: 'accounting',
      href: '/accounting.html',
      label: 'Accounting',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="9" x2="9" y2="20"/><line x1="13" y1="13" x2="17" y2="13"/><line x1="13" y1="16" x2="17" y2="16"/></svg>',
    },
    {
      id: 'backups',
      href: '/backups.html',
      label: 'Backups',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>',
    },
    {
      id: 'affiliates',
      href: '/affiliates.html',
      label: 'Affiliates',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="9" r="3.4"/><path d="M2.5 19c0-3.2 2.9-5.6 6.5-5.6s6.5 2.4 6.5 5.6"/><circle cx="17.5" cy="7.5" r="2.6"/><path d="M17.5 12.5c2.6 0 4.5 1.7 4.5 4"/></svg>',
    },
    {
      id: 'permissions',
      href: '/permissions.html',
      label: 'Permissions',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M17 10v2m0 3v.01"/><circle cx="17" cy="11.5" r="4"/></svg>',
    },
    {
      id: 'apikeys',
      href: '/api-keys.html',
      label: 'API Keys',
      icon:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="12" r="3.8"/><circle cx="7.5" cy="12" r="1.1"/><line x1="11.3" y1="12" x2="21" y2="12"/><line x1="17" y1="12" x2="17" y2="15"/><line x1="20" y1="12" x2="20" y2="15.8"/></svg>',
    },
  ];

  function detectActivePage() {
    const p = window.location.pathname;
    if (p === '/' || p === '/index.html') return 'dashboard';
    if (p.startsWith('/orders')) return 'orders';
    if (p.startsWith('/inbox')) return 'inbox';
    if (p.startsWith('/tickets')) return 'tickets';
    if (p.startsWith('/inventory')) return 'inventory';
    if (p.startsWith('/catalog')) return 'catalog';
    if (p.startsWith('/analytics')) return 'analytics';
    if (p.startsWith('/payouts')) return 'payouts';
    if (p.startsWith('/accounting')) return 'accounting';
    if (p.startsWith('/permissions')) return 'permissions';
    if (p.startsWith('/royalties')) return 'royalties';
    if (p.startsWith('/printer')) return 'printer';
    if (p.startsWith('/jobs')) return 'jobs';
    if (p.startsWith('/backups')) return 'backups';
    if (p.startsWith('/affiliates')) return 'affiliates';
    if (p.startsWith('/api-keys')) return 'apikeys';
    return '';
  }

  const STORAGE_KEY = 'shell.sidebar.collapsed';
  const startCollapsed = localStorage.getItem(STORAGE_KEY) === '1';
  if (startCollapsed) document.documentElement.classList.add('shell-collapsed');

  const activePage = detectActivePage();

  function renderNav(items) {
    return items.map((item) => {
      const active = item.id === activePage ? ' is-active' : '';
      return (
        '<a href="' + item.href + '" class="sidebar-nav-item' + active + '" data-page="' + item.id + '" title="' + item.label + '">' +
        '<span class="sidebar-nav-icon">' + item.icon + '</span>' +
        '<span class="sidebar-nav-label">' + item.label + '</span>' +
        '</a>'
      );
    }).join('');
  }

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const toggleIcon =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>';

  // Initial render — empty nav, topbar with placeholder user slot. Nav fills
  // in once /api/auth/me resolves. This avoids a flash of every page the user
  // *can't* access.
  const initialHtml =
    '<aside class="app-sidebar" id="app-sidebar">' +
      '<a href="/" class="sidebar-brand" aria-label="Mission Control home">' +
        '<img src="/Props_Menu_Icon_Light.png" alt="Mission Control" class="sidebar-brand-logo">' +
        '<span class="sidebar-brand-wordmark">MISSION<br>CONTROL</span>' +
      '</a>' +
      '<nav class="sidebar-nav" id="sidebar-nav"></nav>' +
      '<button class="sidebar-toggle" id="sidebar-toggle" aria-label="Collapse sidebar" type="button">' +
        '<span class="sidebar-toggle-icon">' + toggleIcon + '</span>' +
        '<span class="sidebar-toggle-label">Collapse</span>' +
      '</button>' +
    '</aside>' +
    '<header class="app-topbar">' +
      '<div class="app-topbar-brand"></div>' +
      '<div class="printer-ribbon" id="printer-ribbon"></div>' +
      '<div class="app-topbar-spacer"></div>' +
      '<div class="app-topbar-user" id="app-topbar-user"></div>' +
    '</header>';

  const mount = document.getElementById('app-shell');
  if (mount) {
    mount.innerHTML = initialHtml;
  } else {
    const wrap = document.createElement('div');
    wrap.id = 'app-shell';
    wrap.innerHTML = initialHtml;
    document.body.insertBefore(wrap, document.body.firstChild);
  }

  // Toast notifications — every page that loads shell.js gets the same
  // poll-based feed in the top-right. notifications.js gates itself on auth
  // and roles, so signed-out / collab users render nothing.
  if (!document.querySelector('script[data-notifications]')) {
    const notifScript = document.createElement('script');
    notifScript.src = '/notifications.js';
    notifScript.defer = true;
    notifScript.setAttribute('data-notifications', '1');
    document.head.appendChild(notifScript);
  }

  document.addEventListener('DOMContentLoaded', function () {
    const toggle = document.getElementById('sidebar-toggle');
    if (toggle) {
      toggle.addEventListener('click', function () {
        const isCollapsed = document.documentElement.classList.toggle('shell-collapsed');
        localStorage.setItem(STORAGE_KEY, isCollapsed ? '1' : '0');
      });
    }
  });

  // Fetch auth state, then filter nav + render user badge.
  fetch('/api/auth/me').then(async (r) => {
    if (!r.ok) {
      // Middleware should have redirected already; fall back here just in case.
      window.location.href = '/login.html';
      return;
    }
    const data = await r.json();
    const allowedPages = new Set(data.pages || []);
    const visible = NAV_ITEMS.filter(item => allowedPages.has(item.id));
    const navEl = document.getElementById('sidebar-nav');
    if (navEl) navEl.innerHTML = renderNav(visible);

    const userEl = document.getElementById('app-topbar-user');
    if (userEl) {
      const name = data.user.display_name || data.user.username;
      const rolesStr = (data.user.roles || []).join(' · ') || 'no roles';
      userEl.innerHTML =
        '<div class="topbar-user-info" title="' + escapeHtml(rolesStr) + '">' +
          '<div class="topbar-user-name">' + escapeHtml(name) + '</div>' +
          '<div class="topbar-user-role">' + escapeHtml(rolesStr) + '</div>' +
        '</div>' +
        '<button type="button" class="topbar-iconbtn" id="topbar-settings" title="Account settings">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>' +
        '</button>' +
        '<button type="button" class="topbar-iconbtn" id="topbar-logout" title="Sign out">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 17l-5-5 5-5"/><path d="M5 12h13"/><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/></svg>' +
        '</button>';
      const logoutBtn = document.getElementById('topbar-logout');
      if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
          try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
          window.location.href = '/login.html';
        });
      }
      const settingsBtn = document.getElementById('topbar-settings');
      if (settingsBtn) {
        settingsBtn.addEventListener('click', () => openSettingsModal(data.user));
      }
    }
  }).catch(() => {
    // Network error — leave nav empty. Page will work if user is already authed.
  });

  // ---- Account settings modal ----------------------------------------------
  // Lives in shell.js so every page has access to the gear button → settings.
  // Injected lazily the first time the user clicks the gear, so pages that
  // never open it pay zero DOM cost.

  let settingsOverlay = null;
  let settingsEls = null;

  function ensureSettingsModal() {
    if (settingsOverlay) return;
    settingsOverlay = document.createElement('div');
    settingsOverlay.id = 'settings-overlay';
    settingsOverlay.style.cssText =
      'position:fixed;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(2px);' +
      'z-index:600;display:none;align-items:center;justify-content:center;';
    settingsOverlay.innerHTML =
      '<div style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.12);border-radius:10px;' +
        'padding:24px;width:420px;max-width:calc(100vw - 48px);box-shadow:0 20px 60px rgba(0,0,0,0.5);font-family:inherit;">' +
        '<div style="font-size:13px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;' +
          'color:rgba(255,255,255,0.55);margin-bottom:4px;">Account settings</div>' +
        '<div id="settings-username" style="font-size:16px;font-weight:700;color:#fff;margin-bottom:18px;"></div>' +
        '<div style="margin-bottom:14px;">' +
          '<label style="display:block;font-size:12px;color:rgba(255,255,255,0.55);margin-bottom:4px;">Display name</label>' +
          '<input id="settings-display-name" type="text" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:8px 10px;color:#fff;font-size:14px;font-family:inherit;outline:none;">' +
        '</div>' +
        '<div style="margin-bottom:14px;">' +
          '<label style="display:block;font-size:12px;color:rgba(255,255,255,0.55);margin-bottom:4px;">Email</label>' +
          '<input id="settings-email" type="email" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="you@example.com" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:8px 10px;color:#fff;font-size:14px;font-family:inherit;outline:none;">' +
        '</div>' +
        '<div style="border-top:1px solid rgba(255,255,255,0.08);margin-top:18px;padding-top:16px;">' +
          '<div style="font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:rgba(255,255,255,0.55);margin-bottom:8px;">Change password</div>' +
          '<div style="margin-bottom:10px;">' +
            '<label style="display:block;font-size:12px;color:rgba(255,255,255,0.55);margin-bottom:4px;">Current password</label>' +
            '<input id="settings-current-pw" type="password" autocomplete="current-password" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:8px 10px;color:#fff;font-size:14px;font-family:inherit;outline:none;">' +
          '</div>' +
          '<div style="margin-bottom:10px;">' +
            '<label style="display:block;font-size:12px;color:rgba(255,255,255,0.55);margin-bottom:4px;">New password</label>' +
            '<input id="settings-new-pw" type="password" autocomplete="new-password" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:8px 10px;color:#fff;font-size:14px;font-family:inherit;outline:none;">' +
          '</div>' +
          '<div style="margin-bottom:4px;">' +
            '<label style="display:block;font-size:12px;color:rgba(255,255,255,0.55);margin-bottom:4px;">Confirm new password</label>' +
            '<input id="settings-confirm-pw" type="password" autocomplete="new-password" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:8px 10px;color:#fff;font-size:14px;font-family:inherit;outline:none;">' +
          '</div>' +
          '<div style="font-size:11px;color:rgba(255,255,255,0.4);margin-top:6px;line-height:1.4;">Leave all three blank to keep your current password. Changing it will sign you out on every other device.</div>' +
        '</div>' +
        '<div id="settings-error" style="color:#ff8a8a;font-size:12px;min-height:16px;margin-top:10px;"></div>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">' +
          '<button id="settings-cancel" type="button" style="background:rgba(255,255,255,0.06);color:#fff;border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:8px 16px;cursor:pointer;font-size:13px;font-family:inherit;">Cancel</button>' +
          '<button id="settings-save" type="button" style="background:#7aa8ff;color:#0a1e3f;border:none;border-radius:6px;padding:8px 16px;cursor:pointer;font-size:13px;font-weight:700;font-family:inherit;">Save</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(settingsOverlay);

    settingsEls = {
      username: document.getElementById('settings-username'),
      displayName: document.getElementById('settings-display-name'),
      email: document.getElementById('settings-email'),
      currentPw: document.getElementById('settings-current-pw'),
      newPw: document.getElementById('settings-new-pw'),
      confirmPw: document.getElementById('settings-confirm-pw'),
      error: document.getElementById('settings-error'),
      save: document.getElementById('settings-save'),
      cancel: document.getElementById('settings-cancel'),
    };

    settingsEls.cancel.addEventListener('click', closeSettingsModal);
    settingsOverlay.addEventListener('click', (e) => { if (e.target === settingsOverlay) closeSettingsModal(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && settingsOverlay.style.display !== 'none') closeSettingsModal();
    });
    settingsEls.save.addEventListener('click', saveSettings);
    // Enter in any field submits.
    [settingsEls.displayName, settingsEls.email, settingsEls.currentPw, settingsEls.newPw, settingsEls.confirmPw].forEach((el) => {
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveSettings(); } });
    });
  }

  function openSettingsModal(user) {
    ensureSettingsModal();
    settingsEls.username.textContent = user.username;
    settingsEls.displayName.value = user.display_name || '';
    settingsEls.email.value = user.email || '';
    settingsEls.currentPw.value = '';
    settingsEls.newPw.value = '';
    settingsEls.confirmPw.value = '';
    settingsEls.error.textContent = '';
    settingsOverlay.style.display = 'flex';
    setTimeout(() => settingsEls.displayName.focus(), 0);
  }

  function closeSettingsModal() {
    if (settingsOverlay) settingsOverlay.style.display = 'none';
  }

  async function saveSettings() {
    settingsEls.error.textContent = '';
    const displayName = settingsEls.displayName.value.trim();
    const email = settingsEls.email.value.trim();
    const currentPw = settingsEls.currentPw.value;
    const newPw = settingsEls.newPw.value;
    const confirmPw = settingsEls.confirmPw.value;

    const wantsPasswordChange = (currentPw || newPw || confirmPw);
    const body = { display_name: displayName, email };
    if (wantsPasswordChange) {
      if (!currentPw) { settingsEls.error.textContent = 'Enter your current password.'; return; }
      if (newPw.length < 8) { settingsEls.error.textContent = 'New password must be at least 8 characters.'; return; }
      if (newPw !== confirmPw) { settingsEls.error.textContent = 'New passwords do not match.'; return; }
      body.current_password = currentPw;
      body.new_password = newPw;
    }

    settingsEls.save.disabled = true;
    settingsEls.save.textContent = 'Saving…';
    try {
      const r = await fetch('/api/auth/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.error || ('HTTP ' + r.status));
      }
      closeSettingsModal();
      // Refresh the topbar name without a full reload.
      const fresh = await fetch('/api/auth/me').then(x => x.ok ? x.json() : null).catch(() => null);
      if (fresh && fresh.user) {
        const nameEl = document.querySelector('.topbar-user-name');
        if (nameEl) nameEl.textContent = fresh.user.display_name || fresh.user.username;
      }
    } catch (e) {
      settingsEls.error.textContent = e.message;
    } finally {
      settingsEls.save.disabled = false;
      settingsEls.save.textContent = 'Save';
    }
  }
})();
