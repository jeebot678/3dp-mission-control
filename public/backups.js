/* Backups page.
   Three streams (volume, db, github), each rendered into its own
   <section data-stream="…"> block. Polls /api/backups/{stream}/status every
   5s (every 2s while a run is in flight) and /api/backups/{stream}/drive
   every 30s. Live log modal polls every 2s while the tailed run is still
   running, then stops. */

(function () {
  const STREAMS = [
    {
      key: 'volume',
      label: 'Volume backup',
      sizeColumn: 'size',           // table renders compressedBytes
      showFileColumn: true,         // table includes a "File" column with run.driveFileName
      runWord: 'backup',
      runConfirm: 'Start a volume backup now? This will take a while and use significant CPU.',
    },
    {
      key: 'db',
      label: 'Database backup',
      sizeColumn: 'size',
      showFileColumn: true,
      runWord: 'backup',
      runConfirm: 'Start a database backup now?',
    },
    {
      key: 'github',
      label: 'GitHub push',
      sizeColumn: 'files',          // table renders filesChanged instead of bytes
      showFileColumn: false,
      runWord: 'push',
      runConfirm: 'Run a GitHub push now? This will commit any working-tree changes and push to origin/main.',
    },
  ];

  const lastStatusByStream = {};   // stream key → most recent status payload
  const pollIntervalsByStream = {}; // stream key → current poll ms (so we can speed up during runs)

  // Real backups have content >> placeholder bytes. Hide unused slots from
  // the Images panel — the user shouldn't be able to "restore" from a 1-byte
  // placeholder file.
  const PLACEHOLDER_MAX_BYTES = 1024;

  const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const DAY_NAMES_LONG  = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  // Mirrors backend schedule-utils.js so the in-modal preview and the
  // empty-state hint format identically.
  function formatSchedule(schedule) {
    if (!schedule) return '—';
    const days = [...(schedule.daysOfWeek || [])].sort();
    if (days.length === 0) return 'Paused';
    const key = days.join(',');
    let dayPart;
    if (key === '0,1,2,3,4,5,6') dayPart = 'Daily';
    else if (key === '1,2,3,4,5') dayPart = 'Weekdays';
    else if (key === '0,6')       dayPart = 'Weekends';
    else dayPart = days.map(d => DAY_NAMES_SHORT[d]).join(', ');
    const hh = String(schedule.hour).padStart(2, '0');
    const mm = String(schedule.minute).padStart(2, '0');
    return `${dayPart} at ${hh}:${mm}`;
  }

  // Parallel of backend nextScheduledAt — used for the live preview while
  // the user is editing in the modal so we don't have to round-trip.
  function clientNextScheduledAt(fromMs, schedule) {
    if (!schedule || !schedule.daysOfWeek || schedule.daysOfWeek.length === 0) return null;
    const from = new Date(fromMs);
    for (let i = 0; i < 8; i++) {
      const c = new Date(from);
      c.setDate(c.getDate() + i);
      c.setHours(schedule.hour, schedule.minute, 0, 0);
      if (schedule.daysOfWeek.includes(c.getDay()) && c.getTime() > from.getTime()) {
        return c;
      }
    }
    return null;
  }

  function formatLongDateTime(date) {
    if (!date) return '—';
    return date.toLocaleString(undefined, {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  }

  let logTimer = null;
  let logTailingId = null;
  let logTailingStream = null;

  document.addEventListener('DOMContentLoaded', init);

  function init() {
    document.getElementById('log-close').addEventListener('click', closeLog);
    document.getElementById('log-overlay').addEventListener('click', (e) => {
      if (e.target.id === 'log-overlay') closeLog();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeLog(); closeSchedule(); }
    });

    initScheduleModal();

    refreshImages();
    setInterval(refreshImages, 30000);

    for (const s of STREAMS) {
      const root = document.querySelector(`section.backup-stream[data-stream="${s.key}"]`);
      if (!root) continue;
      s.root = root;
      root.querySelector('[data-run-now]').addEventListener('click', () => runNow(s));
      const schedBtn = root.querySelector('[data-schedule]');
      if (schedBtn) schedBtn.addEventListener('click', () => openSchedule(s));

      refreshStatus(s);

      // Stagger initial polling so we don't hit /api/backups/* simultaneously
      // for all three streams every interval.
      pollIntervalsByStream[s.key] = 5000;
      setTimeout(() => startPolling(s), STREAMS.indexOf(s) * 400);
    }
  }

  function startPolling(s) {
    function loop() {
      refreshStatus(s);
      const ms = pollIntervalsByStream[s.key] || 5000;
      setTimeout(loop, ms);
    }
    setTimeout(loop, pollIntervalsByStream[s.key]);
  }

  async function refreshStatus(s) {
    try {
      const r = await fetch(`/api/backups/${s.key}/status`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      lastStatusByStream[s.key] = data;
      render(s, data);
      // Speed up polling whenever a backup OR a restore is in flight.
      pollIntervalsByStream[s.key] = (data.currentRun || data.currentRestore) ? 2000 : 5000;
    } catch (e) {
      const faint = $(s.root, '[data-last-faint]');
      if (faint) faint.textContent = 'unreachable';
    }
  }

  function render(s, data) {
    const r = s.root;
    const runs = data.runs || [];
    const successes = runs.filter(x => x.status === 'success' && x.startedAt && x.finishedAt);
    const lastSuccess = successes[0];

    const faint = $(r, '[data-last-faint]');
    if (faint) {
      const word = s.key === 'github' ? 'push' : 'backup';
      const showcase = s.key === 'github'
        ? (runs.find(x => x.status === 'success' && x.pushed) || lastSuccess)
        : lastSuccess;
      if (showcase) {
        faint.textContent = `Last ${word}: ${formatRelative(showcase.finishedAt)}`;
      } else {
        faint.textContent = runs.length ? `No successful ${word} yet` : `No ${word}s yet`;
      }
    }

    // The same banner is reused for backups and restores — restores take
    // priority since they're rarer and more destructive, so the user
    // shouldn't miss them.
    const cur = data.currentRestore || data.currentRun;
    const isRestore = !!data.currentRestore;
    const banner = $(r, '[data-current-run]');
    const runBtn = $(r, '[data-run-now]');
    if (cur) {
      banner.classList.add('active');
      $(r, '[data-current-title]').textContent = isRestore
        ? restorePhaseTitle(cur.phase)
        : phaseTitle(cur.phase, s.runWord);
      const pct = cur.progressPct != null ? cur.progressPct : null;
      if (pct != null && s.key !== 'github') {
        $(r, '[data-current-pct]').textContent = pct + '%';
        $(r, '[data-current-bar]').style.width = pct + '%';
      } else {
        $(r, '[data-current-pct]').textContent = '…';
      }
      $(r, '[data-current-phase]').textContent = 'phase: ' + (cur.phase || '—');
      $(r, '[data-current-elapsed]').textContent = 'elapsed: ' + formatDuration(Date.now() - new Date(cur.startedAt).getTime());
      $(r, '[data-current-id]').textContent = cur.id + (isRestore ? ' · RESTORE' : '');
      runBtn.disabled = true;
      runBtn.textContent = isRestore ? 'Restoring…' : 'Running…';
    } else {
      banner.classList.remove('active');
      runBtn.disabled = false;
      runBtn.textContent = 'Run Now';
    }

    renderRuns(s, runs);
  }

  const RECENT_RUNS_LIMIT = 4;

  function renderRuns(s, runs) {
    const tbody = $(s.root, '[data-runs-body]');
    const hint = $(s.root, '[data-runs-hint]');
    const colspan = s.showFileColumn ? 7 : 6;
    if (!runs.length) {
      const sched = (lastStatusByStream[s.key] && lastStatusByStream[s.key].schedule) || null;
      const word = s.key === 'github' ? 'pushes' : 'backups';
      const paused = !sched || !sched.daysOfWeek || sched.daysOfWeek.length === 0;
      const empty = paused
        ? `No ${word} yet — schedule paused.`
        : `No ${word} yet — schedule fires ${formatSchedule(sched).toLowerCase()}.`;
      tbody.innerHTML = '<tr><td colspan="' + colspan + '" class="empty-row">' + empty + '</td></tr>';
      hint.textContent = '';
      return;
    }
    const visible = runs.slice(0, RECENT_RUNS_LIMIT);
    hint.textContent = runs.length > RECENT_RUNS_LIMIT
      ? `showing ${visible.length} of ${runs.length} runs`
      : runs.length + (runs.length === 1 ? ' run' : ' runs');
    tbody.innerHTML = visible.map(r => {
      const dur = r.finishedAt
        ? formatDuration(new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime())
        : '—';
      const sizeCell = s.sizeColumn === 'files'
        ? '<td>' + (r.filesChanged != null ? r.filesChanged : '<span class="dim">—</span>') + '</td>'
        : '<td>' + (r.compressedBytes ? formatBytes(r.compressedBytes) : '<span class="dim">—</span>') + '</td>';
      // For volume/db: show the Drive slot file name the run uploaded into.
      // Empty (—) until upload completes; failed runs that never reached
      // upload have no slot name.
      const fileCell = s.showFileColumn
        ? '<td class="dim" style="font-family:ui-monospace,Menlo,monospace;font-size:11px;">'
            + (r.driveFileName ? escapeHtml(r.driveFileName) : '<span class="dim">—</span>')
          + '</td>'
        : '';
      return (
        '<tr>' +
          '<td>' + escapeHtml(formatDateTime(r.startedAt)) + '</td>' +
          '<td>' + statusPill(s, r) + '</td>' +
          '<td class="dim">' + escapeHtml(r.trigger || '—') + (r.triggeredBy ? ' · ' + escapeHtml(r.triggeredBy) : '') + '</td>' +
          fileCell +
          sizeCell +
          '<td>' + escapeHtml(dur) + '</td>' +
          '<td class="actions"><button data-id="' + escapeHtml(r.id) + '">View Log</button></td>' +
        '</tr>'
      );
    }).join('');
    tbody.querySelectorAll('button[data-id]').forEach(b => {
      b.addEventListener('click', () => openLog(s, b.getAttribute('data-id')));
    });
  }

  function statusPill(s, r) {
    if (r.status === 'success') {
      // GitHub success with no commit + no push is a no-op (clean tree, remote up to date).
      // Mark visually distinct from "real" pushes so it doesn't read as a success-with-changes.
      if (s.key === 'github' && !r.committed && !r.pushed) {
        return '<span class="pill pill-noop" title="Working tree was clean and remote was up to date">no-op</span>';
      }
      return '<span class="pill pill-success">success</span>';
    }
    if (r.status === 'running') return '<span class="pill pill-running">' + escapeHtml(r.phase || 'running') + '</span>';
    if (r.status === 'failed') {
      const tip = r.error ? ' title="' + escapeHtml(r.error) + '"' : '';
      return '<span class="pill pill-failed"' + tip + '>failed</span>';
    }
    return '<span class="pill">' + escapeHtml(r.status) + '</span>';
  }

  function phaseTitle(phase, runWord) {
    switch (phase) {
      case 'compress':     return 'Compressing…';
      case 'snapshot':     return 'Snapshotting databases…';
      case 'upload':       return 'Uploading to Drive…';
      case 'mirror':       return 'Mirroring to local volume…';
      case 'prune':        return 'Pruning old backups…';
      case 'cleanup':      return 'Cleaning up…';
      case 'starting':     return 'Starting ' + runWord + '…';
      case 'stage':        return 'Staging changes…';
      case 'commit':       return 'Committing…';
      case 'check-remote': return 'Checking remote…';
      case 'push':         return 'Pushing to origin…';
      default:             return runWord.charAt(0).toUpperCase() + runWord.slice(1) + ' in progress';
    }
  }

  function restorePhaseTitle(phase) {
    switch (phase) {
      case 'starting':         return 'Starting restore…';
      case 'download':         return 'Downloading snapshot from Drive…';
      case 'extract':          return 'Decompressing + extracting…';
      case 'validate':         return 'Validating snapshot integrity…';
      case 'safety-snapshot':  return 'Saving current state (rollback safety)…';
      case 'swap':             return 'Swapping in restored files…';
      case 'merge-state':      return 'Merging inventory back into state.json…';
      case 'restart-pending':  return 'Restore complete — server restarting…';
      case 'cleanup':          return 'Cleaning up…';
      default:                 return 'Restoring…';
    }
  }

  async function runNow(s) {
    if (!confirm(s.runConfirm)) return;
    const btn = $(s.root, '[data-run-now]');
    btn.disabled = true;
    btn.textContent = 'Starting…';
    try {
      const r = await fetch(`/api/backups/${s.key}/run`, { method: 'POST' });
      if (r.status === 409) {
        alert('A run is already in progress.');
      } else if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.error || ('HTTP ' + r.status));
      }
      await refreshStatus(s);
    } catch (e) {
      alert('Failed to start: ' + e.message);
      btn.disabled = false;
      btn.textContent = 'Run Now';
    }
  }

  function openLog(stream, id) {
    logTailingId = id;
    logTailingStream = stream;
    document.getElementById('log-title').textContent = stream.key + ' · ' + id;
    document.getElementById('log-pre').textContent = 'Loading…';
    document.getElementById('log-overlay').classList.add('open');
    fetchLog();
    if (logTimer) clearInterval(logTimer);
    logTimer = setInterval(fetchLog, 2000);
  }

  async function fetchLog() {
    if (!logTailingId || !logTailingStream) return;
    const pre = document.getElementById('log-pre');
    try {
      const r = await fetch(`/api/backups/${logTailingStream.key}/log/${encodeURIComponent(logTailingId)}`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      const wasAtBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
      pre.textContent = data.content || '(log empty)';
      if (wasAtBottom) pre.scrollTop = pre.scrollHeight;
      const status = lastStatusByStream[logTailingStream.key];
      const stillRunning = status && status.currentRun && status.currentRun.id === logTailingId;
      if (!stillRunning && logTimer) {
        clearInterval(logTimer);
        logTimer = null;
      }
    } catch (e) {
      pre.textContent = 'Failed to load log: ' + e.message;
    }
  }

  function closeLog() {
    document.getElementById('log-overlay').classList.remove('open');
    logTailingId = null;
    logTailingStream = null;
    if (logTimer) { clearInterval(logTimer); logTimer = null; }
  }

  // ---- Schedule modal -------------------------------------------------------

  let scheduleStream = null;  // which stream the modal is editing right now

  function initScheduleModal() {
    const overlay = document.getElementById('schedule-overlay');
    document.getElementById('schedule-close').addEventListener('click', closeSchedule);
    document.getElementById('schedule-cancel').addEventListener('click', closeSchedule);
    document.getElementById('schedule-save').addEventListener('click', saveSchedule);
    overlay.addEventListener('click', (e) => {
      if (e.target.id === 'schedule-overlay') closeSchedule();
    });

    // Day pills toggle their inner checkbox; clicking the <label> already
    // toggles the checkbox by default, so we only need to update the
    // visible "checked" class + preview after each change.
    document.querySelectorAll('#schedule-days .day-pill input').forEach(cb => {
      cb.addEventListener('change', () => {
        cb.closest('.day-pill').classList.toggle('checked', cb.checked);
        updateSchedulePreview();
      });
    });

    document.querySelectorAll('.preset-pill').forEach(b => {
      b.addEventListener('click', () => applyPreset(b.getAttribute('data-preset')));
    });

    document.getElementById('schedule-time').addEventListener('input', updateSchedulePreview);
    document.getElementById('schedule-retain').addEventListener('input', updateSchedulePreview);
  }

  // GitHub has no slot pool — only volume + db expose retainCount.
  function streamSupportsRetain(s) { return s && (s.key === 'volume' || s.key === 'db'); }

  function openSchedule(s) {
    scheduleStream = s;
    document.getElementById('schedule-title').textContent = `Schedule — ${s.label}`;
    document.getElementById('schedule-error').textContent = '';

    const status = lastStatusByStream[s.key] || {};
    const cur = status.schedule || { daysOfWeek: [], hour: 3, minute: 0 };

    document.querySelectorAll('#schedule-days .day-pill').forEach(pill => {
      const day = parseInt(pill.getAttribute('data-day'), 10);
      const cb = pill.querySelector('input');
      cb.checked = cur.daysOfWeek.includes(day);
      pill.classList.toggle('checked', cb.checked);
    });

    const hh = String(cur.hour).padStart(2, '0');
    const mm = String(cur.minute).padStart(2, '0');
    document.getElementById('schedule-time').value = `${hh}:${mm}`;

    const retainField = document.getElementById('schedule-retain-field');
    const retainInput = document.getElementById('schedule-retain');
    if (streamSupportsRetain(s)) {
      retainField.style.display = '';
      retainInput.value = Number.isFinite(status.retainCount) ? status.retainCount : '';
    } else {
      retainField.style.display = 'none';
    }

    updateSchedulePreview();
    document.getElementById('schedule-overlay').classList.add('open');
  }

  function closeSchedule() {
    document.getElementById('schedule-overlay').classList.remove('open');
    scheduleStream = null;
    document.getElementById('schedule-error').textContent = '';
  }

  function applyPreset(preset) {
    const sets = {
      daily:    [0, 1, 2, 3, 4, 5, 6],
      weekdays: [1, 2, 3, 4, 5],
      weekends: [0, 6],
      clear:    [],
    };
    const want = sets[preset];
    if (!want) return;
    document.querySelectorAll('#schedule-days .day-pill').forEach(pill => {
      const day = parseInt(pill.getAttribute('data-day'), 10);
      const cb = pill.querySelector('input');
      cb.checked = want.includes(day);
      pill.classList.toggle('checked', cb.checked);
    });
    updateSchedulePreview();
  }

  function readScheduleFromModal() {
    const days = [];
    document.querySelectorAll('#schedule-days .day-pill').forEach(pill => {
      const cb = pill.querySelector('input');
      if (cb.checked) days.push(parseInt(pill.getAttribute('data-day'), 10));
    });
    const time = document.getElementById('schedule-time').value || '03:00';
    const [hh, mm] = time.split(':').map(n => parseInt(n, 10));
    return {
      daysOfWeek: days,
      hour: Number.isFinite(hh) ? hh : 3,
      minute: Number.isFinite(mm) ? mm : 0,
    };
  }

  function readRetainFromModal() {
    const v = parseInt(document.getElementById('schedule-retain').value, 10);
    return Number.isFinite(v) ? v : null;
  }

  function updateSchedulePreview() {
    const sched = readScheduleFromModal();
    const summary = document.getElementById('schedule-preview-summary');
    const next = document.getElementById('schedule-preview-next');
    const saveBtn = document.getElementById('schedule-save');
    const err = document.getElementById('schedule-error');

    saveBtn.disabled = false;
    err.textContent = '';

    // Validate retain count when the field is visible.
    if (scheduleStream && streamSupportsRetain(scheduleStream)) {
      const r = readRetainFromModal();
      if (r === null || r < 1 || r > 50) {
        err.textContent = 'Backups to keep must be between 1 and 50.';
        saveBtn.disabled = true;
      }
    }

    if (sched.daysOfWeek.length === 0) {
      summary.textContent = 'Schedule paused';
      next.textContent = 'No days selected — saving will pause the schedule.';
      saveBtn.textContent = 'Save (pause)';
      return;
    }

    summary.textContent = formatSchedule(sched);
    const nextDate = clientNextScheduledAt(Date.now(), sched);
    next.textContent = nextDate ? `Next run: ${formatLongDateTime(nextDate)}` : '';
    saveBtn.textContent = 'Save';
  }

  // Use the cached drive listing (refreshed every 30s by refreshImages) to
  // identify which slots would be deleted on shrink, sorted oldest first.
  // Returns an array of {name, size, modifiedTime} for the slots that will go.
  async function fetchSlotsForShrinkPreview(s) {
    const r = await fetch(`/api/backups/${s.key}/drive`);
    if (!r.ok) throw new Error('failed to list slots: HTTP ' + r.status);
    const { files } = await r.json();
    return (files || [])
      .slice()
      .sort((a, b) => (a.modifiedTime || '').localeCompare(b.modifiedTime || ''));
  }

  async function saveSchedule() {
    if (!scheduleStream) return;
    const schedulePayload = readScheduleFromModal();
    const supportsRetain = streamSupportsRetain(scheduleStream);
    const targetRetain = supportsRetain ? readRetainFromModal() : null;

    const saveBtn = document.getElementById('schedule-save');
    const err = document.getElementById('schedule-error');
    err.textContent = '';

    // For volume + db, always check the live Drive slot count (not the
    // manifest's record) so the user sees the truth even if Drive was
    // edited out-of-band. Shrinking deletes real backup data — confirm
    // with the user, naming the slots that will go (oldest-first).
    let actualSlotCount = null;
    let needsRetainCall = false;
    if (supportsRetain && Number.isFinite(targetRetain)) {
      let sorted;
      try {
        sorted = await fetchSlotsForShrinkPreview(scheduleStream);
      } catch (e) {
        err.textContent = `Couldn't read Drive slots: ${e.message}`;
        return;
      }
      actualSlotCount = sorted.length;
      needsRetainCall = targetRetain !== actualSlotCount;

      if (targetRetain < actualSlotCount) {
        const numToDelete = actualSlotCount - targetRetain;
        const victims = sorted.slice(0, numToDelete);
        const details = victims.map(f => {
          const sz = formatBytes(parseInt(f.size || '0', 10));
          const when = formatTimestamp(f.modifiedTime || f.createdTime);
          return `${f.name} — ${sz}, ${when}`;
        });
        const label =
          `Move ${numToDelete} backup${numToDelete === 1 ? '' : 's'} to Drive trash ` +
          `(shrinking from ${actualSlotCount} to ${targetRetain})? ` +
          `Recoverable from Drive trash for 30 days, then auto-purged.`;
        const ok = await window.authGate.requirePassword(label, details);
        if (!ok) {
          err.textContent = 'Shrink cancelled.';
          return;
        }
      }
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    try {
      // Save schedule first; it's cheap and idempotent. Retain reconcile
      // hits the Drive API and may be slow / fallible — do it second so
      // schedule changes still land if Drive is flaky.
      const sched = await fetch(`/api/backups/${scheduleStream.key}/schedule`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(schedulePayload),
      });
      const schedData = await sched.json().catch(() => ({}));
      if (!sched.ok) throw new Error(schedData.error || 'schedule save failed: HTTP ' + sched.status);

      if (needsRetainCall) {
        saveBtn.textContent = targetRetain > actualSlotCount ? 'Creating slots…' : 'Deleting slots…';
        const ret = await fetch(`/api/backups/${scheduleStream.key}/retain`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ count: targetRetain }),
        });
        const retData = await ret.json().catch(() => ({}));
        if (!ret.ok) throw new Error(retData.error || 'retain reconcile failed: HTTP ' + ret.status);
      }

      await refreshStatus(scheduleStream);
      if (supportsRetain) refreshImages();
      closeSchedule();
    } catch (e) {
      err.textContent = e.message;
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
    }
  }

  // ---- Images panel (restore) -----------------------------------------------

  async function refreshImages() {
    // Fetch both stream's drive listings in parallel; render each section
    // independently so a network blip in one doesn't blank the other.
    await Promise.all([
      loadImagesFor('volume', '[data-images-volume-body]', '[data-images-volume-hint]'),
      loadImagesFor('db',     '[data-images-db-body]',     '[data-images-db-hint]'),
    ]);
  }

  async function loadImagesFor(streamKey, bodySel, hintSel) {
    const body = document.querySelector(bodySel);
    const hint = document.querySelector(hintSel);
    if (!body) return;
    try {
      const r = await fetch(`/api/backups/${streamKey}/drive`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const { files } = await r.json();
      // Filter out unused placeholders (~1 byte). Sort newest first by
      // modifiedTime — that's when the slot was last *written*, which for
      // placeholder rotation is the actual backup time.
      const real = (files || [])
        .filter(f => parseInt(f.size || '0', 10) > PLACEHOLDER_MAX_BYTES)
        .sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''));
      renderImages(streamKey, body, hint, real);
    } catch (e) {
      body.innerHTML = '<tr><td colspan="4" class="empty-row">Couldn\'t load images: ' + escapeHtml(e.message) + '</td></tr>';
      if (hint) hint.textContent = 'error';
    }
  }

  function renderImages(streamKey, body, hint, files) {
    if (!files.length) {
      body.innerHTML = '<tr><td colspan="4" class="empty-row">No backups uploaded yet — placeholders only.</td></tr>';
      if (hint) hint.textContent = '';
      return;
    }
    if (hint) hint.textContent = files.length + (files.length === 1 ? ' image' : ' images');
    body.innerHTML = files.map(f => (
      '<tr>' +
        '<td style="font-family:ui-monospace,Menlo,monospace;font-size:11px;">' + escapeHtml(f.name) + '</td>' +
        '<td>' + formatBytes(parseInt(f.size || '0', 10)) + '</td>' +
        '<td class="dim" style="font-family:ui-monospace,Menlo,monospace;font-size:11px;">'
          + escapeHtml(formatTimestamp(f.modifiedTime || f.createdTime)) + '</td>' +
        '<td class="actions"><button data-restore data-stream="' + streamKey + '" data-id="' + escapeHtml(f.id) + '" data-name="' + escapeHtml(f.name) + '">Restore</button></td>' +
      '</tr>'
    )).join('');
    body.querySelectorAll('button[data-restore]').forEach(b => {
      b.addEventListener('click', () => triggerRestore(
        b.getAttribute('data-stream'),
        b.getAttribute('data-id'),
        b.getAttribute('data-name'),
      ));
    });
  }

  async function triggerRestore(streamKey, fileId, slotName) {
    // Two-step destructive confirmation. prompt() requires the user to
    // type the exact phrase — unforgeable by accidental Enter / clicking-
    // through, and matches the wording the user spec'd.
    const phrase = prompt(
      `Restore from ${slotName}?\n\n` +
      (streamKey === 'volume'
        ? `This will overwrite same-named files on the configured backup volume. Files on the volume that aren't in the backup are kept.\n\n`
        : `This will swap the live catalog.db, users.db, and inventory state with the snapshot. Orders are preserved. The server will restart briefly.\n\n`) +
      `Type 'Yes, I'm sure' to confirm.`
    );
    if (phrase !== "Yes, I'm sure") return;

    try {
      const r = await fetch(`/api/backups/${streamKey}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId, slotName }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.status === 409) {
        alert('Restore refused: ' + (data.error || 'a backup or restore is already in progress'));
        return;
      }
      if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);

      if (streamKey === 'db') {
        alert(
          'Database restore started. The server will restart momentarily.\n\n' +
          'This page will stop responding for ~10 seconds, then reload itself.'
        );
        // Poll the server until it's back up, then reload.
        waitForServerAndReload();
      } else {
        alert(
          'Volume restore started. Watch the in-progress banner on the Volume section for ' +
          'progress. The page will refresh status every 2 seconds during the restore.'
        );
        // Speed up the volume stream's status polling so the banner updates.
        const volStream = STREAMS.find(s => s.key === 'volume');
        if (volStream) refreshStatus(volStream);
      }
    } catch (e) {
      alert('Restore failed: ' + e.message);
    }
  }

  // After the daemon exits and LaunchDaemon respawns it, the next
  // /api/backups/db/status will succeed. Poll for that, then reload.
  function waitForServerAndReload() {
    let attempts = 0;
    const tick = async () => {
      attempts++;
      try {
        const r = await fetch('/api/backups/db/status', { cache: 'no-store' });
        if (r.ok) {
          window.location.reload();
          return;
        }
      } catch {}
      if (attempts < 60) setTimeout(tick, 1000);
      else alert('Server is taking unusually long to come back. Check the Mission Control logs.');
    };
    setTimeout(tick, 4000);
  }

  // ---- helpers --------------------------------------------------------------

  function $(root, selector) { return root.querySelector(selector); }

  function formatBytes(n) {
    if (!n || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
    return (n / Math.pow(1024, i)).toFixed(2) + ' ' + units[i];
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    return d.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  }

  // Full date + time including seconds. Used in the Images panel where the
  // user wants to see exactly *when* a snapshot landed, down to the second,
  // so they can cross-reference with run history.
  function formatTimestamp(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    return d.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  }

  function formatRelative(iso) {
    if (!iso) return '—';
    const ms = Date.now() - new Date(iso).getTime();
    const m = Math.floor(ms / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    const d = Math.floor(h / 24);
    if (d < 14) return d + 'd ago';
    return formatDateTime(iso);
  }

  function formatDuration(ms) {
    if (!ms || ms < 0) return '—';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    const h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
})();
