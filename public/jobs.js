/* Jobs page — design-brief listings.
 *
 * Three views collapsed into one page:
 *   - root        : full CRUD; sees every job with claim attribution.
 *   - cofounder   : read-only; sees every job with claim attribution.
 *   - collab      : sees open jobs + their own claim; can claim one open job.
 *
 * The server filters rows for collabs (open + theirs) so the client doesn't
 * have to gate visibility — only role-aware affordances (New Job button,
 * edit/delete icons, Take-on-this-job CTA).
 *
 * Job fields: title, description, sources[] (URLs), thumbnail (image),
 * dimensions (L×W×H mm), price range (min..max $), popularity stars (1-5),
 * and arbitrary file attachments (3D, PDF, …). The form's source list is
 * dynamic — typing into the last empty row appends a new empty row.
 *
 * Thumbnail upload uses a base64 data URL inside the JSON body (small, ≤8 MB).
 * Attachments use raw-body uploads to a separate endpoint to avoid the 33%
 * base64 overhead on bigger files.
 */
(function () {
  let caps = { isAdmin: false, isRoot: false };
  let currentUserId = null;
  let jobs = [];
  let activeJobId = null;
  let editingJobId = null;
  // Pending thumbnail action for the open edit modal:
  //   undefined  → leave existing thumbnail untouched on save
  //   string     → data URL of a freshly picked image to upload
  //   '__remove__' → user clicked "Remove" on an existing thumbnail
  let pendingThumbnail = undefined;
  // Files chosen via the attachment picker that haven't been uploaded yet.
  // For NEW jobs: uploaded after POST. For EDIT: uploaded immediately on
  // pick OR deferred until save (we go with deferred — simpler revert path
  // if the user closes the modal).
  let pendingAttachments = []; // [{ file, tempId }]
  // For EDIT: server-side attachment ids the user clicked × on. Deletes are
  // committed when the form is saved, so closing the modal aborts the change.
  let attachmentsToDelete = new Set();
  // Star rating staged in the open form. null = unset.
  let pendingStars = null;
  // Difficulty rating staged in the open form. null = unset.
  let pendingDifficulty = null;

  // ---------- helpers ----------

  function $(id) { return document.getElementById(id); }
  function escapeHtml(s) {
    if (s == null) return '';
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function renderDescription(text) {
    const escaped = escapeHtml(text || '');
    return escaped.replace(
      /(https?:\/\/[^\s<>"]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
  }
  // Cache-bust thumbnails by job updated_at so a new upload immediately
  // replaces the rendered <img> instead of showing the cached old one.
  function thumbUrl(job) {
    if (!job?.thumbnail_filename) return null;
    return `/jobs-thumbnails/${job.thumbnail_filename}?v=${job.updated_at || 0}`;
  }
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(fr.error || new Error('Failed to read file'));
      fr.onload = () => resolve(fr.result);
      fr.readAsDataURL(file);
    });
  }
  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }
  function fmtMoney(cents) {
    if (cents == null) return null;
    const dollars = cents / 100;
    return dollars % 1 === 0 ? `$${dollars}` : `$${dollars.toFixed(2)}`;
  }
  function priceRangeLabel(job) {
    const lo = fmtMoney(job.price_min_cents);
    const hi = fmtMoney(job.price_max_cents);
    if (lo && hi) return lo === hi ? lo : `${lo} – ${hi}`;
    return lo || hi || null;
  }
  function dimsLabel(job) {
    const dims = [job.length_in, job.width_in, job.height_in].filter(d => d != null);
    if (dims.length === 0) return null;
    // Show what we have; missing dims read as "?" so the user knows the
    // omission is on the row, not the renderer.
    const fmt = (v) => v == null ? '?' : `${Number(v) % 1 === 0 ? v : Number(v).toFixed(2)}`;
    return `${fmt(job.length_in)} × ${fmt(job.width_in)} × ${fmt(job.height_in)} in`;
  }
  function starRowHtml(stars, { interactive = false } = {}) {
    const count = Number(stars) || 0;
    const out = [];
    for (let i = 1; i <= 5; i++) {
      const filled = i <= count;
      const cls = `job-star ${filled ? 'filled' : ''} ${interactive ? 'interactive' : ''}`;
      out.push(`<span class="${cls}" ${interactive ? `data-star="${i}" role="radio" aria-checked="${filled}" tabindex="0"` : ''}>★</span>`);
    }
    return `<div class="job-star-row" ${interactive ? 'data-interactive="1"' : ''}>${out.join('')}</div>`;
  }
  function difficultyRatioHtml(stars) {
    const count = Number(stars) || 0;
    return `<div class="job-difficulty-ratio"><span class="num">${count}</span><span class="denom">/ 5</span></div>`;
  }

  // ---------- data ----------

  async function fetchCaps() {
    try {
      const r = await fetch('/api/auth/me');
      if (!r.ok) return;
      const d = await r.json();
      caps = d.capabilities || caps;
      currentUserId = d.user?.id || null;
    } catch { /* keep defaults */ }
  }

  async function loadJobs() {
    const r = await fetch('/api/jobs');
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    const d = await r.json();
    jobs = d.jobs || [];
    if (d.currentUserId) currentUserId = d.currentUserId;
  }

  async function createJob(payload) {
    const r = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    return (await r.json()).job;
  }
  async function patchJob(id, payload) {
    const r = await fetch('/api/jobs/' + id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    return (await r.json()).job;
  }
  async function deleteJob(id) {
    const r = await fetch('/api/jobs/' + id, { method: 'DELETE' });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    return true;
  }
  async function uploadAttachment(jobId, file) {
    const r = await fetch(`/api/jobs/${jobId}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Original-Filename': encodeURIComponent(file.name),
      },
      body: file,
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    return (await r.json()).attachment;
  }
  async function deleteAttachmentApi(jobId, attId) {
    const r = await fetch(`/api/jobs/${jobId}/attachments/${attId}`, { method: 'DELETE' });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
  }

  async function fetchContractTemplate() {
    const r = await fetch('/api/contract-template');
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    return (await r.json()).template;
  }

  // Sign + claim atomically. Replaces the direct /api/jobs/:id/claim call —
  // the server creates a contract row and claims the job in one transaction.
  async function signAndClaim({ jobId, signedName, acknowledged }) {
    const r = await fetch('/api/contracts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, signedName, acknowledged }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(d.error || `HTTP ${r.status}`);
      e.code = d.code || null;
      throw e;
    }
    return d;
  }

  // ---------- card list ----------

  function renderList() {
    const list = $('jobs-list');
    const empty = $('jobs-empty');
    if (!list) return;

    if (!jobs.length) {
      list.innerHTML = '';
      list.style.display = 'none';
      empty.style.display = 'block';
      const txt = $('jobs-empty-text');
      if (txt) {
        txt.textContent = caps.isRoot
          ? 'Click "+ New Job" to post a design brief for your team.'
          : 'Check back soon — new design briefs are posted here.';
      }
      return;
    }
    empty.style.display = 'none';
    list.style.display = 'grid';
    list.innerHTML = jobs.map(renderCard).join('');
  }

  function renderCard(job) {
    const claimedByMe = job.claimed_by_user_id === currentUserId && job.status === 'claimed';
    const claimedBadge = job.status === 'claimed'
      ? (claimedByMe
          ? `<span class="job-tag claimed-mine">Claimed by you</span>`
          : `<span class="job-tag claimed">Claimed${job.claimed_by_name ? ' · ' + escapeHtml(job.claimed_by_name) : ''}</span>`)
      : '';
    const thumb = thumbUrl(job);
    const sourceCount = (job.sources || []).length;
    const attCount = (job.attachments || []).length;
    const price = priceRangeLabel(job);
    const ratingsRow = `
      <div class="job-card-ratings">
        <div class="job-card-rating">
          <div class="job-card-rating-label">Popularity</div>
          ${starRowHtml(job.popularity_stars || 0)}
        </div>
        <div class="job-card-rating job-card-rating-right">
          <div class="job-card-rating-label">Difficulty</div>
          ${difficultyRatioHtml(job.difficulty_stars || 0)}
        </div>
      </div>
    `;
    const metaBits = [];
    if (sourceCount > 0) metaBits.push(`🔗 ${sourceCount} source${sourceCount === 1 ? '' : 's'}`);
    if (attCount > 0) metaBits.push(`📎 ${attCount} file${attCount === 1 ? '' : 's'}`);
    if (price) metaBits.push(price);
    return `
      <div class="job-card ${job.status === 'claimed' ? 'is-claimed' : ''} ${claimedByMe ? 'is-mine' : ''}"
           data-job-id="${job.id}">
        <div class="job-card-thumb">
          ${thumb
            ? `<img src="${escapeHtml(thumb)}" alt="" />`
            : `<div class="job-card-thumb-placeholder">📋</div>`}
        </div>
        <div class="job-card-body">
          <div class="job-card-header">
            <h3 class="job-card-title">${escapeHtml(job.title)}</h3>
            <div class="job-card-tags">
              ${claimedBadge}
            </div>
          </div>
          ${ratingsRow}
          ${job.description
            ? `<div class="job-card-desc">${escapeHtml(job.description.slice(0, 160))}${job.description.length > 160 ? '…' : ''}</div>`
            : ''}
          ${metaBits.length
            ? `<div class="job-card-sources">${metaBits.join(' · ')}</div>`
            : ''}
        </div>
      </div>
    `;
  }

  // ---------- detail modal ----------

  function openDetail(jobId) {
    const job = jobs.find(j => j.id === jobId);
    if (!job) return;
    activeJobId = jobId;
    const claimedByMe = job.claimed_by_user_id === currentUserId && job.status === 'claimed';
    const thumb = thumbUrl(job);
    const sources = (job.sources || []);

    const dims = dimsLabel(job);
    const price = priceRangeLabel(job);
    const attachments = job.attachments || [];

    // Mini-stat row (dimensions, price, stars) sits between the title and the
    // description. Each row only renders when at least one of its cells has a
    // value, so a sparsely-filled job doesn't get an empty box.
    const hasStats = dims || price || job.popularity_stars || job.difficulty_stars;
    const statsHtml = hasStats ? `
      <div class="job-detail-stats">
        ${dims ? `<div><span class="muted">Size</span><strong>${escapeHtml(dims)}</strong></div>` : ''}
        ${price ? `<div><span class="muted">Price range</span><strong>${escapeHtml(price)}</strong></div>` : ''}
        ${job.popularity_stars ? `<div><span class="muted">Popularity</span>${starRowHtml(job.popularity_stars)}</div>` : ''}
        ${job.difficulty_stars ? `<div><span class="muted">Difficulty</span>${difficultyRatioHtml(job.difficulty_stars)}</div>` : ''}
      </div>` : '';

    $('job-detail-body').innerHTML = `
      ${thumb ? `<div class="job-detail-thumb"><img src="${escapeHtml(thumb)}" alt="" /></div>` : ''}
      <h3 class="job-detail-title">${escapeHtml(job.title)}</h3>
      <div class="job-detail-tags">
        ${job.status === 'claimed'
          ? (claimedByMe
              ? `<span class="job-tag claimed-mine">Claimed by you</span>`
              : `<span class="job-tag claimed">Claimed${job.claimed_by_name ? ' · ' + escapeHtml(job.claimed_by_name) : ''}</span>`)
          : `<span class="job-tag open">Open</span>`}
      </div>
      ${statsHtml}
      <div class="job-detail-desc">
        ${job.description ? renderDescription(job.description) : '<em class="muted">No description provided.</em>'}
      </div>
      ${sources.length ? `
        <div class="job-detail-sources">
          <div class="job-detail-sources-label">Sources</div>
          <ul>
            ${sources.map(u => `<li><a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer">${escapeHtml(u)}</a></li>`).join('')}
          </ul>
        </div>
      ` : ''}
      ${attachments.length ? `
        <div class="job-detail-sources">
          <div class="job-detail-sources-label">Attachments</div>
          <ul class="job-detail-attachments">
            ${attachments.map(a => `
              <li>
                <a href="/api/jobs/${job.id}/attachments/${a.id}" download>
                  📎 ${escapeHtml(a.original_name)}
                </a>
                <span class="muted">${escapeHtml(fmtBytes(a.size_bytes))}</span>
              </li>
            `).join('')}
          </ul>
        </div>
      ` : ''}
    `;

    // Action footer: differs by role.
    const actions = $('job-detail-actions');
    const parts = [];
    if (caps.isRoot) {
      parts.push(`<button type="button" class="btn btn-secondary" id="job-detail-edit">Edit</button>`);
      parts.push(`<button type="button" class="btn btn-danger" id="job-detail-delete">Delete</button>`);
    }
    const isCofounderOnly = !caps.isRoot && caps.isAdmin;
    if (!isCofounderOnly && job.status === 'open') {
      const myClaimedJob = jobs.find(j => j.status === 'claimed' && j.claimed_by_user_id === currentUserId);
      const blocked = myClaimedJob && !caps.isRoot;
      parts.push(`
        <button type="button" class="btn btn-primary" id="job-detail-claim" ${blocked ? 'disabled' : ''}>
          ${blocked ? 'You already have a claimed job' : 'Take on this job'}
        </button>
      `);
    }
    actions.innerHTML = parts.join('');

    if (caps.isRoot) {
      $('job-detail-edit')?.addEventListener('click', () => { closeDetail(); openEdit(jobId); });
      $('job-detail-delete')?.addEventListener('click', () => onDelete(jobId));
    }
    $('job-detail-claim')?.addEventListener('click', () => onClaim(jobId));

    $('job-detail-overlay').style.display = 'flex';
  }
  function closeDetail() {
    $('job-detail-overlay').style.display = 'none';
    activeJobId = null;
  }

  async function onClaim(jobId) {
    // Claim flow now goes through the royalty agreement: the designer must
    // read the terms, type their full name, and tick the acknowledgment box
    // before the server actually claims the job. The signing endpoint does
    // both (contract + claim) in one transaction.
    closeDetail();
    try {
      await openContractModal(jobId);
    } catch (e) {
      alert('Could not load the agreement: ' + e.message);
    }
  }

  // ---------- contract / signing flow ----------

  let _contractTemplateCache = null;
  let _activeContractJobId = null;

  function escapeHtmlForContract(s) {
    return escapeHtml(s);
  }

  // Render the term schedule as a small table for the in-app modal. The PDF
  // and the section bullets render the same data textually; this is just a
  // friendlier UI presentation.
  function renderScheduleTable(schedule) {
    if (!Array.isArray(schedule) || !schedule.length) return '';
    let cumulative = 0;
    const rows = schedule.map((tier) => {
      const dur = tier.duration_months;
      let window;
      if (dur == null) {
        window = `Month ${cumulative + 1} onward (perpetual)`;
      } else {
        window = `Months ${cumulative + 1}–${cumulative + dur}`;
        cumulative += dur;
      }
      return `<tr><td>${escapeHtmlForContract(window)}</td><td class="rate">${tier.rate_pct}%</td></tr>`;
    }).join('');
    return `<table class="contract-schedule-table">
      <thead><tr><th>Period from listing date</th><th>Rate</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  function renderTemplateBody(template) {
    const sections = (template.sections || []).map((sec) => {
      // The Royalty Schedule section gets the schedule table appended after
      // its first paragraph for visual scannability — the legal text below
      // it still spells the schedule out in words, which is what gets
      // snapshotted into the PDF.
      const paras = (sec.body || []).map((p) => {
        const isIndented = /^\s+\S/.test(p);
        const cls = isIndented ? 'indented' : '';
        return `<p class="${cls}">${escapeHtmlForContract(p.trim())}</p>`;
      }).join('');
      const schedHtml = (sec.heading === 'Royalty Schedule')
        ? renderScheduleTable(template.schedule)
        : '';
      return `<div class="contract-section">
        <div class="contract-section-h">${escapeHtmlForContract(sec.heading)}</div>
        ${paras}
        ${schedHtml}
      </div>`;
    }).join('');
    return sections;
  }

  async function openContractModal(jobId) {
    _activeContractJobId = jobId;
    if (!_contractTemplateCache) {
      _contractTemplateCache = await fetchContractTemplate();
    }
    const tpl = _contractTemplateCache;
    const job = jobs.find(j => j.id === jobId);
    const subtitle = job
      ? `By signing this agreement, you reserve <strong>${escapeHtml(job.title)}</strong> and accept the royalty terms below.`
      : 'Please read the agreement below in full before signing.';
    $('contract-modal-title').textContent = tpl.title || 'Designer Royalty Agreement';
    $('contract-modal-subtitle').innerHTML = subtitle;
    $('contract-modal-body').innerHTML = renderTemplateBody(tpl);
    // Disable the "view PDF" link until the contract is actually signed —
    // there's no PDF yet (the row doesn't exist), so the link only makes
    // sense post-signing on the royalties page. Hide it here.
    const pdfLink = $('contract-view-pdf-pre');
    if (pdfLink) pdfLink.style.display = 'none';

    // Reset the inline signing block to its locked initial state every time
    // the modal opens, so re-opening after a cancel doesn't carry stale
    // input or a stale unlocked-by-scroll flag.
    const block = $('contract-sign-block');
    block.dataset.locked = 'true';
    $('signature-name').value = '';
    $('signature-name').disabled = true;
    $('signature-ack-check').checked = false;
    $('signature-ack-check').disabled = true;
    $('signature-error').style.display = 'none';
    $('contract-sign-hint').textContent = 'Scroll to the bottom of the agreement to sign.';
    const proceedBtn = $('contract-proceed');
    proceedBtn.disabled = true;
    proceedBtn.textContent = 'Sign & Accept';
    updateSignatureConfirmEnabled();

    $('contract-overlay').style.display = 'flex';
    // Scroll to top in case a previous opening left it scrolled.
    setTimeout(() => {
      const body = $('contract-modal-body');
      body.scrollTop = 0;
      // If the agreement is short enough that there's nothing to scroll,
      // unlock immediately — otherwise the user would be stuck unable to
      // sign on a viewport tall enough to fit the whole text.
      if (body.scrollHeight - body.clientHeight <= 4) unlockSigning();
    }, 0);
  }

  function closeContractModal() {
    $('contract-overlay').style.display = 'none';
    _activeContractJobId = null;
  }

  // Called once the contract body has been scrolled to its bottom. Enables
  // the name input + ack checkbox so the user can fill them in. Idempotent:
  // re-firing on subsequent scroll events is a no-op.
  function unlockSigning() {
    const block = $('contract-sign-block');
    if (block.dataset.locked !== 'true') return;
    block.dataset.locked = 'false';
    $('signature-name').disabled = false;
    $('signature-ack-check').disabled = false;
    $('contract-sign-hint').textContent = 'Type your full legal name and check the box to sign.';
    updateSignatureConfirmEnabled();
  }

  function onContractScroll() {
    const body = $('contract-modal-body');
    // 4px slack so subpixel rounding / overscroll never strands the user
    // one pixel away from the bottom.
    if (body.scrollTop + body.clientHeight >= body.scrollHeight - 4) {
      unlockSigning();
    }
  }

  function updateSignatureConfirmEnabled() {
    const block = $('contract-sign-block');
    const unlocked = block.dataset.locked === 'false';
    const name = $('signature-name').value.trim();
    const acked = $('signature-ack-check').checked;
    const ok = unlocked && name.length >= 2 && acked;
    const btn = $('contract-proceed');
    btn.disabled = !ok;
  }

  async function onSignatureConfirm() {
    const block = $('contract-sign-block');
    if (block.dataset.locked !== 'false') return;
    const name = $('signature-name').value.trim();
    const acked = $('signature-ack-check').checked;
    const errEl = $('signature-error');
    errEl.style.display = 'none';
    if (name.length < 2 || !acked) return;

    const btn = $('contract-proceed');
    btn.disabled = true;
    btn.textContent = 'Signing…';
    try {
      await signAndClaim({
        jobId: _activeContractJobId,
        signedName: name,
        acknowledged: true,
      });
      closeContractModal();
      await loadJobs();
      renderList();
    } catch (e) {
      errEl.textContent = e.message || 'Could not sign the agreement.';
      errEl.style.display = '';
      btn.disabled = false;
      btn.textContent = 'Sign & Accept';
    }
  }

  async function onDelete(jobId) {
    const job = jobs.find(j => j.id === jobId);
    const label = job ? `"${job.title}"` : `job ${jobId}`;
    if (!(await window.authGate.requirePassword('Delete ' + label))) return;
    try {
      await deleteJob(jobId);
      await loadJobs();
      renderList();
      closeDetail();
    } catch (e) {
      alert('Delete failed: ' + e.message);
    }
  }

  // ---------- edit/create modal ----------

  // Source rows are <input> elements inside #job-edit-sources-container, each
  // wrapped in a row div with a small × remove button. Behavior:
  //   - Always at least one (empty) row visible.
  //   - Typing into the last row, when it was empty, appends a new empty row.
  //   - × removes that row (but the container always retains at least one).
  function buildSourceRow(value) {
    const row = document.createElement('div');
    row.className = 'job-edit-source-row';
    const input = document.createElement('input');
    input.type = 'url';
    input.className = 'source-url';
    input.placeholder = 'https://…';
    input.value = value || '';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'job-edit-source-remove';
    remove.setAttribute('aria-label', 'Remove source');
    remove.innerHTML = '&times;';
    row.appendChild(input);
    row.appendChild(remove);
    return row;
  }

  function renderSources(values) {
    const container = $('job-edit-sources-container');
    container.innerHTML = '';
    const initial = (values && values.length) ? values.slice() : [];
    if (!initial.length) initial.push('');
    // Always keep one trailing empty row so there's somewhere to type a new URL.
    if (initial[initial.length - 1] !== '') initial.push('');
    for (const v of initial) container.appendChild(buildSourceRow(v));
  }

  function collectSources() {
    const inputs = $('job-edit-sources-container').querySelectorAll('input.source-url');
    const out = [];
    for (const el of inputs) {
      const v = el.value.trim();
      if (v) out.push(v);
    }
    return out;
  }

  function setupSourcesContainer() {
    const container = $('job-edit-sources-container');
    container.addEventListener('input', (e) => {
      if (!e.target.matches('input.source-url')) return;
      const inputs = container.querySelectorAll('input.source-url');
      const last = inputs[inputs.length - 1];
      // When the user starts typing into the trailing empty input, append a
      // fresh empty one so they can keep going. Don't remove or shrink as
      // they edit — leave it to × clicks.
      if (e.target === last && e.target.value.trim() !== '') {
        container.appendChild(buildSourceRow(''));
      }
    });
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('.job-edit-source-remove');
      if (!btn) return;
      const row = btn.closest('.job-edit-source-row');
      if (!row) return;
      row.remove();
      // Guarantee one empty row remains for further input.
      if (!container.querySelector('input.source-url')) {
        container.appendChild(buildSourceRow(''));
      }
    });
  }

  function setupThumbnailControls() {
    const fileInput = $('job-edit-thumb-input');
    const pickBtn = $('job-edit-thumb-pick');
    const clearBtn = $('job-edit-thumb-clear');
    const preview = $('job-edit-thumb-preview');
    const placeholder = $('job-edit-thumb-placeholder');

    pickBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      try {
        const dataUrl = await fileToDataUrl(f);
        pendingThumbnail = dataUrl;
        preview.src = dataUrl;
        preview.style.display = '';
        placeholder.style.display = 'none';
        clearBtn.style.display = '';
      } catch (e) {
        alert('Could not read image: ' + e.message);
      }
    });
    clearBtn.addEventListener('click', () => {
      pendingThumbnail = '__remove__';
      preview.src = '';
      preview.style.display = 'none';
      placeholder.style.display = '';
      clearBtn.style.display = 'none';
      fileInput.value = '';
    });
  }

  function resetThumbnailUi(existingUrl) {
    pendingThumbnail = undefined;
    const preview = $('job-edit-thumb-preview');
    const placeholder = $('job-edit-thumb-placeholder');
    const clearBtn = $('job-edit-thumb-clear');
    const fileInput = $('job-edit-thumb-input');
    fileInput.value = '';
    if (existingUrl) {
      preview.src = existingUrl;
      preview.style.display = '';
      placeholder.style.display = 'none';
      clearBtn.style.display = '';
    } else {
      preview.src = '';
      preview.style.display = 'none';
      placeholder.style.display = '';
      clearBtn.style.display = 'none';
    }
  }

  // ---------- star rating ----------

  function setupStarRow() {
    const row = $('job-edit-stars');
    row.innerHTML = '';
    row.dataset.value = '0';
    for (let i = 1; i <= 5; i++) {
      const star = document.createElement('span');
      star.className = 'job-star interactive';
      star.dataset.star = String(i);
      star.setAttribute('role', 'radio');
      star.setAttribute('tabindex', '0');
      star.textContent = '★';
      row.appendChild(star);
    }
    const updateUi = () => {
      const v = pendingStars || 0;
      row.dataset.value = String(v);
      row.querySelectorAll('.job-star').forEach((el, idx) => {
        el.classList.toggle('filled', idx < v);
        el.setAttribute('aria-checked', idx < v ? 'true' : 'false');
      });
    };
    row.addEventListener('click', (e) => {
      const star = e.target.closest('.job-star');
      if (!star) return;
      const n = Number(star.dataset.star);
      // Click the currently-selected star to clear the rating — gives the
      // user a way to "unset" without a separate Clear button.
      pendingStars = pendingStars === n ? null : n;
      updateUi();
    });
    row.addEventListener('keydown', (e) => {
      const star = e.target.closest('.job-star');
      if (!star) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const n = Number(star.dataset.star);
        pendingStars = pendingStars === n ? null : n;
        updateUi();
      }
    });
    // Expose the update fn so openEdit() can refresh the row when seeding.
    row._updateUi = updateUi;
  }

  // Difficulty rating: same 1–5 mechanic as the star row but rendered as a
  // numeric ratio (e.g. "3 / 5") since the operator wants difficulty to look
  // visually distinct from popularity on the card.
  function setupDifficultyRow() {
    const row = $('job-edit-difficulty');
    row.innerHTML = '';
    row.dataset.value = '0';
    for (let i = 1; i <= 5; i++) {
      const seg = document.createElement('span');
      seg.className = 'job-diff-seg interactive';
      seg.dataset.diff = String(i);
      seg.setAttribute('role', 'radio');
      seg.setAttribute('tabindex', '0');
      seg.textContent = String(i);
      row.appendChild(seg);
    }
    const denom = document.createElement('span');
    denom.className = 'job-diff-denom';
    denom.textContent = '/ 5';
    row.appendChild(denom);
    const updateUi = () => {
      const v = pendingDifficulty || 0;
      row.dataset.value = String(v);
      row.querySelectorAll('.job-diff-seg').forEach((el, idx) => {
        el.classList.toggle('filled', idx < v);
        el.setAttribute('aria-checked', idx < v ? 'true' : 'false');
      });
    };
    row.addEventListener('click', (e) => {
      const seg = e.target.closest('.job-diff-seg');
      if (!seg) return;
      const n = Number(seg.dataset.diff);
      pendingDifficulty = pendingDifficulty === n ? null : n;
      updateUi();
    });
    row.addEventListener('keydown', (e) => {
      const seg = e.target.closest('.job-diff-seg');
      if (!seg) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const n = Number(seg.dataset.diff);
        pendingDifficulty = pendingDifficulty === n ? null : n;
        updateUi();
      }
    });
    row._updateUi = updateUi;
  }

  // ---------- attachments ----------

  function renderAttachmentList() {
    const container = $('job-edit-attachments-list');
    const job = editingJobId ? jobs.find(j => j.id === editingJobId) : null;
    const existing = (job?.attachments || []).filter(a => !attachmentsToDelete.has(a.id));
    const pending = pendingAttachments;

    const rowsHtml = [
      ...existing.map(a => `
        <div class="job-edit-attach-row" data-att-id="${a.id}">
          <span class="job-edit-attach-name">📎 ${escapeHtml(a.original_name)}</span>
          <span class="job-edit-attach-size">${escapeHtml(fmtBytes(a.size_bytes))}</span>
          <button type="button" class="job-edit-source-remove" data-action="remove-existing" aria-label="Remove">&times;</button>
        </div>
      `),
      ...pending.map(p => `
        <div class="job-edit-attach-row pending" data-temp-id="${p.tempId}">
          <span class="job-edit-attach-name">📎 ${escapeHtml(p.file.name)} <em class="muted">(new)</em></span>
          <span class="job-edit-attach-size">${escapeHtml(fmtBytes(p.file.size))}</span>
          <button type="button" class="job-edit-source-remove" data-action="remove-pending" aria-label="Remove">&times;</button>
        </div>
      `),
    ];
    container.innerHTML = rowsHtml.length
      ? rowsHtml.join('')
      : `<div class="job-edit-attach-empty muted">No files attached.</div>`;
  }

  function setupAttachmentControls() {
    const fileInput = $('job-edit-attach-input');
    const pickBtn = $('job-edit-attach-pick');
    const list = $('job-edit-attachments-list');

    pickBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      for (const f of files) {
        pendingAttachments.push({ file: f, tempId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
      }
      // Clear so the same file can be re-picked after removal.
      fileInput.value = '';
      renderAttachmentList();
    });
    list.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const row = btn.closest('.job-edit-attach-row');
      if (!row) return;
      if (btn.dataset.action === 'remove-existing') {
        const id = Number(row.dataset.attId);
        if (Number.isFinite(id)) attachmentsToDelete.add(id);
      } else if (btn.dataset.action === 'remove-pending') {
        const t = row.dataset.tempId;
        pendingAttachments = pendingAttachments.filter(p => p.tempId !== t);
      }
      renderAttachmentList();
    });
  }

  // ---------- edit/create modal ----------

  function openEdit(jobId /* null = create */) {
    editingJobId = jobId || null;
    pendingAttachments = [];
    attachmentsToDelete = new Set();
    pendingStars = null;
    pendingDifficulty = null;
    const overlay = $('job-edit-overlay');
    const form = $('job-edit-form');
    form.reset();
    if (jobId) {
      const job = jobs.find(j => j.id === jobId);
      if (job) {
        $('job-edit-title').textContent = 'Edit Job';
        form.elements.title.value = job.title || '';
        form.elements.description.value = job.description || '';
        if (job.length_in != null) form.elements.lengthIn.value = job.length_in;
        if (job.width_in != null) form.elements.widthIn.value = job.width_in;
        if (job.height_in != null) form.elements.heightIn.value = job.height_in;
        if (job.price_min_cents != null) form.elements.priceMin.value = (job.price_min_cents / 100);
        if (job.price_max_cents != null) form.elements.priceMax.value = (job.price_max_cents / 100);
        pendingStars = job.popularity_stars || null;
        pendingDifficulty = job.difficulty_stars || null;
        renderSources(job.sources || []);
        resetThumbnailUi(thumbUrl(job));
        renderAttachmentList();
        $('job-edit-stars')._updateUi?.();
        $('job-edit-difficulty')._updateUi?.();
        overlay.style.display = 'flex';
        setTimeout(() => form.elements.title.focus(), 0);
        return;
      }
    }
    $('job-edit-title').textContent = 'New Job';
    renderSources([]);
    resetThumbnailUi(null);
    renderAttachmentList();
    $('job-edit-stars')._updateUi?.();
    $('job-edit-difficulty')._updateUi?.();
    overlay.style.display = 'flex';
    setTimeout(() => form.elements.title.focus(), 0);
  }
  function closeEdit() {
    $('job-edit-overlay').style.display = 'none';
    editingJobId = null;
    pendingThumbnail = undefined;
    pendingAttachments = [];
    attachmentsToDelete = new Set();
    pendingStars = null;
    pendingDifficulty = null;
  }

  async function onEditSubmit(e) {
    e.preventDefault();
    const form = $('job-edit-form');
    const fd = new FormData(form);
    const dollarsToCents = (v) => {
      const s = (v || '').toString().trim();
      if (!s) return null;
      const n = Number(s);
      return Number.isFinite(n) ? Math.round(n * 100) : null;
    };
    const numOrNull = (v) => {
      const s = (v || '').toString().trim();
      if (!s) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const payload = {
      title: (fd.get('title') || '').toString(),
      description: (fd.get('description') || '').toString(),
      sources: collectSources(),
      lengthIn: numOrNull(fd.get('lengthIn')),
      widthIn: numOrNull(fd.get('widthIn')),
      heightIn: numOrNull(fd.get('heightIn')),
      priceMinCents: dollarsToCents(fd.get('priceMin')),
      priceMaxCents: dollarsToCents(fd.get('priceMax')),
      popularityStars: pendingStars,
      difficultyStars: pendingDifficulty,
    };
    if (pendingThumbnail !== undefined) {
      payload.thumbnailDataUrl = pendingThumbnail;
    }
    const saveBtn = $('job-edit-save');
    saveBtn.disabled = true;
    try {
      let job;
      if (editingJobId) {
        job = await patchJob(editingJobId, payload);
        // Commit attachment deletes first so a failure leaves the user a
        // clear retry surface (the rows reappear in the list on next render).
        for (const attId of attachmentsToDelete) {
          await deleteAttachmentApi(editingJobId, attId);
        }
      } else {
        job = await createJob(payload);
      }
      // Upload any newly-picked files. We don't fail the whole save if one
      // upload errors — collect failures, alert with details, and keep going.
      const failures = [];
      for (const p of pendingAttachments) {
        try { await uploadAttachment(job.id, p.file); }
        catch (err) { failures.push(`${p.file.name}: ${err.message}`); }
      }
      await loadJobs();
      renderList();
      closeEdit();
      if (failures.length) {
        alert(`Some attachments failed to upload:\n\n${failures.join('\n')}`);
      }
    } catch (err) {
      alert('Save failed: ' + err.message);
    } finally {
      saveBtn.disabled = false;
    }
  }

  // ---------- edit picker (admin shortcut) ----------

  function openEditPicker() {
    const list = $('job-picker-list');
    const empty = $('job-picker-empty');
    if (!jobs.length) {
      list.innerHTML = '';
      empty.style.display = '';
    } else {
      empty.style.display = 'none';
      list.innerHTML = jobs.map(j => {
        const t = thumbUrl(j);
        const claimNote = j.status === 'claimed' && j.claimed_by_name
          ? `<span class="job-tag claimed">Claimed · ${escapeHtml(j.claimed_by_name)}</span>`
          : (j.status === 'claimed' ? `<span class="job-tag claimed">Claimed</span>` : `<span class="job-tag open">Open</span>`);
        return `
          <button type="button" class="job-picker-row" data-job-id="${j.id}">
            <div class="job-picker-thumb">
              ${t ? `<img src="${escapeHtml(t)}" alt="">` : `<div class="job-picker-thumb-placeholder">📋</div>`}
            </div>
            <div class="job-picker-meta">
              <div class="job-picker-name">${escapeHtml(j.title)}</div>
              <div class="job-picker-tags">${claimNote}</div>
            </div>
          </button>
        `;
      }).join('');
    }
    $('job-picker-overlay').style.display = 'flex';
  }
  function closeEditPicker() {
    $('job-picker-overlay').style.display = 'none';
  }

  // ---------- init ----------

  window.initJobsPage = async function () {
    await fetchCaps();
    if (caps.isRoot) {
      $('jobs-new').style.display = '';
      $('jobs-edit-picker').style.display = '';
    }

    try {
      await loadJobs();
    } catch (e) {
      $('jobs-list').innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div>
        <h3>Failed to load jobs</h3><p>${escapeHtml(e.message)}</p></div>`;
      return;
    }
    renderList();

    $('jobs-list').addEventListener('click', (e) => {
      const card = e.target.closest('.job-card');
      if (!card) return;
      const id = Number(card.dataset.jobId);
      if (id) openDetail(id);
    });

    $('job-detail-close').addEventListener('click', closeDetail);
    $('job-detail-overlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeDetail();
    });

    $('job-edit-close').addEventListener('click', closeEdit);
    $('job-edit-cancel').addEventListener('click', closeEdit);
    $('job-edit-overlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeEdit();
    });
    $('job-edit-form').addEventListener('submit', onEditSubmit);
    $('jobs-new').addEventListener('click', () => openEdit(null));

    // Edit Job picker (admin only).
    $('jobs-edit-picker').addEventListener('click', openEditPicker);
    $('job-picker-close').addEventListener('click', closeEditPicker);
    $('job-picker-overlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeEditPicker();
    });
    $('job-picker-list').addEventListener('click', (e) => {
      const row = e.target.closest('.job-picker-row');
      if (!row) return;
      const id = Number(row.dataset.jobId);
      if (!id) return;
      closeEditPicker();
      openEdit(id);
    });

    setupSourcesContainer();
    setupThumbnailControls();
    setupAttachmentControls();
    setupStarRow();
    setupDifficultyRow();

    // Contract modal — close affordances + inline sign-and-accept. The
    // signing inputs live inside this same modal and stay locked until the
    // body has been scrolled to the bottom (see onContractScroll →
    // unlockSigning).
    $('contract-close').addEventListener('click', closeContractModal);
    $('contract-cancel').addEventListener('click', closeContractModal);
    $('contract-overlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeContractModal();
    });
    $('contract-modal-body').addEventListener('scroll', onContractScroll);
    $('signature-name').addEventListener('input', updateSignatureConfirmEnabled);
    $('signature-ack-check').addEventListener('change', updateSignatureConfirmEnabled);
    $('contract-proceed').addEventListener('click', onSignatureConfirm);
    $('signature-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!$('contract-proceed').disabled) onSignatureConfirm();
      }
    });
  };
})();
