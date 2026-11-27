/* Permissions panel — root-only user CRUD.
   Talks to /api/users; the middleware 403s everyone else before we even
   get here. */
(function () {
  const $ = (id) => document.getElementById(id);

  const tbody = $('users-tbody');
  const modal = $('user-modal');
  const modalTitle = $('user-modal-title');
  const errorEl = $('user-modal-error');
  const usernameEl = $('f-username');
  const usernameWrap = $('f-username-wrap');
  const displayNameEl = $('f-display-name');
  const emailEl = $('f-email');
  const venmoEl = $('f-venmo');
  const venmoWrap = $('f-venmo-wrap');
  const passwordEl = $('f-password');
  const passwordWrap = $('f-password-wrap');
  const passwordNote = $('f-password-note');
  const displayHintEl = $('f-display-hint');
  const emailHintEl = $('f-email-hint');
  const emailNoteEl = $('f-email-note');
  const rolesWrap = $('f-roles');
  const activeWrap = $('f-active-wrap');
  const activeEl = $('f-active');

  let assignableRoles = ['cofounder', 'collab', 'builder'];
  let roleMatrix = null;      // { roles, pages: [{id,label}], matrix: { role: [bool,...] } }
  let editingUserId = null;   // null = create mode
  let editingIsRoot = false;

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function rolePill(r) {
    return '<span class="role-pill role-' + escapeHtml(r) + '">' + escapeHtml(r) + '</span>';
  }

  function fmtDate(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) +
      ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  async function load() {
    try {
      const r = await fetch('/api/users');
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to load users.');
      }
      const data = await r.json();
      assignableRoles = data.assignable_roles || assignableRoles;
      roleMatrix = data.role_matrix || null;
      renderTable(data.users || []);
    } catch (e) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted" style="padding:24px;text-align:center;color:#ff8a8a;">' + escapeHtml(e.message) + '</td></tr>';
    }
  }

  function renderTable(users) {
    if (!users.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted" style="padding:24px;text-align:center;">No users.</td></tr>';
      return;
    }
    tbody.innerHTML = users.map((u) => {
      const isRoot = (u.roles || []).includes('root');
      const rolesHtml = (u.roles || []).length
        ? u.roles.map(rolePill).join('')
        : '<span class="muted">—</span>';
      const statusHtml = u.is_active
        ? '<span class="role-pill role-builder">active</span>'
        : '<span class="inactive-pill">inactive</span>';
      const emailHtml = u.email
        ? '<a href="mailto:' + escapeHtml(u.email) + '" style="color:#95baff;text-decoration:none;">' + escapeHtml(u.email) + '</a>'
        : '<span class="muted">—</span>';
      // Root is never deletable or role-editable — we still allow a password
      // reset from the CLI but not from this UI to keep the panel safer.
      const actions = isRoot
        ? '<button class="row-btn" data-action="edit" data-id="' + u.id + '">Edit</button>'
        : '<button class="row-btn" data-action="edit" data-id="' + u.id + '">Edit</button>' +
          '<button class="row-btn row-btn-danger" data-action="delete" data-id="' + u.id + '">Delete</button>';
      return (
        '<tr>' +
        '<td><strong>' + escapeHtml(u.username) + '</strong></td>' +
        '<td>' + escapeHtml(u.display_name || '—') + '</td>' +
        '<td>' + emailHtml + '</td>' +
        '<td>' + rolesHtml + '</td>' +
        '<td class="muted">' + fmtDate(u.last_login_at) + '</td>' +
        '<td>' + statusHtml + '</td>' +
        '<td style="white-space:nowrap;">' + actions + '</td>' +
        '</tr>'
      );
    }).join('');
  }

  function renderRoleChecks(selected, disabled) {
    const set = new Set(selected || []);
    rolesWrap.innerHTML = assignableRoles.map((r) => {
      const on = set.has(r) ? ' is-checked' : '';
      const dis = disabled ? ' disabled' : '';
      return '<button type="button" class="role-toggle' + on + '" data-role="' + escapeHtml(r) + '"' + dis + '>' +
        escapeHtml(r) + '</button>';
    }).join('');
    rolesWrap.querySelectorAll('.role-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        btn.classList.toggle('is-checked');
      });
    });
  }

  // Pages we deliberately omit from the matrix UI — they exist in the
  // permission system, but aren't useful to show as columns here (Permissions
  // is implicit to root; "Printer detail" is a sub-view of Printers).
  const HIDDEN_MATRIX_PAGES = new Set(['permissions', 'printer']);
  // Roles we omit from the matrix UI. Root is the implicit "can do anything"
  // account — listing it as a row is noise.
  const HIDDEN_MATRIX_ROLES = new Set(['root']);

  function renderAccessMatrix() {
    const table = document.getElementById('access-matrix');
    if (!table || !roleMatrix) { if (table) table.innerHTML = ''; return; }
    const { roles, pages, matrix } = roleMatrix;
    // Keep original indices so we can pick the right boolean out of each row.
    const visibleIdx = [];
    const visiblePages = [];
    pages.forEach((p, i) => {
      if (!HIDDEN_MATRIX_PAGES.has(p.id)) { visibleIdx.push(i); visiblePages.push(p); }
    });
    const visibleRoles = roles.filter(r => !HIDDEN_MATRIX_ROLES.has(r));
    const head = '<thead><tr><th></th>' +
      visiblePages.map(p => '<th title="' + escapeHtml(p.id) + '">' + escapeHtml(p.label) + '</th>').join('') +
      '</tr></thead>';
    const body = '<tbody>' +
      visibleRoles.map((role) => {
        const row = matrix[role] || [];
        return '<tr><th>' + escapeHtml(role) + '</th>' +
          visibleIdx.map(i => row[i]
            ? '<td class="tick">✓</td>'
            : '<td class="no">·</td>').join('') +
          '</tr>';
      }).join('') +
      '</tbody>';
    table.innerHTML = head + body;
  }

  function openCreateModal() {
    editingUserId = null;
    editingIsRoot = false;
    modalTitle.textContent = 'New user';
    usernameEl.value = '';
    usernameEl.disabled = false;
    displayNameEl.value = '';
    emailEl.value = '';
    if (venmoEl) venmoEl.value = '';
    passwordEl.value = '';
    // On create, the admin only supplies display name + email. Username and
    // password are picked by the user during their first sign-in setup.
    // Venmo handle is also hidden on create — added later via Edit if needed.
    usernameWrap.style.display = 'none';
    passwordWrap.style.display = 'none';
    if (venmoWrap) venmoWrap.style.display = 'none';
    displayHintEl.textContent = '(required)';
    emailHintEl.textContent = '(required)';
    emailNoteEl.style.display = '';
    activeWrap.style.display = 'none';
    renderRoleChecks([], false);
    renderAccessMatrix();
    errorEl.textContent = '';
    modal.style.display = 'flex';
    setTimeout(() => displayNameEl.focus(), 0);
  }

  function openEditModal(user) {
    editingUserId = user.id;
    editingIsRoot = (user.roles || []).includes('root');
    modalTitle.textContent = 'Edit ' + user.username + (editingIsRoot ? ' (root)' : '');
    usernameEl.value = user.username;
    usernameEl.disabled = true;
    displayNameEl.value = user.display_name || '';
    emailEl.value = user.email || '';
    if (venmoEl) venmoEl.value = user.venmo_username || '';
    passwordEl.value = '';
    usernameWrap.style.display = '';
    passwordWrap.style.display = '';
    // Venmo handle is irrelevant for root (root pays, doesn't get paid) — hide.
    if (venmoWrap) venmoWrap.style.display = editingIsRoot ? 'none' : '';
    passwordNote.textContent = 'Leave blank to keep current password. Changing it signs the user out of every device.';
    displayHintEl.textContent = '(optional)';
    emailHintEl.textContent = '(optional)';
    emailNoteEl.style.display = 'none';
    activeWrap.style.display = editingIsRoot ? 'none' : '';
    activeEl.checked = !!user.is_active;
    // When editing root, we show role buttons disabled (non-interactive) since
    // the server refuses role changes on root anyway.
    renderRoleChecks(user.roles || [], editingIsRoot);
    renderAccessMatrix();
    errorEl.textContent = '';
    modal.style.display = 'flex';
    setTimeout(() => displayNameEl.focus(), 0);
  }

  function closeModal() {
    modal.style.display = 'none';
    editingUserId = null;
    editingIsRoot = false;
  }

  function selectedRoles() {
    return [...rolesWrap.querySelectorAll('.role-toggle.is-checked')].map((b) => b.dataset.role);
  }

  async function save() {
    errorEl.textContent = '';
    const displayName = displayNameEl.value.trim();
    const email = emailEl.value.trim();
    const password = passwordEl.value;
    const roles = selectedRoles();

    try {
      if (editingUserId == null) {
        // Create — admin only supplies display_name + email. The server uses
        // the email as a placeholder username and generates a temp password;
        // the user picks a real username + password during first sign-in.
        if (!displayName) throw new Error('Display name is required.');
        if (!email) throw new Error('Email is required.');
        const r = await fetch('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ display_name: displayName, email, roles }),
        });
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw new Error(body.error || ('HTTP ' + r.status));
        }
        const respBody = await r.json().catch(() => ({}));
        const onboarding = respBody.onboarding || {};
        const warnings = onboarding.warnings || [];
        if (warnings.length) {
          // User row is already created; surface the side-effect failures so
          // the admin can act (resend email, retry tailscale invite, etc.).
          alert(
            'User created, but some onboarding steps did not complete:\n\n' +
            warnings.map(w => '• ' + w).join('\n')
          );
        }
      } else {
        // Update
        const patch = { display_name: displayName, email };
        if (!editingIsRoot) {
          patch.roles = roles;
          patch.is_active = activeEl.checked;
          patch.venmo_username = venmoEl ? venmoEl.value.trim() : '';
        }
        if (password.length > 0) {
          if (password.length < 8) throw new Error('New password must be at least 8 characters.');
          patch.password = password;
        }
        const r = await fetch('/api/users/' + editingUserId, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw new Error(body.error || ('HTTP ' + r.status));
        }
      }
      closeModal();
      await load();
    } catch (e) {
      errorEl.textContent = e.message;
    }
  }

  async function deleteUser(userId) {
    if (!(await window.authGate.requireConfirm('Delete this user'))) return;
    try {
      const r = await fetch('/api/users/' + userId, { method: 'DELETE' });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || ('HTTP ' + r.status));
      }
      await load();
    } catch (e) {
      alert('Delete failed: ' + e.message);
    }
  }

  // --- wiring ---

  $('btn-new-user').addEventListener('click', openCreateModal);
  $('user-modal-cancel').addEventListener('click', closeModal);
  $('user-modal-save').addEventListener('click', save);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.style.display !== 'none') closeModal();
  });

  tbody.addEventListener('click', async (e) => {
    const btn = e.target.closest('.row-btn');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const action = btn.dataset.action;
    if (action === 'delete') {
      deleteUser(id);
    } else if (action === 'edit') {
      // Re-fetch to get fresh state before editing.
      const r = await fetch('/api/users');
      const data = await r.json();
      const user = (data.users || []).find((u) => u.id === id);
      if (user) openEditModal(user);
    }
  });

  load();
})();
