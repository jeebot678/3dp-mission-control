// Mission Control - Client JavaScript

const API_BASE = '';
let state = {
  orders: { etsy: [], ebay: [], medusa: [] },
  inventory: [],
  lastSync: { orders: null, inventory: null }
};
let config = {
  packageSizes: [],
  pirateship: {}
};
// Per-product package-size memory. Map of "sku:<sku>" or "title:<lower>" →
// packageSize id. Populated from /api/package-suggestions on init; used by
// the rates modal to pre-fill the package for single-item orders.
let packageSuggestions = {};
let selectedOrders = new Set();      // Full order selections (order IDs)
let selectedItems = new Set();       // Individual item selections (orderId:itemIndex)
let currentStatusTab = 'new'; // 'new', 'in-progress', 'printed', 'shipped', 'cancelled'
let currentSortOrder = 'ship-date'; // 'ship-date', 'alpha', 'alpha-desc'

// Shipped tab uses lazy pagination — render the first SHIPPED_PAGE_SIZE most
// recently shipped orders, then grow by SHIPPED_PAGE_SIZE each time the user
// scrolls to the bottom, capped at SHIPPED_MAX. Reset on tab switch.
const SHIPPED_PAGE_SIZE = 28;
const SHIPPED_MAX = 100;
let shippedVisibleCount = SHIPPED_PAGE_SIZE;
let _shippedScrollObserver = null;

// Capabilities of the signed-in user. isAdmin (root or cofounder) gates the
// per-order trash icon. Fetched once at page init from /api/auth/me; defaults
// to false so non-admins never see admin-only affordances even if the fetch
// fails.
// Returns true when an order still owes a packing-slip print and isn't a
// gift. Used to keep slip-pending orders visible on the Printed tab even
// after the platform reports them as shipped — the operator shouldn't see
// the order disappear into Shipped while a packing slip is still queued
// or has failed (printer offline, canceled, etc.). Gift orders bypass the
// gate because they never get an auto-printed slip.
//
// "Pending" requires the slip to have been *claimed* (packingSlipPrintedAt
// stamped). Orders that never triggered the slip workflow at all — e.g.,
// shipped externally on Etsy/eBay without ever moving through the kanban —
// aren't owed anything; without this guard they'd stick on Printed forever.
function slipPending(o) {
  if (!o) return false;
  return !o.isGift && !!o.packingSlipPrintedAt && !o.packingSlipCompletedAt;
}

let userCapabilities = { isAdmin: false, isRoot: false };
// Temporary remote-operator carve-out: when Unassigned is signed in, slip and
// label print buttons open the rendered PDF in a new tab instead of sending
// to the Brother / Rollo printers on the configured relay. Mirrors REMOTE_NO_PRINT_USERNAME
// in server.js — single source of truth for the username lives there too.
let currentUsername = null;
function isRemoteNoPrintUser() {
  return !!userCapabilities.downloadPrinting;
}
async function fetchUserCapabilities() {
  try {
    const r = await fetch(`${API_BASE}/api/auth/me`);
    if (!r.ok) return;
    const data = await r.json();
    if (data && data.capabilities) userCapabilities = data.capabilities;
    if (data && data.user && data.user.username) currentUsername = data.user.username;
  } catch { /* non-fatal — keep defaults */ }
}

// Open a POST endpoint's PDF response in a new tab. Synchronous
// window.open() in the click handler dodges popup blockers; we then
// stream the PDF blob into the new window once the fetch resolves. Used
// by the remote-no-print carve-out so remote operators see slips/labels as PDFs in
// new tabs instead of having them sent to printers on the configured relay.
async function openPostAsPdfInNewTab(url, body) {
  const win = window.open('', '_blank');
  if (!win) {
    alert('Popup blocked — allow popups for this site to view PDFs.');
    return false;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch {}
      win.close();
      alert('Failed to render PDF: ' + msg);
      return false;
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    win.location.href = blobUrl;
    return true;
  } catch (e) {
    try { win.close(); } catch {}
    alert('Failed to render PDF: ' + e.message);
    return false;
  }
}

// Fetch config
async function fetchConfig() {
  try {
    const res = await fetch(`${API_BASE}/api/config`);
    if (!res.ok) throw new Error('Failed to fetch config');
    config = await res.json();
    return config;
  } catch (e) {
    console.error('Error fetching config:', e);
    return null;
  }
}

// Must match keyForItem() in package-suggestions.js.
function packageSuggestionKey(item) {
  if (!item) return null;
  if (item.sku && String(item.sku).trim()) return `sku:${String(item.sku).trim()}`;
  if (item.title && String(item.title).trim()) return `title:${String(item.title).trim().toLowerCase()}`;
  return null;
}

function suggestedPackageForOrder(order) {
  if (!order || (order.items || []).length !== 1) return '';
  const k = packageSuggestionKey(order.items[0]);
  return (k && packageSuggestions[k]) || '';
}

async function fetchPackageSuggestions() {
  try {
    const res = await fetch(`${API_BASE}/api/package-suggestions`);
    if (!res.ok) return;
    packageSuggestions = await res.json();
  } catch (e) {
    console.error('Error fetching package suggestions:', e);
  }
}

// Fetch current state from server
async function fetchState() {
  try {
    const res = await fetch(`${API_BASE}/api/state`);
    if (!res.ok) throw new Error('Failed to fetch state');
    state = await res.json();

    // Sample orders are injected server-side

    return state;
  } catch (e) {
    console.error('Error fetching state:', e);
    return null;
  }
}
// Exposed so sibling scripts (send-to-printer.js) can refresh after mutations.
window.fetchState = fetchState;

// Active print jobs cache — fetched alongside state so the in-progress cards
// can render the "Did this print succeed?" prompt for any job that has hit
// FINISH and is awaiting user confirmation. Keyed by (orderId, itemIndex).
let activeJobsByItem = new Map();
async function fetchActiveJobs() {
  try {
    const res = await fetch(`${API_BASE}/api/print-jobs/active`);
    if (!res.ok) return;
    const data = await res.json();
    const map = new Map();
    for (const job of (data.jobs || [])) {
      for (const credit of (job.credits || [])) {
        const key = `${credit.orderId}:${credit.itemIndex}`;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(job);
      }
    }
    activeJobsByItem = map;
  } catch (e) { /* non-fatal */ }
}
function jobsForItem(orderId, itemIndex) {
  return activeJobsByItem.get(`${orderId}:${itemIndex}`) || [];
}
async function confirmPrintJob(jobId, outcome) {
  try {
    const res = await fetch(`${API_BASE}/api/print-jobs/${encodeURIComponent(jobId)}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      alert('Confirm failed: ' + (d.error || res.status));
      return;
    }
    await Promise.all([fetchState(), fetchActiveJobs()]);
    if (typeof renderOrders === 'function') renderOrders();
  } catch (e) {
    alert('Confirm failed: ' + e.message);
  }
}
window.confirmPrintJob = confirmPrintJob;

// Sync all data
async function syncAll() {
  try {
    const btn = document.getElementById('sync-all');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '🔄 Syncing...';
    }

    await Promise.all([syncOrders(), syncInventory()]);

    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 Sync All';
    }

    await fetchState();
    refreshCurrentPage();
  } catch (e) {
    console.error('Sync error:', e);
    alert('Sync failed: ' + e.message);
  }
}

// Sync orders
async function syncOrders() {
  try {
    const btn = document.getElementById('sync-orders');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '🔄 Syncing...';
    }

    const res = await fetch(`${API_BASE}/api/orders/sync`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to sync orders');

    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 Sync Orders';
    }

    await fetchState();
    if (window.location.pathname === '/orders.html') {
      renderOrders();
    }
  } catch (e) {
    console.error('Orders sync error:', e);
  }
}

// Sync inventory
async function syncInventory() {
  try {
    const btn = document.getElementById('sync-inventory');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '🔄 Syncing...';
    }

    const res = await fetch(`${API_BASE}/api/sync/inventory`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to sync inventory');

    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 Sync Inventory';
    }

    await Promise.all([fetchState(), fetchSpareParts()]);
    if (window.location.pathname === '/inventory.html') {
      renderInventory();
    }
  } catch (e) {
    console.error('Inventory sync error:', e);
  }
}

// Toggle order active state
async function toggleOrderActive(orderId) {
  const allOrders = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  const order = allOrders.find(o => o.id === orderId);

  if (!order) return;

  const newState = order.state === 'active' ? 'waiting' : 'active';

  try {
    const res = await fetch(`${API_BASE}/api/orders/${encodeURIComponent(orderId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: newState })
    });

    if (!res.ok) throw new Error('Failed to update order');

    await fetchState();
    renderOrders();
  } catch (e) {
    console.error('Order update error:', e);
  }
}

// Mark order as shipped
async function markOrderShipped(orderId) {
  try {
    const res = await fetch(`${API_BASE}/api/orders/${encodeURIComponent(orderId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'shipped' })
    });

    if (!res.ok) throw new Error('Failed to update order');

    await fetchState();
    renderOrders();
  } catch (e) {
    console.error('Order update error:', e);
  }
}

// Update order package size
async function updateOrderPackage(orderId, packageSize) {
  try {
    const res = await fetch(`${API_BASE}/api/orders/${encodeURIComponent(orderId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageSize })
    });

    if (!res.ok) throw new Error('Failed to update package');

    // Mirror the server-side learn step so the suggestion is immediately
    // visible to subsequent rates-modal opens without a refetch.
    if (packageSize && packageSize !== 'suggested') {
      const allOrders = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || []), ...(state.orders.tiktok || [])];
      const o = allOrders.find(x => x.id === orderId);
      if (o && (o.items || []).length === 1) {
        const k = packageSuggestionKey(o.items[0]);
        if (k) packageSuggestions[k] = packageSize;
      }
    }

    await fetchState();
    renderOrders();
  } catch (e) {
    console.error('Package update error:', e);
  }
}

// Copy a tracking number to the clipboard from the Shipped-tab pill. Briefly
// flips the button label so the operator gets visual feedback without a
// global toast.
function copyTrackingNumber(btn, trackingNumber) {
  if (!trackingNumber || !btn) return;
  try { navigator.clipboard.writeText(trackingNumber); } catch (_) {}
  const original = btn.textContent;
  btn.textContent = 'Copied!';
  btn.classList.add('copied');
  setTimeout(() => {
    btn.textContent = original;
    btn.classList.remove('copied');
  }, 900);
}

// Open the Send to Printer modal in reprint mode for an order. openSendToPrinter
// routes multi-item orders into the multi-item modal internally, so passing the
// first item works for both single- and multi-item cases.
function reprintParts(orderId) {
  const order = typeof window.getOrder === 'function' ? window.getOrder(orderId) : null;
  if (!order || !Array.isArray(order.items) || order.items.length === 0) {
    alert('Cannot find order to reprint parts for.');
    return;
  }
  const item = order.items[0];
  const title = item.shortName || item.title || item.sku || '';
  openSendToPrinter(item.sku, title, order.id, 0, { reprintMode: true });
}

// Carrier-aware tracking URL. Mirrors _trackingUrlFor() in pirateship-browser.js
// so the Shipped tab can render the tracking number as a deep link without a
// round-trip. UPS labels start with "1Z"; USPS uses the 13-char "AA999999999AA"
// pattern. Anything else falls back to the USPS lookup, which 404s gracefully
// for unknown carriers.
function trackingUrlFor(trackingNumber) {
  if (!trackingNumber) return null;
  const tn = String(trackingNumber);
  if (/^1Z/.test(tn)) return `https://www.ups.com/track?tracknum=${encodeURIComponent(tn)}`;
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(tn)) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(tn)}`;
  return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(tn)}`;
}

// Reprint the saved Pirateship label PDF on the Rollo. The server stores PDFs
// at data/labels/<orderId>-<tracking>.pdf at purchase time; orders that shipped
// externally won't have one and the endpoint will 404. `skipConfirm` is for
// callers (e.g. printLabelAnyway) that already have their own prompt.
async function reprintLabel(orderId, trackingNumber, { skipConfirm = false } = {}) {
  // Unassigned: open the saved label PDF in a new tab — never reaches the Rollo.
  // Server-side /api/labels/reprint returns application/pdf for him.
  if (isRemoteNoPrintUser()) {
    if (!skipConfirm) {
      const tnLabel = trackingNumber ? ` (${trackingNumber})` : '';
      if (!confirm(`Open shipping label${tnLabel} as PDF in a new tab?`)) return;
    }
    await openPostAsPdfInNewTab(`${API_BASE}/api/labels/reprint`, { orderId, trackingNumber });
    return;
  }
  if (!skipConfirm) {
    const tnLabel = trackingNumber ? ` (${trackingNumber})` : '';
    if (!confirm(`Reprint shipping label${tnLabel} on the Rollo?`)) return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/labels/reprint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, trackingNumber })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert('Reprint failed: ' + (data.error || res.status));
      return;
    }
  } catch (e) {
    alert('Reprint failed: ' + e.message);
  }
}

// Bulk-reprint every selected order's saved label on the Rollo. The server
// merges all PDFs into a single multi-page job so the Rollo gets one print
// command for the whole batch. Per-order failures (missing PDF, missing
// tracking) are reported back in `results` and surfaced to the operator at
// the end so they know which ones still need manual handling.
async function bulkReprintLabels() {
  const ids = Array.from(selectedOrders);
  if (ids.length === 0) {
    alert('No orders selected.');
    return;
  }
  const allOrders = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || []), ...(state.orders.tiktok || [])];
  const orders = ids.map(id => allOrders.find(o => o.id === id)).filter(Boolean);
  if (orders.length === 0) { alert('Selected orders not found.'); return; }

  // Unassigned: open the merged label PDF in a new tab — never reaches the Rollo.
  // No reconciliation flow needed; the server resolves missing tracking
  // numbers from the ledger and sends back the merged PDF body directly.
  if (isRemoteNoPrintUser()) {
    if (!confirm(`Open ${orders.length} shipping label${orders.length === 1 ? '' : 's'} as a combined PDF in a new tab?`)) return;
    const btn = document.getElementById('bulk-reprint-labels');
    const originalLabel = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = `Opening ${orders.length}…`; }
    const ok = await openPostAsPdfInNewTab(`${API_BASE}/api/labels/reprint`, {
      orders: orders.map(o => ({ orderId: o.id, trackingNumber: o.trackingNumber || '' })),
    });
    if (btn) { btn.textContent = originalLabel || '🏷️ Reprint Labels'; btn.disabled = false; }
    if (ok) {
      selectedOrders.clear();
      updateBulkActionsUI();
      updateOrderSelectionUI();
    }
    return;
  }

  if (!confirm(`Reprint ${orders.length} shipping label${orders.length === 1 ? '' : 's'} as a single batch on the Rollo?`)) return;

  const btn = document.getElementById('bulk-reprint-labels');
  const originalLabel = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = `Reprinting ${orders.length}…`; }

  let data = {};
  try {
    const res = await fetch(`${API_BASE}/api/labels/reprint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orders: orders.map(o => ({ orderId: o.id, trackingNumber: o.trackingNumber || '' }))
      })
    });
    data = await res.json().catch(() => ({}));
    if (!res.ok && !data.results) {
      alert('Reprint failed: ' + (data.error || res.status));
      return;
    }
  } catch (e) {
    alert('Reprint failed: ' + e.message);
    return;
  } finally {
    if (btn) { btn.textContent = originalLabel || '🏷️ Reprint Labels'; btn.disabled = false; }
  }

  selectedOrders.clear();
  updateBulkActionsUI();
  updateOrderSelectionUI();

  const failures = [];
  for (const o of orders) {
    const r = (data.results || {})[o.id];
    if (!r || !r.ok) failures.push(`${o.customerName || o.id}: ${r?.error || 'unknown error'}`);
  }
  if (failures.length > 0) {
    const successCount = (data.count != null) ? data.count : (orders.length - failures.length);
    alert(`Reprinted ${successCount}/${orders.length} labels. Failed:\n\n${failures.join('\n')}`);
  }
}

// Reconciliation: the operator deliberately wants to print a label that the
// ledger refused to accept (existing tracking on the order). Same endpoint
// as reprintLabel — the PDF was saved at purchase time even when ledger
// rejected the write — but with a confirm-first prompt to make the override
// explicit.
async function printLabelAnyway(orderId, trackingNumber) {
  if (!trackingNumber) {
    alert('No tracking number available for this label.');
    return;
  }
  const action = isRemoteNoPrintUser()
    ? `Open label ${trackingNumber} as PDF in a new tab?`
    : `Print label ${trackingNumber} on the Rollo?`;
  if (!confirm(`${action} The ledger will not be updated — the existing tracking number on this order remains in place.`)) return;
  await reprintLabel(orderId, trackingNumber, { skipConfirm: true });
}

// Reconciliation: refund the just-purchased label (Pirateship side). The
// actual refund flow isn't built yet — this is a placeholder so the button
// has a clear extension point. When implemented, it should hit a backend
// endpoint that calls Pirateship's void/refund API and clears the orphaned
// PDF from data/labels/.
async function refundLabel(orderId, trackingNumber) {
  alert(`Refund flow not yet implemented.\n\nManual steps for now:\n  1. Go to ship.pirateship.com\n  2. Find label ${trackingNumber || '(unknown)'}\n  3. Request a refund through Pirateship\n  4. Delete data/labels/${orderId}-${trackingNumber || ''}.pdf on the server`);
}

// Toggle order selection
function toggleOrderSelection(orderId) {
  if (selectedOrders.has(orderId)) {
    selectedOrders.delete(orderId);
  } else {
    selectedOrders.add(orderId);
  }
  updateBulkActionsUI();
  updateOrderSelectionUI();
}

// Permanently delete an order (root/cofounder only). Triggers the type-to-
// confirm modal, then DELETEs through the ledger endpoint which also strips
// the row from state.orders. UI reads userCapabilities.isAdmin to decide
// whether to render the trash button — the server enforces the role check
// as well via the ADMIN_WRITE_PREFIXES gate on /api/ledger/.
async function deleteOrderFromCard(platform, orderId, customerName) {
  if (!platform || !orderId) return;
  const label = customerName ? `${platform}/${orderId} (${customerName})` : `${platform}/${orderId}`;
  if (!(await window.authGate.requirePassword('Delete order ' + label))) return;
  try {
    const url = `${API_BASE}/api/ledger/orders/${encodeURIComponent(platform)}/${encodeURIComponent(orderId)}`;
    const r = await fetch(url, { method: 'DELETE' });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      alert('Delete failed: ' + (d.error || r.status));
      return;
    }
    await fetchState();
    renderOrders();
  } catch (e) {
    alert('Delete failed: ' + e.message);
  }
}
window.deleteOrderFromCard = deleteOrderFromCard;

// Toggle star on order (mark as important)
async function toggleOrderStar(orderId) {
  try {
    const res = await fetch(`${API_BASE}/api/orders/${orderId}/star`, {
      method: 'POST'
    });
    if (res.ok) {
      // Find and toggle the star locally
      for (const platform of ['etsy', 'ebay', 'medusa']) {
        const order = (state.orders[platform] || []).find(o => o.id === orderId);
        if (order) {
          order.starred = !order.starred;
          break;
        }
      }
      renderOrders();
    }
  } catch (e) {
    console.error('Star toggle failed:', e);
  }
}

// Switch status tab
function switchStatusTab(status) {
  currentStatusTab = status;
  selectedOrders.clear();
  shippedVisibleCount = SHIPPED_PAGE_SIZE;

  // Update tab UI
  document.querySelectorAll('.status-tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.status === status);
  });

  renderOrders();
}

// Select/deselect all orders (for current tab)
function toggleSelectAll() {
  const allOrdersRaw = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  // Platform-shipped orders never count toward non-shipped tabs — same
  // trump as itemColumn(), so manual Etsy/eBay ships don't pollute New.
  const isShipped = (o) => o.state === 'shipped' || o.isShipped === true;
  let currentOrders;
  if (currentStatusTab === 'new') {
    currentOrders = allOrdersRaw.filter(o => !isShipped(o) && (!o.printStatus || o.printStatus === 'new'));
  } else if (currentStatusTab === 'in-progress') {
    currentOrders = allOrdersRaw.filter(o => !isShipped(o) && o.printStatus === 'in-progress');
  } else if (currentStatusTab === 'printed') {
    // Same gate as itemColumn(): keep slip-pending orders here even when the
    // platform / our own action has flipped them to shipped.
    currentOrders = allOrdersRaw.filter(o =>
      o.printStatus === 'printed' && (!isShipped(o) || slipPending(o))
    );
  } else {
    currentOrders = allOrdersRaw.filter(o =>
      (isShipped(o) || o.printStatus === 'shipped') && !slipPending(o)
    );
  }

  if (selectedOrders.size === currentOrders.length) {
    selectedOrders.clear();
  } else {
    currentOrders.forEach(o => selectedOrders.add(o.id));
  }
  updateBulkActionsUI();
  updateOrderSelectionUI();
}

// Send selected orders/items to printer.
// Builds a queue of items from the current selections and opens the print
// modal on the first one. The modal shows the queue in its header and lets
// the user step through. Each item only flips to 'in-progress' when its
// first plate is actually sent — that flip is fired from inside
// executeSendToPrinter() in send-to-printer.js.
async function sendToPrinter() {
  const allOrders = [
    ...(state.orders.etsy || []),
    ...(state.orders.ebay || []),
    ...(state.orders.medusa || []),
  ];
  // Queue is one entry per ORDER, not per item. The modal expands a
  // multi-item order into all its products inline, so a separate queue
  // step per item would just re-show the same page. The queue therefore
  // walks the operator through distinct orders. For each order we pick
  // a representative item (the first selected, or item 0) — the modal
  // uses it as the initial focus when opening multi-item view.
  const queue = [];
  const byOrder = new Map();   // orderId → { firstItemIndex, item }
  const noteOrder = (orderId, item, idx) => {
    if (!byOrder.has(orderId)) byOrder.set(orderId, { idx, item });
  };

  selectedOrders.forEach(orderId => {
    const o = allOrders.find(x => x.id === orderId);
    const first = o?.items?.[0];
    if (first) noteOrder(orderId, first, 0);
  });
  selectedItems.forEach(itemKey => {
    const [orderId, indexStr] = itemKey.split(':');
    const idx = parseInt(indexStr, 10);
    const o = allOrders.find(x => x.id === orderId);
    const it = o?.items?.[idx];
    if (it) noteOrder(orderId, it, idx);
  });

  for (const [orderId, { idx, item }] of byOrder.entries()) {
    queue.push({
      orderId,
      itemIndex: idx,
      sku: item.sku,
      productTitle: item.shortName || item.title || item.sku,
      started: false,
    });
  }

  if (queue.length === 0) {
    alert('No orders or items selected');
    return;
  }

  // Clear selections so the action visibly registered. Items will reappear
  // in In Progress one by one as the user actually sends each.
  selectedOrders.clear();
  selectedItems.clear();
  updateBulkActionsUI();
  renderOrders();

  // Pre-warm the client-side print-job cache for the rest of the queue so
  // navigating to subsequent items feels instant. Fire-and-forget.
  for (const q of queue) {
    if (isValidPrintJobCache(clientPrintJobs.get(q.sku))) continue;
    fetch(`${API_BASE}/api/print-jobs/${encodeURIComponent(q.sku)}`)
      .then(r => r.json())
      .then(data => { if (isValidPrintJobCache(data)) clientPrintJobs.set(q.sku, data); })
      .catch(() => {});
  }

  const first = queue[0];
  if (typeof openSendToPrinter === 'function') {
    openSendToPrinter(first.sku, first.productTitle, first.orderId, first.itemIndex,
                      { queue, index: 0 });
  }
}

// Open packing slips for currently-selected orders/items (In Progress tab).
// Combined PDF for all users — preview-only, never enqueues to the Brother.
function openPackingSlipsForSelection() {
  const ids = new Set(selectedOrders);
  selectedItems.forEach(key => ids.add(key.split(':')[0]));
  if (ids.size === 0) {
    alert('Select at least one order first.');
    return;
  }
  const url = `${API_BASE}/api/packing-slips?orderIds=${[...ids].map(encodeURIComponent).join(',')}&format=pdf`;
  window.open(url, '_blank');
}

// Send packing slip(s) for currently-selected orders to Brother @ PrintPi.
// Bypasses the once-per-order claim used by firePackingSlipPrint, so this
// endpoint works as both the New-tab "Print Packing Slips" trigger and the
// Printed-tab reprint trigger without any status side-effects.
// `btnId` is the DOM id of the button that fired the action so we can show
// progress/feedback on the right button when both bars are present.
// Returns true if the slip(s) were accepted by the server, false otherwise —
// callers chain on this (the New-tab handler advances to in-progress on true).
async function reprintPackingSlipsForSelection(btnId = 'bulk-reprint-slip') {
  const ids = new Set(selectedOrders);
  selectedItems.forEach(key => ids.add(key.split(':')[0]));
  if (ids.size === 0) {
    alert('Select at least one order first.');
    return false;
  }
  const btn = document.getElementById(btnId);
  const originalLabel = btn ? btn.textContent : '';
  // Unassigned: open the combined slip PDF in a new tab — never reaches the
  // Brother on the configured relay. Synchronous window.open from the click handler
  // dodges the popup blocker.
  if (isRemoteNoPrintUser()) {
    const url = `${API_BASE}/api/packing-slips?orderIds=${[...ids].map(encodeURIComponent).join(',')}&format=pdf`;
    const win = window.open(url, '_blank');
    if (!win) {
      alert('Popup blocked — allow popups for this site to view PDFs.');
      return false;
    }
    if (btn) btn.textContent = `↗ Opened ${ids.size} slip${ids.size === 1 ? '' : 's'}`;
    setTimeout(() => { if (btn) btn.textContent = originalLabel; }, 2500);
    return true;
  }
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Sending…'; }
  try {
    const res = await fetch(`${API_BASE}/api/orders/reprint-packing-slip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderIds: [...ids] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (btn) btn.textContent = `✓ Sent ${data.count} slip${data.count === 1 ? '' : 's'}`;
    setTimeout(() => { if (btn) btn.textContent = originalLabel; }, 2500);
    return true;
  } catch (e) {
    alert(`Reprint failed: ${e.message}`);
    if (btn) btn.textContent = originalLabel;
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// New-tab variant: print the packing slip AND move the selected orders into
// In Progress. Slip-first so the orders stay in New if the slip fails
// (printer offline, etc.) and the operator can retry without recovering from
// a half-moved state. The status update preserves item-level selections so
// "Print slips for these 3 items" behaves the same way Send-to-Printer would.
async function printSlipsAndMoveToInProgress() {
  // Snapshot before the slip call clears focus — we still need the IDs to
  // hand to the status endpoint.
  const orderIds = Array.from(selectedOrders);
  const itemSelections = {};
  selectedItems.forEach(key => {
    const [id, idxStr] = key.split(':');
    if (!itemSelections[id]) itemSelections[id] = [];
    itemSelections[id].push(parseInt(idxStr, 10));
  });
  if (orderIds.length === 0 && Object.keys(itemSelections).length === 0) {
    alert('Select at least one order first.');
    return;
  }

  const ok = await reprintPackingSlipsForSelection('bulk-print-slips-new');
  if (!ok) return;

  try {
    const res = await fetch(`${API_BASE}/api/orders/print-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderIds, itemSelections, printStatus: 'in-progress' }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    selectedOrders.clear();
    selectedItems.clear();
    await fetchState();
    renderOrders();
  } catch (e) {
    alert(`Slip printed, but moving to In Progress failed: ${e.message}`);
  }
}

// Return selected orders/items to New (removes from in-progress)
async function returnToNew() {
  // Collect full order selections
  const fullOrderIds = Array.from(selectedOrders);

  // Collect item-level selections grouped by order
  const itemSelections = {};
  selectedItems.forEach(itemKey => {
    const [orderId, indexStr] = itemKey.split(':');
    const index = parseInt(indexStr);
    if (!itemSelections[orderId]) itemSelections[orderId] = [];
    itemSelections[orderId].push(index);
  });

  if (fullOrderIds.length === 0 && Object.keys(itemSelections).length === 0) {
    alert('No orders or items selected');
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/orders/return-to-new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderIds: fullOrderIds,
        itemSelections: itemSelections
      })
    });

    if (!res.ok) throw new Error('Failed to return to new');

    await fetchState();
    selectedOrders.clear();
    selectedItems.clear();
    renderOrders();
  } catch (e) {
    console.error('Return to new failed:', e);
    alert('Failed to return to new: ' + e.message);
  }
}

// Mark orders as shipped (moves to shipped)
async function markAsShipped(orderIds) {
  const ids = Array.from(orderIds);
  if (ids.length === 0) {
    alert('No orders selected');
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/orders/print-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderIds: ids, printStatus: 'shipped' })
    });

    if (!res.ok) throw new Error('Failed to update print status');

    await fetchState();
    selectedOrders.clear();
    renderOrders();
  } catch (e) {
    console.error('Mark as shipped failed:', e);
    alert('Failed to mark as shipped: ' + e.message);
  }
}

// Update bulk actions bar UI
function updateBulkActionsUI() {
  const bulkBarNew = document.getElementById('bulk-actions-new');
  const bulkBarInProgress = document.getElementById('bulk-actions-in-progress');
  const bulkBarPrinted = document.getElementById('bulk-actions-printed');
  const bulkBarShipped = document.getElementById('bulk-actions-shipped');
  const countEl = document.getElementById('selected-count');
  const countElInProgress = document.getElementById('selected-count-in-progress');
  const countElPrinted = document.getElementById('selected-count-printed');
  const countElShipped = document.getElementById('selected-count-shipped');
  const ratesBtn = document.getElementById('bulk-get-rates-printed');
  const sendToPrinterBtn = document.getElementById('bulk-send-to-printer');
  const printSlipsNewBtn = document.getElementById('bulk-print-slips-new');
  const returnToNewBtn = document.getElementById('bulk-return-to-new');
  const markPrintedBtn = document.getElementById('bulk-mark-printed');
  const printSlipsBtn = document.getElementById('bulk-print-slips');
  const returnToProgressBtn = document.getElementById('bulk-return-to-progress');
  const reprintSlipBtn = document.getElementById('bulk-reprint-slip');
  const reprintSlipShippedBtn = document.getElementById('bulk-reprint-slip-shipped');
  const reprintLabelsBtn = document.getElementById('bulk-reprint-labels');
  const selectAllCheckbox = document.getElementById('select-all-orders');
  const selectAllInProgressCheckbox = document.getElementById('select-all-in-progress');
  const selectAllShippedCheckbox = document.getElementById('select-all-shipped');

  const count = selectedOrders.size + selectedItems.size;
  const hasOrders = document.getElementById('orders-list')?.children.length > 0;

  // Show/hide bulk action bars based on current tab
  if (bulkBarNew) {
    bulkBarNew.style.display = (currentStatusTab === 'new' && (count > 0 || hasOrders)) ? 'flex' : 'none';
  }
  if (bulkBarInProgress) {
    bulkBarInProgress.style.display = (currentStatusTab === 'in-progress' && (count > 0 || hasOrders)) ? 'flex' : 'none';
  }
  if (bulkBarPrinted) {
    bulkBarPrinted.style.display = (currentStatusTab === 'printed' && (count > 0 || hasOrders)) ? 'flex' : 'none';
  }
  if (bulkBarShipped) {
    bulkBarShipped.style.display = (currentStatusTab === 'shipped' && (count > 0 || hasOrders)) ? 'flex' : 'none';
  }

  if (countEl) countEl.textContent = count;
  if (countElInProgress) countElInProgress.textContent = count;
  if (countElPrinted) countElPrinted.textContent = count;
  if (countElShipped) countElShipped.textContent = count;
  if (ratesBtn) ratesBtn.disabled = count === 0;
  if (sendToPrinterBtn) sendToPrinterBtn.disabled = count === 0;
  if (printSlipsNewBtn) printSlipsNewBtn.disabled = count === 0;
  if (returnToNewBtn) returnToNewBtn.disabled = count === 0;
  if (markPrintedBtn) markPrintedBtn.disabled = count === 0;
  if (printSlipsBtn) printSlipsBtn.disabled = count === 0;
  if (returnToProgressBtn) returnToProgressBtn.disabled = count === 0;
  if (reprintSlipBtn) reprintSlipBtn.disabled = count === 0;
  if (reprintSlipShippedBtn) reprintSlipShippedBtn.disabled = count === 0;
  if (reprintLabelsBtn) reprintLabelsBtn.disabled = count === 0;

  // Update select all checkbox state for current tab. Same platform-shipped
  // trump as toggleSelectAll/itemColumn — keeps the count consistent.
  const allOrdersRaw = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  const isShipped = (o) => o.state === 'shipped' || o.isShipped === true;
  let currentOrders;
  if (currentStatusTab === 'new') {
    currentOrders = allOrdersRaw.filter(o => !isShipped(o) && (!o.printStatus || o.printStatus === 'new'));
  } else if (currentStatusTab === 'in-progress') {
    currentOrders = allOrdersRaw.filter(o => !isShipped(o) && o.printStatus === 'in-progress');
  } else if (currentStatusTab === 'printed') {
    // Same gate as itemColumn(): include shipped-but-slip-pending here.
    currentOrders = allOrdersRaw.filter(o =>
      o.printStatus === 'printed' && (!isShipped(o) || slipPending(o))
    );
  } else if (currentStatusTab === 'cancelled') {
    currentOrders = allOrdersRaw.filter(o => !isShipped(o) && o.printStatus === 'cancelled');
  } else {
    currentOrders = allOrdersRaw.filter(o =>
      (isShipped(o) || o.printStatus === 'shipped') && !slipPending(o)
    );
  }

  const checkbox = currentStatusTab === 'new' ? selectAllCheckbox
    : currentStatusTab === 'shipped' ? selectAllShippedCheckbox
    : selectAllInProgressCheckbox;
  if (checkbox) {
    checkbox.checked = currentOrders.length > 0 && selectedOrders.size === currentOrders.length;
    checkbox.indeterminate = selectedOrders.size > 0 && selectedOrders.size < currentOrders.length;
  }
}

// Update order card selection UI
function updateOrderSelectionUI() {
  document.querySelectorAll('.order-card').forEach(card => {
    const orderId = card.dataset.orderId;
    const isFullySelected = selectedOrders.has(orderId);

    // Check if any items from this order are individually selected
    let hasItemSelections = false;
    selectedItems.forEach(itemKey => {
      if (itemKey.startsWith(orderId + ':')) hasItemSelections = true;
    });

    // Full order selected = orange glow
    card.classList.toggle('selected', isFullySelected);
    // Partial (item) selection = different style
    card.classList.toggle('partial-selected', hasItemSelections && !isFullySelected);

    // Update individual item highlights
    card.querySelectorAll('.order-item').forEach((itemEl, index) => {
      const itemKey = `${orderId}:${index}`;
      const isItemSelected = selectedItems.has(itemKey) || isFullySelected;
      itemEl.classList.toggle('item-selected', isItemSelected);
    });
  });
}

// ----- Rates modal (per-row package + serial fetch + purchase) ----------
//
// State machine:
//   phase = 'select'     — pick per-row packages, Get Rates next
//   phase = 'fetching'   — sequential rate-fetch in progress; controls locked
//   phase = 'fetched'    — all rows resolved; Purchase enabled for any row
//                          that came back with a rate (skipped on error rows)
//   phase = 'purchasing' — sequential purchase in progress; controls locked
//   phase = 'purchased'  — terminal; rows show tracking number / label link
let ratesModalState = null;

// Background-task chip: when the operator closes the rates modal mid-run,
// state is kept alive and a chip in the top-right surfaces progress.
// Clicking the chip re-mounts the modal. One backgroundable task at a time
// (enforced in getRates below) — matches the single-lane Puppeteer queue
// on the server.
let backgroundTask = null;

function getRates(orderIds) {
  const ids = Array.from(orderIds);
  if (ids.length === 0) { alert('No orders selected'); return; }

  // Refuse to start a new rates task while one is still running in the
  // background — the existing chip would be silently overwritten.
  if (backgroundTask && ratesModalState && (ratesModalState.phase === 'fetching' || ratesModalState.phase === 'purchasing')) {
    alert('A shipping task is already running. Click the chip in the top-right to view it.');
    return;
  }

  const allOrders = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || []), ...(state.orders.tiktok || [])];
  const orders = ids.map(id => allOrders.find(o => o.id === id)).filter(Boolean);
  if (orders.length === 0) { alert('Selected orders not found'); return; }

  ratesModalState = {
    phase: 'select',
    rows: orders.map(o => ({
      order: o,
      // Default to whatever the order already has, except 'suggested' which
      // means "not yet picked" in our package model. For single-item orders
      // with no explicit pick, fall back to the per-product remembered size.
      packageSize: (o.packageSize && o.packageSize !== 'suggested')
        ? o.packageSize
        : suggestedPackageForOrder(o),
      status: 'idle',
      rate: null,
      error: null,
    })),
  };
  renderRatesModal();
}

function renderRatesModal() {
  const existing = document.getElementById('rates-modal');
  if (existing) existing.remove();

  const pkgOptions = config.packageSizes
    .filter(p => p.id !== 'suggested')
    .map(p => `<option value="${p.id}">${p.label}</option>`).join('');

  const rows = ratesModalState.rows.map(row => {
    const o = row.order;
    const titleBits = o.summary || o.items?.[0]?.title || 'Order';
    const dest = [o.shippingAddress?.city, o.shippingAddress?.state, o.shippingAddress?.zip].filter(Boolean).join(' ');
    const platform = (o.platform || '').toUpperCase();
    return `
      <tr data-id="${o.id}">
        <td class="rates-cell-order">
          <div class="rates-order-title">${escapeHtml(titleBits)}</div>
          <div class="rates-order-meta">${platform} · ${escapeHtml(o.customerName || '')}${dest ? ' · ' + escapeHtml(dest) : ''}</div>
        </td>
        <td class="rates-cell-pkg">
          <select class="rates-row-pkg" data-id="${o.id}">
            <option value="">-- Select --</option>
            ${pkgOptions}
          </select>
        </td>
        <td class="rates-cell-status"><span class="rates-status rates-status-idle">—</span></td>
        <td class="rates-cell-rate">—</td>
      </tr>
    `;
  }).join('');

  const modal = document.createElement('div');
  modal.id = 'rates-modal';
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal-content rates-modal-v2">
      <div class="modal-header">
        <h3>Shipping Rates</h3>
        <button class="modal-close" onclick="closeRatesModal()">✕</button>
      </div>
      <div class="modal-body">
        <div class="rates-modal-toolbar">
          <label for="rates-bulk-pkg">Set all packages:</label>
          <select id="rates-bulk-pkg">
            <option value="">-- Select --</option>
            ${pkgOptions}
          </select>
          <button id="rates-bulk-apply" class="btn btn-secondary">Apply to All</button>
        </div>
        <table class="rates-table">
          <thead>
            <tr><th>Order</th><th>Package</th><th>Status</th><th>Rate</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="modal-footer">
        <button class="btn" onclick="closeRatesModal()">Close</button>
        <button id="rates-fetch-btn" class="btn btn-primary">Get Rates</button>
        <button id="rates-purchase-btn" class="btn btn-primary" disabled>Purchase</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  // Restore per-row package selections from state.
  for (const row of ratesModalState.rows) {
    const sel = modal.querySelector(`.rates-row-pkg[data-id="${row.order.id}"]`);
    if (sel && row.packageSize) sel.value = row.packageSize;
  }

  // Wire row selects.
  modal.querySelectorAll('.rates-row-pkg').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const id = e.target.getAttribute('data-id');
      const row = ratesModalState.rows.find(r => r.order.id === id);
      if (row) row.packageSize = e.target.value;
      updateRatesModalControls();
    });
  });

  // "Apply to All" — sets every row's package and updates the visible select.
  modal.querySelector('#rates-bulk-apply').addEventListener('click', () => {
    const v = modal.querySelector('#rates-bulk-pkg').value;
    if (!v) { alert('Pick a package first'); return; }
    for (const row of ratesModalState.rows) row.packageSize = v;
    modal.querySelectorAll('.rates-row-pkg').forEach(s => { s.value = v; });
    updateRatesModalControls();
  });

  // Get Rates: persist any changed packages, then fetch serially.
  modal.querySelector('#rates-fetch-btn').addEventListener('click', () => {
    runRateFetches();
  });

  // Purchase: confirm with the operator (real money), then run serially.
  modal.querySelector('#rates-purchase-btn').addEventListener('click', () => {
    const buyable = ratesModalState.rows.filter(r => r.status === 'success');
    if (buyable.length === 0) return;
    const totalCents = buyable.reduce((acc, r) => {
      const p = r.rate?.totalPrice || r.rate?.selected?.discountPrice || r.rate?.rates?.[0]?.price;
      return acc + Math.round(parseFloat(p || 0) * 100);
    }, 0);
    const total = (totalCents / 100).toFixed(2);
    const ok = confirm(`Purchase ${buyable.length} label${buyable.length === 1 ? '' : 's'} for $${total}?\n\nThis will charge your Pirateship account.`);
    if (!ok) return;
    runPurchase();
  });

  updateRatesModalControls();
}

function updateRatesModalControls() {
  if (!ratesModalState) return;
  // Keep the background chip in sync on every phase change, even if the
  // modal isn't currently mounted.
  updateBackgroundTaskChip();
  const modal = document.getElementById('rates-modal');
  if (!modal) return;
  const fetchBtn = modal.querySelector('#rates-fetch-btn');
  const purchaseBtn = modal.querySelector('#rates-purchase-btn');
  const allHavePkg = ratesModalState.rows.every(r => !!r.packageSize);
  const lockEditing = (locked) => {
    modal.querySelectorAll('.rates-row-pkg, #rates-bulk-pkg, #rates-bulk-apply').forEach(el => { el.disabled = locked; });
  };

  switch (ratesModalState.phase) {
    case 'select':
      fetchBtn.disabled = !allHavePkg;
      fetchBtn.textContent = 'Get Rates';
      purchaseBtn.disabled = true;
      lockEditing(false);
      break;
    case 'fetching':
      fetchBtn.disabled = true;
      fetchBtn.textContent = 'Fetching…';
      purchaseBtn.disabled = true;
      lockEditing(true);
      break;
    case 'fetched': {
      fetchBtn.disabled = false;
      fetchBtn.textContent = 'Re-fetch Rates';
      const buyable = ratesModalState.rows.some(r => r.status === 'success');
      purchaseBtn.disabled = !buyable;
      lockEditing(false);
      break;
    }
    case 'purchasing':
      fetchBtn.disabled = true;
      fetchBtn.textContent = 'Re-fetch Rates';
      purchaseBtn.disabled = true;
      purchaseBtn.textContent = 'Purchasing…';
      lockEditing(true);
      break;
    case 'purchased':
      fetchBtn.disabled = true;
      fetchBtn.textContent = 'Re-fetch Rates';
      purchaseBtn.disabled = true;
      purchaseBtn.textContent = 'Purchased';
      lockEditing(true);
      break;
  }
}

function updateRatesModalRow(orderId) {
  // Refresh the chip on every row change so the operator sees progress
  // even with the modal closed.
  updateBackgroundTaskChip();
  const modal = document.getElementById('rates-modal');
  if (!modal) return;
  const row = ratesModalState.rows.find(r => r.order.id === orderId);
  if (!row) return;
  const tr = modal.querySelector(`tr[data-id="${orderId}"]`);
  if (!tr) return;
  const statusCell = tr.querySelector('.rates-cell-status');
  const rateCell = tr.querySelector('.rates-cell-rate');

  if (row.status === 'idle') {
    statusCell.innerHTML = '<span class="rates-status rates-status-idle">—</span>';
    rateCell.innerHTML = '—';
  } else if (row.status === 'loading') {
    statusCell.innerHTML = '<span class="rates-status rates-status-loading"><span class="rates-spinner"></span> Fetching…</span>';
    rateCell.innerHTML = '—';
  } else if (row.status === 'success') {
    const r = row.rate;
    const sel = r.selected || (r.rates && r.rates[0]) || null;
    const carrier = sel?.carrier || '';
    const service = sel?.service || 'Shipping';
    const price = r.totalPrice || sel?.price || sel?.discountPrice || '?';
    const retail = r.retailPrice;
    const delivery = sel?.deliveryDate || '';
    statusCell.innerHTML = '<span class="rates-status rates-status-success">✓ Done</span>';
    rateCell.innerHTML = `
      <div class="rates-result">
        <div class="rates-result-price">$${escapeHtml(String(price))}${retail ? ` <span class="rates-retail">$${escapeHtml(retail)} retail</span>` : ''}</div>
        <div class="rates-result-service">${escapeHtml([carrier, service].filter(Boolean).join(' '))}</div>
        ${delivery ? `<div class="rates-result-delivery">${escapeHtml(delivery)}</div>` : ''}
      </div>`;
  } else if (row.status === 'error') {
    statusCell.innerHTML = '<span class="rates-status rates-status-error">⚠ Error</span>';
    rateCell.innerHTML = `<div class="rates-error-msg">${escapeHtml(row.error || 'Unknown error')}</div>`;
  } else if (row.status === 'purchasing') {
    statusCell.innerHTML = '<span class="rates-status rates-status-loading"><span class="rates-spinner"></span> Buying…</span>';
  } else if (row.status === 'purchased') {
    const p = row.purchase || {};
    const tn = escapeHtml(p.trackingNumber || '');
    const link = p.labelUrl ? `<a href="${escapeHtml(p.labelUrl)}" target="_blank" rel="noopener">PDF</a>` : '';
    statusCell.innerHTML = '<span class="rates-status rates-status-success">✓ Bought</span>';
    rateCell.innerHTML = `
      <div class="rates-result">
        <div class="rates-result-price">$${escapeHtml(String(p.totalPrice || row.rate?.totalPrice || ''))}</div>
        <div class="rates-result-tracking">${tn}${link ? ' · ' + link : ''}</div>
        ${p.medusaFulfillError ? `<div class="rates-error-msg">Medusa sync failed: ${escapeHtml(p.medusaFulfillError)}</div>` : ''}
      </div>`;
  } else if (row.status === 'purchase-error') {
    statusCell.innerHTML = '<span class="rates-status rates-status-error">⚠ Buy failed</span>';
    rateCell.innerHTML = `<div class="rates-error-msg">${escapeHtml(row.error || 'Unknown error')}</div>`;
  } else if (row.status === 'purchase-warn') {
    const p = row.purchase || {};
    const tn = (p.trackingNumber || '').replace(/[^A-Za-z0-9]/g, '');
    const tnUrl = trackingUrlFor(tn);
    const tnLink = tn
      ? (tnUrl
          ? `<a href="${tnUrl}" target="_blank" rel="noopener">${tn}</a>`
          : tn)
      : '';
    const existing = (p.existingTracking || '').replace(/[^A-Za-z0-9]/g, '');
    const labelUrlLink = p.labelUrl ? ` · <a href="${escapeHtml(p.labelUrl)}" target="_blank" rel="noopener">PDF</a>` : '';
    statusCell.innerHTML = '<span class="rates-status rates-status-warn">⚠ Reconcile</span>';
    rateCell.innerHTML = `
      <div class="rates-result rates-result-warn">
        <div class="rates-warn-msg">${escapeHtml(row.error || '')}</div>
        ${tn ? `<div class="rates-result-tracking">New: ${tnLink}${labelUrlLink}</div>` : ''}
        ${existing ? `<div class="rates-result-tracking rates-tracking-existing">Existing: ${existing}</div>` : ''}
        <div class="rates-warn-actions">
          <button class="btn btn-sm btn-reprint" onclick="printLabelAnyway('${row.order.id}', '${tn}')">🖨️ Print Label Anyway</button>
          <button class="btn btn-sm btn-refund" onclick="refundLabel('${row.order.id}', '${tn}')">💸 Refund Label</button>
        </div>
      </div>`;
  }
}

async function runRateFetches() {
  if (!ratesModalState) return;
  ratesModalState.phase = 'fetching';
  // Reset all rows to idle before re-running, in case this is a re-fetch.
  for (const row of ratesModalState.rows) { row.status = 'idle'; row.rate = null; row.error = null; updateRatesModalRow(row.order.id); }
  updateRatesModalControls();

  for (const row of ratesModalState.rows) {
    // Persist the package selection if it differs from what the server has.
    if (row.packageSize && row.packageSize !== row.order.packageSize) {
      try { await updateOrderPackage(row.order.id, row.packageSize); } catch (_) {}
      row.order.packageSize = row.packageSize;
    }
    row.status = 'loading';
    updateRatesModalRow(row.order.id);

    try {
      const res = await fetch(`${API_BASE}/api/rates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderIds: [row.order.id] }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      const result = (data.rates || {})[row.order.id];
      if (!result || result.error) {
        row.status = 'error';
        row.error = result?.error || 'No rate returned';
      } else {
        row.status = 'success';
        row.rate = result;
      }
    } catch (e) {
      row.status = 'error';
      row.error = e.message;
    }
    updateRatesModalRow(row.order.id);
  }

  ratesModalState.phase = 'fetched';
  updateRatesModalControls();
}

// Drive the purchase: only rows in `success` state are eligible. Server
// processes the request serially under the hood, but we update each row's
// state from the response so the UI reflects per-row outcomes. This is
// fire-once-and-wait — the existing endpoint returns after all are done.
async function runPurchase() {
  if (!ratesModalState) return;
  const buyable = ratesModalState.rows.filter(r => r.status === 'success');
  if (buyable.length === 0) return;

  ratesModalState.phase = 'purchasing';
  for (const row of buyable) {
    row.status = 'purchasing';
    updateRatesModalRow(row.order.id);
  }
  updateRatesModalControls();

  try {
    const res = await fetch(`${API_BASE}/api/labels/purchase`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderIds: buyable.map(r => r.order.id) }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    for (const row of buyable) {
      const r = (data.results || {})[row.order.id];
      if (r && r.ok) {
        row.status = 'purchased';
        row.purchase = r;
      } else if (r?.needsReconciliation) {
        // Pirateship charged us but the ledger refused. Show as a warning
        // (not a hard error) with print-anyway / refund recovery actions.
        row.status = 'purchase-warn';
        row.error = r.error || 'Reconciliation needed';
        row.purchase = r;
      } else {
        row.status = 'purchase-error';
        row.error = r?.error || 'Unknown error';
      }
      updateRatesModalRow(row.order.id);
    }
  } catch (e) {
    // Network-level failure — every in-flight row turns into an error.
    for (const row of buyable) {
      if (row.status === 'purchasing') {
        row.status = 'purchase-error';
        row.error = e.message;
        updateRatesModalRow(row.order.id);
      }
    }
  }

  // Refresh the orders list in the background so cards reflect the new
  // shipped state on close. Safe to fire-and-forget.
  fetchState().then(() => renderOrders()).catch(() => {});

  ratesModalState.phase = 'purchased';
  updateRatesModalControls();
}

function closeRatesModal() {
  const modal = document.getElementById('rates-modal');
  if (modal) modal.remove();
  // If the run is still in flight, keep state alive and surface a chip
  // in the top-right. The runRateFetches / runPurchase loops continue
  // updating ratesModalState — clicking the chip re-mounts the modal.
  if (ratesModalState && (ratesModalState.phase === 'fetching' || ratesModalState.phase === 'purchasing')) {
    showBackgroundTask({ kind: 'rates', onClick: reopenRatesModal });
    return;
  }
  ratesModalState = null;
  hideBackgroundTask();
}

function reopenRatesModal() {
  if (!ratesModalState) { hideBackgroundTask(); return; }
  renderRatesModal();
  hideBackgroundTask();
}

function showBackgroundTask({ kind, onClick }) {
  backgroundTask = { kind, onClick };
  let chip = document.getElementById('bg-task-chip');
  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'bg-task-chip';
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    document.body.appendChild(chip);
    document.body.classList.add('has-bg-task');
  }
  chip.onclick = (e) => {
    // The dismiss X is only present once the task has finished — clicking
    // it should not re-open the modal.
    if (e.target.closest('.bg-task-chip-close')) return;
    backgroundTask?.onClick?.();
  };
  chip.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); backgroundTask?.onClick?.(); }
  };
  updateBackgroundTaskChip();
}

function updateBackgroundTaskChip() {
  const chip = document.getElementById('bg-task-chip');
  if (!chip) return;
  if (!ratesModalState || backgroundTask?.kind !== 'rates') return;

  const phase = ratesModalState.phase;
  let title = 'Background task';
  let progress = '';
  let done = false;
  let success = true;

  if (phase === 'fetching') {
    const total = ratesModalState.rows.length;
    const completed = ratesModalState.rows.filter(r => r.status === 'success' || r.status === 'error').length;
    title = 'Getting shipping rates';
    progress = `${completed} of ${total}`;
  } else if (phase === 'purchasing') {
    const buyable = ratesModalState.rows.filter(r => ['purchasing','purchased','purchase-error','purchase-warn'].includes(r.status));
    const completed = buyable.filter(r => r.status !== 'purchasing').length;
    title = 'Purchasing labels';
    progress = `${completed} of ${buyable.length}`;
  } else if (phase === 'fetched' || phase === 'purchased') {
    done = true;
    const errors = ratesModalState.rows.filter(r => ['error','purchase-error','purchase-warn'].includes(r.status)).length;
    success = errors === 0;
    title = phase === 'purchased'
      ? (success ? 'Labels purchased' : `Labels purchased (${errors} issue${errors === 1 ? '' : 's'})`)
      : (success ? 'Rates ready' : `Rates ready (${errors} error${errors === 1 ? '' : 's'})`);
    progress = 'Click to view';
  }

  const variant = done ? (success ? 'bg-task-chip--done' : 'bg-task-chip--warn') : 'bg-task-chip--running';
  chip.className = `bg-task-chip ${variant}`;
  chip.innerHTML = `
    <div class="bg-task-chip-icon">${done ? (success ? '✓' : '⚠') : '<span class="bg-task-spinner"></span>'}</div>
    <div class="bg-task-chip-body">
      <div class="bg-task-chip-title">${escapeHtml(title)}</div>
      ${progress ? `<div class="bg-task-chip-progress">${escapeHtml(progress)}</div>` : ''}
    </div>
    ${done ? '<button class="bg-task-chip-close" aria-label="Dismiss">×</button>' : ''}
  `;
  if (done) {
    const close = chip.querySelector('.bg-task-chip-close');
    if (close) close.addEventListener('click', (e) => { e.stopPropagation(); dismissBackgroundTask(); });
  }
}

function dismissBackgroundTask() {
  ratesModalState = null;
  hideBackgroundTask();
}

function hideBackgroundTask() {
  const chip = document.getElementById('bg-task-chip');
  if (chip) chip.remove();
  document.body.classList.remove('has-bg-task');
  backgroundTask = null;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Populate package size dropdowns
function populatePackageDropdowns() {
  const selects = document.querySelectorAll('#bulk-package-size, .order-package-select, .rates-row-pkg');
  selects.forEach(select => {
    // Keep current selection if any
    const currentValue = select.value;

    // Clear and rebuild options
    select.innerHTML = '<option value="">-- Select --</option>';

    config.packageSizes.forEach(pkg => {
      const option = document.createElement('option');
      option.value = pkg.id;
      option.textContent = pkg.label;
      select.appendChild(option);
    });

    // Restore selection
    if (currentValue) select.value = currentValue;
  });
}

// Refresh current page
function refreshCurrentPage() {
  const path = window.location.pathname;
  if (path === '/' || path === '/index.html') {
    renderDashboard();
  } else if (path === '/orders.html') {
    renderOrders();
  } else if (path === '/inventory.html') {
    renderInventory();
  }
}

// Render dashboard stats
function renderDashboard() {
  const allOrders = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  const activeOrders = allOrders.filter(o => o.state !== 'shipped' && o.state !== 'cancelled');

  const statWaiting = allOrders.filter(o => o.state === 'waiting').length;
  const statActive = allOrders.filter(o => o.state === 'active').length;

  const totalEl = document.getElementById('stat-total');
  const waitingEl = document.getElementById('stat-waiting');
  const activeEl = document.getElementById('stat-active');
  const inventoryEl = document.getElementById('stat-inventory');

  if (totalEl) totalEl.textContent = activeOrders.length;
  if (waitingEl) waitingEl.textContent = statWaiting;
  if (activeEl) activeEl.textContent = statActive;
  if (inventoryEl) inventoryEl.textContent = state.inventory.length;

  updateLastSync();
}

// Most-recent-first ordering for the shipped/cancelled tabs. Shipped orders
// carry a real shippedAt; cancelled orders only have createdAt to fall back
// on. Missing values sort to the bottom.
function orderRecencyTs(order) {
  const raw = order.shippedAt || order.createdAt || order.shipByDate || 0;
  if (typeof raw === 'number') return raw;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

// Stats panel renderer — totals + days-left chart synchronously, color chart
// async (fans out /api/print-jobs/:sku for any SKU not already in the
// in-memory cache).
function renderStatsPanel(newOrders) {
  // Totals
  const totalOrders = newOrders.length;
  const totalItems = newOrders.reduce((sum, o) => sum + (o.items?.length || 0), 0);
  const totalOrdersEl = document.getElementById('stats-total-orders');
  const totalItemsEl = document.getElementById('stats-total-items');
  const totalTodayEl = document.getElementById('stats-total-today');
  if (totalOrdersEl) totalOrdersEl.textContent = totalOrders;
  if (totalItemsEl) totalItemsEl.textContent = totalItems;
  // dailyNewOrders comes from /api/state — count of first-seen orders since
  // local midnight, accumulated across syncs and reset by the server.
  if (totalTodayEl) totalTodayEl.textContent = state.dailyNewOrders ?? 0;

  renderDaysLeftChart(newOrders);
  renderColorsChart(newOrders);
}

// Bin orders by integer days until ship-by. Negative days collapse into a
// single "Late" bucket on the left; orders without a ship-by go into a
// "—" bucket on the right.
function renderDaysLeftChart(orders) {
  const container = document.getElementById('stats-days-bars');
  if (!container) return;

  const todayMid = new Date();
  todayMid.setHours(0, 0, 0, 0);

  const buckets = new Map(); // key (number or 'late' or 'none') → count
  for (const o of orders) {
    if (!o.shipByDate) {
      buckets.set('none', (buckets.get('none') || 0) + 1);
      continue;
    }
    const d = new Date(o.shipByDate);
    d.setHours(0, 0, 0, 0);
    const days = Math.round((d - todayMid) / 86400000);
    const key = days < 0 ? 'late' : days;
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }

  // Order: late first, then 0..maxDay, then none
  const numericKeys = [...buckets.keys()].filter(k => typeof k === 'number').sort((a, b) => a - b);
  const ordered = [];
  if (buckets.has('late')) ordered.push({ key: 'late', label: 'Late', count: buckets.get('late') });
  for (const k of numericKeys) {
    const label = k === 0 ? 'Today' : (k === 1 ? '1d' : `${k}d`);
    ordered.push({ key: k, label, count: buckets.get(k) });
  }
  if (buckets.has('none')) ordered.push({ key: 'none', label: '—', count: buckets.get('none') });

  if (ordered.length === 0) {
    container.innerHTML = '<div class="stats-empty">No orders</div>';
    return;
  }

  const max = Math.max(...ordered.map(b => b.count));
  container.innerHTML = ordered.map(b => {
    const pct = max > 0 ? (b.count / max) * 100 : 0;
    const cls = b.key === 'late' ? 'bar-late' : (b.key === 'none' ? 'bar-none' : daysBarClass(b.key));
    return `
      <div class="stats-bar-col">
        <div class="stats-bar-count">${b.count}</div>
        <div class="stats-bar-track">
          <div class="stats-bar-fill ${cls}" style="height:${pct}%"></div>
        </div>
        <div class="stats-bar-label">${b.label}</div>
      </div>
    `;
  }).join('');
}

// Color-scale a days-left bar to match the order-card "N days" pill so the
// chart reads at a glance: red = urgent, yellow = relaxed.
function daysBarClass(days) {
  if (days === 0) return 'bar-d0';
  if (days === 1) return 'bar-d1';
  if (days === 2) return 'bar-d2';
  if (days === 3) return 'bar-d3';
  if (days <= 5) return 'bar-d5';
  return 'bar-d-far';
}

// Color frequency chart. For each item in the new orders, look up its BOM
// and count which filament colors it demands. Bars render after BOM
// resolution so first paint may flash a "Loading…" placeholder for cold
// caches.
async function renderColorsChart(orders) {
  const container = document.getElementById('stats-colors-bubbles');
  if (!container) return;

  // Collect (orderId, itemIndex, sku) for every item that needs a BOM.
  const itemRefs = [];
  for (const o of orders) {
    (o.items || []).forEach((item, idx) => {
      if (item.sku) itemRefs.push({ orderId: o.id, idx, sku: item.sku });
    });
  }

  if (itemRefs.length === 0) {
    container.innerHTML = '<div class="stats-empty">No items</div>';
    return;
  }

  // Render synchronously from whatever's already cached, then top up with
  // live fetches. The first paint may be partial; the second paint covers
  // any newly resolved SKUs. Reads the in-memory Map directly so a payload
  // with only `parts` (but no `file`) still feeds the chart — the strict
  // isValidPrintJobCache gate is for the printer modal, not for color tally.
  const cacheLookup = (ref) =>
    clientPrintJobs.get(ref.sku) || getCachedPrintJob(ref.orderId, ref.idx);
  const paint = (showLoading) => {
    const colorCounts = new Map(); // colorKey → { label, count, hex }
    let pending = 0;
    for (const ref of itemRefs) {
      const cached = cacheLookup(ref);
      if (!cached || !cached.parts) { pending++; continue; }
      const itemColors = collectItemColors(cached.parts);
      for (const c of itemColors) {
        const key = c.toLowerCase().trim();
        if (!key) continue;
        const entry = colorCounts.get(key) || { label: c, count: 0, hex: spareColorToBg(c) };
        entry.count += 1;
        colorCounts.set(key, entry);
      }
    }

    const rows = [...colorCounts.values()].sort((a, b) => b.count - a.count);
    if (rows.length === 0 && pending === 0) {
      container.innerHTML = '<div class="stats-empty">No filament data</div>';
      return;
    }
    if (rows.length === 0 && showLoading) {
      container.innerHTML = '<div class="stats-empty">Loading filament data…</div>';
      return;
    }

    const max = Math.max(1, ...rows.map(r => r.count));
    const loadingNote = pending > 0
      ? `<div class="stats-loading-note">Resolving ${pending} item${pending === 1 ? '' : 's'}…</div>`
      : '';

    // Diameter scales with a convex power curve so high-count colors pop and
    // low-count ones stay readable but small. We pack the resulting circles
    // via a force sim, then post-scale the whole pack so the bounding box
    // fits the container.
    const cw = container.clientWidth || 220;
    const ch = container.clientHeight || 140;
    const minDiameter = 14;
    const maxDiameter = Math.min(140, Math.floor(Math.min(cw, ch) - 8));
    const SCALE_EXP = 1.5;
    const radius = (count) => {
      if (max <= 1) return maxDiameter / 2;
      const t = (count - 1) / (max - 1);
      const weight = Math.pow(t, SCALE_EXP);
      return (minDiameter + weight * (maxDiameter - minDiameter)) / 2;
    };

    const nodes = rows.map((r, i) => ({
      ...r,
      r: radius(r.count),
      // Seed near center with a small offset so the simulation has a
      // direction to relax into. The aspect-biased attraction in
      // packCircles() does the cluster-shaping; seeding too wide just
      // leaves bubbles stranded with gaps before they pull together.
      x: cw / 2 + Math.cos(i * 2.4) * 6,
      y: ch / 2 + Math.sin(i * 2.4) * 6,
    }));
    packCircles(nodes, cw, ch);

    container.innerHTML = nodes.map(n => {
      const d = n.r * 2;
      const text = bubbleTextColor(n.hex);
      const showCount = d >= 18;
      return `
        <div class="stats-bubble" title="${n.label}: ${n.count}"
             style="left:${n.x - n.r}px; top:${n.y - n.r}px; width:${d}px; height:${d}px; background:${n.hex}; color:${text};">
          ${showCount ? `<span class="stats-bubble-count">${n.count}</span>` : ''}
        </div>
      `;
    }).join('') + loadingNote;
  };

  paint(true);

  // Fan out fetches for any SKU not already cached. Server caches results so
  // repeat tab visits are instant after the first warm-up.
  const seen = new Set();
  const toFetch = [];
  for (const ref of itemRefs) {
    if (seen.has(ref.sku)) continue;
    seen.add(ref.sku);
    const cached = cacheLookup(ref);
    if (cached && cached.parts) continue;
    toFetch.push(ref.sku);
  }
  if (toFetch.length === 0) return;

  await Promise.all(toFetch.map(async (sku) => {
    try {
      const res = await fetch(`${API_BASE}/api/print-jobs/${encodeURIComponent(sku)}`);
      const data = await res.json();
      if (isValidPrintJobCache(data) && window.setCachedPrintJobForSku) {
        window.setCachedPrintJobForSku(sku, data);
      } else if (data && data.parts) {
        // Even a partial response is useful for the chart — keep it locally.
        clientPrintJobs.set(sku, data);
      }
    } catch { /* non-fatal — bar just stays missing */ }
  }));

  // Repaint with the resolved data. Bail if user has switched tabs since.
  if (currentStatusTab === 'new') paint(false);
}

// Force-directed circle packing. Mutates nodes in place so each ends up with
// (x, y, r) such that no two circles overlap and the cluster sits roughly
// centered inside (width, height). After convergence we scale the whole
// pack to fit the container — preserves relative bubble sizes and keeps
// the cluster fully inside the panel even when the natural pack would
// otherwise spill out.
function packCircles(nodes, width, height) {
  if (nodes.length === 0) return;
  if (nodes.length === 1) {
    nodes[0].x = width / 2;
    nodes[0].y = height / 2;
    return;
  }

  const cx = width / 2;
  const cy = height / 2;
  const iters = 280;

  // Bias attraction by panel aspect ratio squared: pull much more weakly
  // along the long axis so the natural pack settles into a panel-shaped
  // cluster on its own — bubbles stay touching (no post-stretch needed).
  const aspect = width / height;
  const ax = aspect >= 1 ? 1 / (aspect * aspect) : 1;
  const ay = aspect >= 1 ? 1 : (aspect * aspect);

  for (let t = 0; t < iters; t++) {
    // Easing: strong attraction early to clump, weaker later so collision
    // resolution dominates and the pack settles tight.
    const attract = 0.06 * (1 - t / iters) + 0.012;

    // Pull every node toward the center, biased so the cluster takes the
    // panel's aspect ratio rather than collapsing to a circle.
    for (const n of nodes) {
      n.x += (cx - n.x) * attract * ax;
      n.y += (cy - n.y) * attract * ay;
    }

    // Resolve overlaps (O(n²), fine for ≤ ~50 bubbles).
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.sqrt(dx * dx + dy * dy);
        const minDist = a.r + b.r;
        if (dist < minDist) {
          if (dist < 0.001) {
            // Coincident — nudge along an arbitrary axis to break the tie.
            dx = (Math.random() - 0.5);
            dy = (Math.random() - 0.5);
            dist = Math.sqrt(dx * dx + dy * dy) || 1;
          }
          const overlap = (minDist - dist) / 2;
          const nx = dx / dist;
          const ny = dy / dist;
          a.x -= nx * overlap;
          a.y -= ny * overlap;
          b.x += nx * overlap;
          b.y += ny * overlap;
        }
      }
    }
  }

  // Fit-to-panel: uniform scale so the bbox sits inside the container, no
  // overflow. Strict — bubbles stay touching from the force sim.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    if (n.x - n.r < minX) minX = n.x - n.r;
    if (n.y - n.r < minY) minY = n.y - n.r;
    if (n.x + n.r > maxX) maxX = n.x + n.r;
    if (n.y + n.r > maxY) maxY = n.y + n.r;
  }
  const bbW = maxX - minX;
  const bbH = maxY - minY;
  if (bbW <= 0 || bbH <= 0) return;
  const scale = Math.min(width / bbW, height / bbH);
  const tx = (width - bbW * scale) / 2 - minX * scale;
  const ty = (height - bbH * scale) / 2 - minY * scale;
  for (const n of nodes) {
    n.x = n.x * scale + tx;
    n.y = n.y * scale + ty;
    n.r = n.r * scale;
  }
}

// Black or white text on a hex background, picked by simple luminance so the
// count number stays legible on both bright and dark filament colors.
function bubbleTextColor(hex) {
  if (!hex || hex.length < 7) return '#fff';
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  if ([r, g, b].some(v => Number.isNaN(v))) return '#fff';
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.6 ? '#000' : '#fff';
}

// Pull every distinct color from a BOM parts array. Multi-color parts encode
// as `multi:["red","blue"]`; expand those so each component contributes.
function collectItemColors(parts) {
  const out = new Set();
  for (const p of parts || []) {
    let c = p.color || '';
    if (!c) continue;
    if (c.startsWith('multi:')) {
      try {
        const arr = JSON.parse(c.slice(6));
        if (Array.isArray(arr)) arr.forEach(x => x && out.add(String(x)));
      } catch { /* skip */ }
    } else {
      out.add(c);
    }
  }
  return out;
}

// Render orders
function renderOrders() {
  const allOrdersRaw = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];

  // Helper: check if order has unprintd items
  const hasUnprintedItems = (o) => {
    if (!o.printedItems || o.printedItems.length === 0) return true;
    return o.printedItems.length < (o.items?.length || 1);
  };

  // Helper: check if order has any printed items
  const hasPrintedItems = (o) => {
    return o.printedItems && o.printedItems.length > 0;
  };

  // Per-item column membership. The Printed tab requires EVERY item to be
  // done — an order with one item still printing belongs in In Progress
  // until every part of every product is finished. The other tabs use a
  // looser ANY-item test so partially-shipped or mixed-state orders still
  // appear where the operator expects them.
  const orderHasItemIn = (order, column) =>
    (order.items || []).some(it => itemColumn(order, it) === column);
  const orderAllItemsIn = (order, column) => {
    const items = order.items || [];
    return items.length > 0 && items.every(it => itemColumn(order, it) === column);
  };

  const newOrders = allOrdersRaw.filter(o => orderHasItemIn(o, 'new'));
  // In Progress: anything mid-flight that isn't fully printed. Includes
  // orders with some items already printed as long as at least one item
  // is still in progress — keeps them visible until the whole order is done.
  const inProgressOrders = allOrdersRaw.filter(o =>
    orderHasItemIn(o, 'in-progress') && !orderAllItemsIn(o, 'printed')
  );
  const printedOrders = allOrdersRaw.filter(o => orderAllItemsIn(o, 'printed'));
  const shippedOrders = allOrdersRaw.filter(o => orderHasItemIn(o, 'shipped'));
  const cancelledOrders = allOrdersRaw.filter(o => orderHasItemIn(o, 'cancelled'));

  // Stats panel — only meaningful on the New Orders tab.
  const statsPanel = document.getElementById('orders-stats-panel');
  if (statsPanel) {
    if (currentStatusTab === 'new') {
      statsPanel.style.display = '';
      renderStatsPanel(newOrders);
    } else {
      statsPanel.style.display = 'none';
    }
  }

  // Filter orders based on current tab. Shipped/cancelled tabs are capped to
  // the 50 most recent — older history is auto-pruned from view since the
  // user only ever cares about recent activity in those columns.
  let filteredOrders;
  if (currentStatusTab === 'new') {
    filteredOrders = newOrders;
  } else if (currentStatusTab === 'in-progress') {
    filteredOrders = inProgressOrders;
  } else if (currentStatusTab === 'printed') {
    filteredOrders = printedOrders;
  } else if (currentStatusTab === 'cancelled') {
    filteredOrders = [...cancelledOrders]
      .sort((a, b) => orderRecencyTs(b) - orderRecencyTs(a))
      .slice(0, 50);
  } else {
    filteredOrders = [...shippedOrders]
      .sort((a, b) => orderRecencyTs(b) - orderRecencyTs(a))
      .slice(0, SHIPPED_MAX);
  }

  // Sort based on current sort order. Shipped tab is always most-recent-
  // first — the alpha/ship-date dropdown is meaningful only for open work.
  const allOrders = currentStatusTab === 'shipped'
    ? filteredOrders.slice(0, shippedVisibleCount)
    : filteredOrders.sort((a, b) => {
    if (currentSortOrder === 'alpha') {
      const aTitle = (a.summary || a.items?.[0]?.title || '').toLowerCase();
      const bTitle = (b.summary || b.items?.[0]?.title || '').toLowerCase();
      return aTitle.localeCompare(bTitle);
    } else if (currentSortOrder === 'alpha-desc') {
      const aTitle = (a.summary || a.items?.[0]?.title || '').toLowerCase();
      const bTitle = (b.summary || b.items?.[0]?.title || '').toLowerCase();
      return bTitle.localeCompare(aTitle);
    } else {
      // Default: ship-date (soonest first)
      const aTime = a.shipByTimestamp || Infinity;
      const bTime = b.shipByTimestamp || Infinity;
      return aTime - bTime;
    }
  });

  const container = document.getElementById('orders-list');
  const emptyState = document.getElementById('orders-empty');

  // Clean up selected orders that no longer exist
  const orderIds = new Set(allOrders.map(o => o.id));
  selectedOrders.forEach(id => {
    if (!orderIds.has(id)) selectedOrders.delete(id);
  });

  if (allOrders.length === 0) {
    if (container) container.style.display = 'none';
    if (emptyState) emptyState.style.display = 'block';
    updateLastSync();
    updateBulkActionsUI();
    return;
  }

  if (container) container.style.display = 'grid';
  if (emptyState) emptyState.style.display = 'none';

  if (!container) return;

  container.innerHTML = allOrders.map(order => renderOrderCard(order)).join('');

  // Shipped tab: append a sentinel below the last card and watch it with an
  // IntersectionObserver. When it enters view, grow the visible window by
  // SHIPPED_PAGE_SIZE (capped at SHIPPED_MAX and the actual list length) and
  // re-render. Re-attach the observer on every render since the sentinel is
  // recreated by the innerHTML rewrite.
  if (_shippedScrollObserver) { _shippedScrollObserver.disconnect(); _shippedScrollObserver = null; }
  if (currentStatusTab === 'shipped') {
    const cap = Math.min(SHIPPED_MAX, filteredOrders.length);
    if (shippedVisibleCount < cap) {
      const sentinel = document.createElement('div');
      sentinel.className = 'shipped-load-sentinel';
      sentinel.style.cssText = 'grid-column: 1 / -1; height: 1px;';
      container.appendChild(sentinel);
      _shippedScrollObserver = new IntersectionObserver((entries) => {
        if (!entries.some(e => e.isIntersecting)) return;
        const next = Math.min(shippedVisibleCount + SHIPPED_PAGE_SIZE, cap);
        if (next === shippedVisibleCount) return;
        shippedVisibleCount = next;
        renderOrders();
      }, { rootMargin: '400px 0px' });
      _shippedScrollObserver.observe(sentinel);
    }
  }

  // Event delegation for order card clicks (avoids duplicate handlers)
  if (!container._orderClickBound) {
    container.addEventListener('click', (e) => {
      // Item-level click — must be checked BEFORE the generic card-body guard,
      // since .order-item lives inside .order-card-body.
      const itemEl = e.target.closest('.order-item');

      // Ignore clicks on interactive elements
      if (e.target.closest('.order-star') ||
          e.target.closest('.expand-text') ||
          e.target.closest('.pj-expand-text') ||
          e.target.closest('.order-actions') ||
          (e.target.closest('.order-card-body') && !itemEl) ||
          e.target.closest('select') ||
          e.target.closest('.btn')) return;

      if (itemEl) {
        e.stopPropagation();
        const card = itemEl.closest('.order-card');
        if (!card) return;
        const orderId = card.dataset.orderId;
        const index = parseInt(itemEl.dataset.itemIndex);
        const itemKey = `${orderId}:${index}`;

        if (selectedItems.has(itemKey)) {
          selectedItems.delete(itemKey);
        } else {
          selectedItems.add(itemKey);
          selectedOrders.delete(orderId);
        }
        updateBulkActionsUI();
        updateOrderSelectionUI();
        return;
      }

      // Card-level click
      const card = e.target.closest('.order-card');
      if (!card) return;
      const orderId = card.dataset.orderId;
      if (!orderId) return;

      if (selectedOrders.has(orderId)) {
        selectedOrders.delete(orderId);
      } else {
        selectedOrders.add(orderId);
        selectedItems.forEach(key => {
          if (key.startsWith(orderId + ':')) selectedItems.delete(key);
        });
      }
      updateBulkActionsUI();
      updateOrderSelectionUI();
    });
    container._orderClickBound = true;
  }

  // Expand text click handler
  container.querySelectorAll('.expand-text').forEach(expandBtn => {
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const card = expandBtn.closest('.order-card');

      if (card.classList.contains('expanded')) {
        // Collapse with animation
        card.classList.add('collapsing');
        expandBtn.textContent = 'Expand ↓';

        // Wait for animation to complete, then remove classes
        setTimeout(() => {
          card.classList.remove('expanded', 'collapsing');
        }, 250); // Match animation duration + delays
      } else {
        // Expand
        card.classList.add('expanded');
        expandBtn.textContent = 'Collapse ↑';
      }
    });
  });

  // Per-item (in-progress) expand: toggles the parts list inside a single
  // print-jobs-panel without touching the rest of the card. Each item in a
  // multi-item order has its own button so the user can drill into one at a
  // time. Delegated because populatePrintJobs rewrites panel innerHTML once
  // async resolve finishes — any handler bound directly would be dropped.
  if (!container._pjExpandBound) {
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('.pj-expand-text');
      if (!btn || !container.contains(btn)) return;
      e.stopPropagation();
      const panel = btn.closest('.print-jobs-panel');
      if (!panel) return;
      const expanded = panel.classList.toggle('parts-expanded');
      btn.textContent = expanded ? 'Collapse ↑' : 'Expand ↓';
    });
    container._pjExpandBound = true;
  }

  populatePrintJobs(container);

  updateLastSync();
  updateBulkActionsUI();
}

// In-memory cache: SKU → print-jobs response (or pending Promise)
const printJobsCache = new Map();

async function fetchPrintJobs(sku) {
  if (printJobsCache.has(sku)) return printJobsCache.get(sku);
  const p = fetch(`${API_BASE}/api/print-jobs/${encodeURIComponent(sku)}`)
    .then(r => r.json())
    .catch(e => ({ error: e.message }));
  printJobsCache.set(sku, p);
  return p;
}

// Parse a plate name. Supports two encodings:
//   "BULK_01-0205x6" / "SINGLE_02-0206x1" — legacy single-part plates
//   "10*PL-MID,2*PL-CLIP"                 — canonical, multi-part allowed
// Returns an array of { partCode, count } (one entry per part on the plate).
function parsePlateName(name) {
  if (!name) return [];
  // Canonical: count*CODE[,count*CODE]
  if (/^\s*\d+\s*\*/.test(name)) {
    return name.split(',')
      .map(seg => /^\s*(\d+)\s*\*\s*(.+?)\s*$/.exec(seg))
      .filter(Boolean)
      .map(m => ({ partCode: m[2], count: parseInt(m[1], 10) }));
  }
  // Typed + multi-part: {PREFIX}_{CODE}x{N}[_{CODE}x{N}...]
  // PREFIX is one of BULK/SET/SINGLE (case-insensitive). Part codes follow the
  // PP-NNNN format so we can safely split on "_" between entries.
  const typed = /^(BULK|SET|SINGLE)_(.+)$/i.exec(name);
  if (typed) {
    const body = typed[2];
    const entryRe = /(\d{2}-\d{4})x(\d+)/g;
    const out = [];
    let m;
    while ((m = entryRe.exec(body)) !== null) {
      out.push({ partCode: m[1], count: parseInt(m[2], 10) });
    }
    return out;
  }
  return [];
}

function classifyPlate(countOnPlate, bomQty, orderQty) {
  const needed = bomQty * orderQty;
  if (countOnPlate < bomQty) return 'spare';
  if (countOnPlate === needed) return 'exact';
  if (countOnPlate > needed) return 'batch';
  return 'partial';
}

// Client-side print-job cache keyed by SKU. Populated either by the
// server-side pre-resolver (read from state.items[i].printJob) or by a
// one-shot live fetch. Once set here, later re-renders (e.g. the 30s
// auto-refresh or a renderOrders() from a selection change) render
// synchronously from this Map instead of flashing "Loading..." again.
//
// Mirrored to localStorage so reloads/tab-switches don't refetch every BOM
// — only newly-arrived order SKUs need a network hit.
const clientPrintJobs = new Map();
const PRINT_JOBS_LS_KEY = 'pm:printJobs:v1';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

(function hydratePrintJobsCache() {
  try {
    const raw = localStorage.getItem(PRINT_JOBS_LS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const now = Date.now();
    for (const [sku, entry] of Object.entries(parsed || {})) {
      if (entry && entry.expiresAt > now && entry.data) {
        clientPrintJobs.set(sku, entry.data);
      }
    }
  } catch { /* ignore corrupt cache */ }
})();

let _printJobsSaveTimer = null;
function persistPrintJobsCache() {
  if (_printJobsSaveTimer) return;
  _printJobsSaveTimer = setTimeout(() => {
    _printJobsSaveTimer = null;
    try {
      const out = {};
      const expiresAt = Date.now() + CACHE_TTL_MS;
      for (const [sku, data] of clientPrintJobs.entries()) {
        out[sku] = { data, expiresAt };
      }
      localStorage.setItem(PRINT_JOBS_LS_KEY, JSON.stringify(out));
    } catch { /* quota / serialization — drop the write */ }
  }, 500);
}

// Single chokepoint for cache writes so persistence stays in sync with the
// in-memory map. Existing call sites use `clientPrintJobs.set(...)` directly;
// monkey-patch `set` so every write triggers a debounced save.
const _origPrintJobsSet = clientPrintJobs.set.bind(clientPrintJobs);
clientPrintJobs.set = function (sku, data) {
  const r = _origPrintJobsSet(sku, data);
  persistPrintJobsCache();
  return r;
};

// A cached printJob is only "usable" when the file lookup actually produced
// something — product metadata alone isn't enough to render plates. We've
// seen stale entries in state.json where `file` is null because the
// pre-resolver ran before `product.file_path` was populated in the catalog;
// without this guard, such entries pin a blank modal forever. `file.error`
// means Python failed last time — re-try now rather than show a dead cache.
function isValidPrintJobCache(pj) {
  if (!pj || pj.error) return false;
  if (!pj.product) return false;
  if (!pj.file) return false;
  if (pj.file.error) return false;
  return true;
}

// Pick the more recently resolved of two print-job entries. Used wherever
// we hold both a client-memory copy and a state.items[i].printJob copy
// for the same SKU — server-side refresh on BOM/catalog change bumps the
// state copy's resolvedAt, and we must defer to it instead of pinning to
// a stale localStorage entry. Either argument may be null/invalid; the
// returned value is guaranteed valid or null.
function preferNewerPrintJob(a, b) {
  const aOk = isValidPrintJobCache(a);
  const bOk = isValidPrintJobCache(b);
  if (!aOk && !bOk) return null;
  if (!aOk) return b;
  if (!bOk) return a;
  const aT = Date.parse(a.resolvedAt || '') || 0;
  const bT = Date.parse(b.resolvedAt || '') || 0;
  return bT > aT ? b : a;
}

// Derive which orders-board column an individual item belongs to. When the
// user clicks "Send to Printer" the whole order flips to 'in-progress', but
// individual items within that order graduate to 'printed' independently as
// their BOM parts accumulate in item.partsProgress. Shipping is still a whole-
// order transition.
function itemColumn(order, item) {
  // Platform-shipped trumps every kanban state. If Etsy/eBay reports the
  // order as shipped (or we shipped it ourselves and stamped isShipped),
  // it belongs in Shipped — even if the kanban printStatus hasn't caught
  // up. Without this trump, a manually-shipped order keeps showing up in
  // New (often dimmed via .order-card.shipped) until the next sync rewrite.
  //
  // Exception: hold on Printed if the packing slip never actually printed
  // (queue still pending, CUPS canceled, printer offline, etc.) and the
  // order isn't a gift. Gift orders bypass the gate.
  if (order && (order.state === 'shipped' || order.isShipped === true)) {
    if (slipPending(order)) return 'printed';
    return 'shipped';
  }
  const ps = order && order.printStatus;
  if (ps === 'cancelled') return 'cancelled';
  if (ps === 'shipped') {
    if (slipPending(order)) return 'printed';
    return 'shipped';
  }
  if (!ps || ps === 'new') return 'new';
  if (ps === 'printed') return 'printed';  // legacy: pre-partsProgress orders
  const pp = item && item.partsProgress;
  if (pp && typeof pp === 'object') {
    const rows = Object.values(pp);
    if (rows.length > 0) {
      const allDone = rows.every(r => {
        const needed = Number(r.needed) || 0;
        const printed = Number(r.printed) || 0;
        return needed > 0 && printed >= needed;
      });
      if (allDone) return 'printed';
    }
  }
  return 'in-progress';
}

// Build a lookup of cached item print-jobs from the loaded orders state.
// These are pre-resolved server-side the moment an item moves to In Progress.
// Returns null for invalid/stale entries so callers fall back to a live fetch.
function getCachedPrintJob(orderId, itemIndex) {
  const all = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  const order = all.find(o => o.id === orderId);
  const pj = order?.items?.[itemIndex]?.printJob || null;
  return isValidPrintJobCache(pj) ? pj : null;
}

// Cross-script accessor used by send-to-printer.js. Checks the in-memory
// Map first, then scans state for any order item matching this SKU with a
// valid server-persisted printJob attached. Returning a value here lets
// the modal skip the Python lookup entirely.
window.getCachedPrintJobForSku = function (sku) {
  if (!sku) return null;
  // Walk state for the freshest server-side entry on this SKU, then return
  // whichever of (client memory, state) was resolved later. Without the
  // resolvedAt compare, a 24h localStorage entry would shadow the new
  // entry the server writes on BOM/catalog change.
  const hit = clientPrintJobs.get(sku);
  let bestState = null;
  const all = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  for (const order of all) {
    for (const item of (order.items || [])) {
      if (item.sku !== sku) continue;
      if (!isValidPrintJobCache(item.printJob)) continue;
      if (!bestState || (Date.parse(item.printJob.resolvedAt || '') || 0)
                       > (Date.parse(bestState.resolvedAt || '') || 0)) {
        bestState = item.printJob;
      }
    }
  }
  const winner = preferNewerPrintJob(hit, bestState);
  if (winner && winner !== hit) clientPrintJobs.set(sku, winner);
  return winner;
};

// Exposed for send-to-printer.js to seed the shared cache after a live
// resolve. Rejects invalid payloads so stale-file entries can never poison
// the Map.
window.setCachedPrintJobForSku = function (sku, data) {
  if (!sku || !isValidPrintJobCache(data)) return;
  clientPrintJobs.set(sku, data);
};

// Exposed so send-to-printer.js can attach order context when the modal is
// opened from the in-progress inline panel. Returns { order, item } or null.
window.getOrderItem = function (orderId, itemIndex) {
  if (!orderId) return null;
  const all = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  const order = all.find(o => o.id === orderId);
  if (!order) return null;
  const item = order.items?.[itemIndex] || null;
  return item ? { order, item } : null;
};

// Sibling of getOrderItem that returns the full order — used by the
// send-to-printer multi-item flow, where opening the modal for one line
// item expands to show every item in the order.
window.getOrder = function (orderId) {
  if (!orderId) return null;
  const all = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || []), ...(state.orders.tiktok || [])];
  return all.find(o => o.id === orderId) || null;
};

// Returns [{orderId, itemIndex, item}, ...] across all open orders whose item
// at that index has the given SKU. Used to infer context when the modal is
// opened without explicit (orderId, itemIndex) — single-match → auto-context,
// multi-match → caller falls back to no-context mode.
window.findOpenItemsBySku = function (sku) {
  if (!sku) return [];
  const all = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
  const hits = [];
  for (const order of all) {
    if (order.printStatus === 'shipped') continue;
    if (order.state === 'shipped' || order.isShipped === true) continue;
    (order.items || []).forEach((item, idx) => {
      if (item.sku === sku) hits.push({ orderId: order.id, itemIndex: idx, item });
    });
  }
  return hits;
};

// Render the parts-list portion of a print-jobs panel given resolved data.
// Pure — no DOM mutation — so we can call it synchronously during card
// render when cache is available AND during async population.
function renderPrintJobsPanel(data, sku, orderQty, partsProgress = null, orderId = '', itemIndex = 0) {
  const parts = data.parts || [];
  const partsHtml = parts.map(part => {
    let color = part.color || '';
    if (color.startsWith('multi:')) {
      try { color = JSON.parse(color.slice(6)).join('+'); } catch {}
    }
    const meta = [color, part.material].filter(Boolean).join(' ');
    const pp = partsProgress && partsProgress[part.part_id];
    let badge = '';
    if (pp) {
      const needed = Number(pp.needed) || 0;
      const printing = Number(pp.printing) || 0;
      const printed = Number(pp.printed) || 0;
      if (needed > 0 && printed >= needed) {
        badge = `<span class="pj-status-pill pj-status-done">✓ ${printed}/${needed}</span>`;
      } else if (printing > 0) {
        badge = `<span class="pj-status-pill pj-status-printing">⏳ ${printed}/${needed} · ${printing} printing</span>`;
      } else {
        badge = `<span class="pj-status-pill pj-status-needed">${printed}/${needed || '?'}</span>`;
      }
    }
    return `
      <div class="part-block">
        <div class="part-header">
          <span class="part-name">${part.name}</span>
          <span class="part-meta">${meta}</span>
          <span class="part-qty">×${part.quantity * orderQty}</span>
          ${badge}
        </div>
      </div>
    `;
  }).join('');

  // Expand toggle lives inside each panel so every item in a multi-item
  // order has its own control — clicking reveals only that item's parts.
  // The orange Print button sits to the right of the expand toggle so the
  // send-to-printer action is always reachable from the panel header.
  const safeTitle = (data.product?.name || sku || '').replace(/'/g, "\\'");

  const printBtn = sku
    ? `<button class="btn pj-print-btn"
               onclick="event.stopPropagation(); openSendToPrinter('${sku}', '${safeTitle}', '${orderId}', ${itemIndex})">Print</button>`
    : '';

  // "Actively printing" indicator — a single pulsing orange dot on the left
  // of the header whenever any part reports printing > 0. No label, no
  // progress bar; the dot alone communicates activity.
  const isActivelyPrinting = !!(partsProgress && Object.values(partsProgress)
    .some(pp => Number(pp?.printing) > 0));
  const activeDot = isActivelyPrinting
    ? '<span class="pj-active-dot" aria-label="Printing" role="status"></span>'
    : '';

  // No more "Did this print succeed?" banner — the tracker auto-credits
  // on MQTT FINISH and auto-fails on FAILED. If a physical quality issue
  // happens after FINISH, the operator can still mark the part failed
  // via the per-part Mark-Printed/Reprint controls. The visual signal of
  // "this print is currently running" stays on the in-progress card via
  // the printing indicator below.

  return `
    <div class="print-jobs-header">
      ${activeDot}
      <span class="pj-product">${data.product.name}</span>
      <span class="pj-expand-text">Expand ↓</span>
      ${printBtn}
    </div>
    <div class="print-jobs-parts">
      ${partsHtml || '<div class="print-jobs-empty">No parts in BOM</div>'}
    </div>
  `;
}

async function populatePrintJobs(container) {
  const panels = container.querySelectorAll('.print-jobs-panel');
  // Resolve each panel in parallel — they hit independent SKUs, and the
  // server-side cache dedupes duplicates, so N panels finish in the time of
  // the slowest one instead of N × one-at-a-time.
  await Promise.all(Array.from(panels).map(async (panel) => {
    // If renderOrderCard already inlined the panel from cache, skip.
    if (panel.dataset.rendered === '1') return;

    const sku = panel.dataset.sku;
    const orderQty = parseInt(panel.dataset.orderQty || '1', 10);
    const orderId = panel.closest('.order-card')?.dataset.orderId;
    const itemIndex = parseInt(panel.dataset.itemIndex || '0', 10);
    if (!sku) {
      panel.innerHTML = `<div class="print-jobs-empty">No SKU on this item</div>`;
      return;
    }

    // 1. Client memory first (survives every re-render).
    // 2. Server-persisted cache on state.items[i].printJob next.
    // 3. Live fetch as last resort.
    // Each tier is validated — a stale `file: null` entry in state must
    // not short-circuit a live resolve. When BOTH client memory and state
    // hold a valid entry, prefer whichever was resolved more recently:
    // server-side BOM-change refresh writes a new resolvedAt to state
    // every time the catalog moves, and we must not let a stale 24h
    // localStorage entry shadow that.
    const mapHit = clientPrintJobs.get(sku);
    const stateHit = getCachedPrintJob(orderId, itemIndex);
    let data = preferNewerPrintJob(mapHit, stateHit);
    if (isValidPrintJobCache(data)) clientPrintJobs.set(sku, data);
    else data = null;

    if (!data) {
      panel.innerHTML = `<div class="print-jobs-empty">Resolving print jobs for ${sku}…</div>`;
      try {
        const res = await fetch(`${API_BASE}/api/print-jobs/${encodeURIComponent(sku)}`);
        data = await res.json();
        if (isValidPrintJobCache(data)) clientPrintJobs.set(sku, data);
      } catch (e) {
        panel.innerHTML = `<div class="print-jobs-empty">Lookup failed for ${sku}: ${e.message}</div>`;
        return;
      }
    }
    if (!data || data.error || !data.product) {
      panel.innerHTML = `<div class="print-jobs-empty">No catalog entry for SKU ${sku}${data?.error ? ' — ' + data.error : ''}</div>`;
      return;
    }

    const orderForPanel = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])]
      .find(o => o.id === orderId);
    const pp = orderForPanel?.items?.[itemIndex]?.partsProgress || null;
    panel.innerHTML = renderPrintJobsPanel(data, sku, orderQty, pp, orderId, itemIndex);
    panel.dataset.rendered = '1';
  }));
}

// Render a single order card
function renderOrderCard(order) {
  const isActive = order.state === 'active';
  const isShipped = order.state === 'shipped';
  // Shipped tab: every card is shipped by definition, so the dimming
  // .shipped class would just make the whole tab unreadable. Suppress it
  // there (and skip the ship-by countdown — already in the past).
  const onShippedTab = currentStatusTab === 'shipped';
  const isSelected = selectedOrders.has(order.id);
  const allItems = order.items || [];
  // Filter items to those belonging to the active tab; preserve the real
  // index as __originalIndex so downstream buttons/selection still address
  // state.orders[platform][order].items[originalIndex] correctly. When the
  // filter is empty, fall back to all items (defensive — renderOrders has
  // already filtered orders to those with ≥1 matching item).
  const filteredItems = allItems
    .map((it, idx) => Object.assign({}, it, { __originalIndex: idx }))
    .filter(it => itemColumn(order, it) === currentStatusTab);
  const items = filteredItems.length > 0 ? filteredItems : allItems.map((it, idx) => Object.assign({}, it, { __originalIndex: idx }));
  const isExpandable = items.length > 1;
  // If the order hasn't had a package picked yet, fall back to the
  // per-product remembered size before showing the placeholder. Mirrors the
  // rates-modal default at getRates().
  const packageSize = (order.packageSize && order.packageSize !== 'suggested')
    ? order.packageSize
    : (suggestedPackageForOrder(order) || 'suggested');
  const isStarred = order.starred || false;

  // Check for international (non-US address)
  const addr = order.shippingAddress || {};
  const isInternational = addr.country && addr.country !== 'US' && addr.country !== 'United States';

  // Check for rush order (upgraded shipping)
  const isRush = order.isRush || order.shippingUpgrade || false;

  // Format ship-by as "N days" remaining, color-scaled (red=urgent → yellow=relaxed)
  let shipByStr = '';
  let shipByColor = '';
  if (order.shipByDate) {
    const shipBy = new Date(order.shipByDate);
    // Diff in whole calendar days between today's midnight and ship-by's
    // midnight — today itself doesn't count toward "days left".
    const todayMid = new Date();
    todayMid.setHours(0, 0, 0, 0);
    const shipMid = new Date(shipBy);
    shipMid.setHours(0, 0, 0, 0);
    const daysUntil = Math.round((shipMid - todayMid) / 86400000);

    if (daysUntil < 0) {
      shipByStr = `${Math.abs(daysUntil)}d late`;
      shipByColor = '#ff3333';
    } else if (daysUntil === 0) {
      shipByStr = 'today';
      shipByColor = '#ff4444';
    } else if (daysUntil === 1) {
      shipByStr = '1 day';
      shipByColor = '#ff6633';
    } else {
      shipByStr = `${daysUntil} days`;
      if (daysUntil === 2)      shipByColor = '#ff8833';
      else if (daysUntil === 3) shipByColor = '#ffaa33';
      else if (daysUntil <= 5)  shipByColor = '#ffcc33';
      else                      shipByColor = '#cccc44';
    }
  }

  // Use AI summary as title
  // Multi-item orders always show "(X) Items"
  let orderTitle = '';
  if (items.length > 1) {
    orderTitle = `(${items.length}) Items`;
  } else {
    orderTitle = order.summary || '';
    if (!orderTitle && items.length > 0) {
      orderTitle = items[0].title || items[0].sku || 'Order';
      if (orderTitle.includes('|')) {
        orderTitle = orderTitle.split('|')[0].trim();
      }
    }
    if (orderTitle.length > 42) {
      orderTitle = orderTitle.substring(0, 39) + '...';
    }
  }

  // Get thumbnail URL (first item's image if available).
  // Multi-item orders show the placeholder here; per-item thumbnails render
  // inside the expanded body instead.
  const thumbnailUrl = items.length === 1 ? (items[0]?.imageUrl || items[0]?.thumbnail || null) : null;

  // Package size display
  const pkgLabel = config.packageSizes.find(p => p.id === packageSize)?.label || packageSize;
  const pkgClass = packageSize === 'suggested' ? 'suggested' : '';

  // Build package options
  const packageOptions = config.packageSizes.map(pkg =>
    `<option value="${pkg.id}" ${pkg.id === packageSize ? 'selected' : ''}>${pkg.label}</option>`
  ).join('');

  // Admin-only trash ribbon. Renders as an .order-tag so it sits flush next
   // to the platform ribbon in the title line — same height, same outline,
   // same border-radius — and never overlaps. Strips the order from the
   // ledger AND state.orders (see DELETE /api/ledger/orders/:platform/:orderId).
  const showDelete = !!(userCapabilities && userCapabilities.isAdmin);
  const deleteBtn = showDelete
    ? `<button type="button" class="order-tag delete-tag" title="Delete order"
        onclick="event.stopPropagation(); deleteOrderFromCard('${order.platform}', '${(order.orderId || '').replace(/'/g, "\\'")}', '${(order.customerName || '').replace(/'/g, "\\'")}');">
        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="3 6 5 6 21 6"/>
          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
          <path d="M10 11v6"/>
          <path d="M14 11v6"/>
          <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>
        </svg>
      </button>`
    : '';

  return `
    <div class="order-card ${isShipped && !onShippedTab ? 'shipped' : ''} ${isExpandable ? 'expandable' : ''} ${isSelected ? 'selected' : ''}"
         data-order-id="${order.id}">
      <div class="order-card-header">
        <div class="order-thumb-col">
          ${thumbnailUrl
            ? `<img src="${thumbnailUrl}" class="order-thumbnail" alt="" onerror="this.outerHTML='<div class=\\'order-thumbnail placeholder\\'>📦</div>'">`
            : `<div class="order-thumbnail placeholder">📦</div>`
          }
          ${order.isReplacement && !onShippedTab
            ? `<span class="order-ship-by order-ship-by-replacement">REPLACEMENT</span>`
            : (shipByStr && !onShippedTab ? `<span class="order-ship-by" style="color:${shipByColor}">${shipByStr}</span>` : '')}
        </div>
        <div class="order-main">
          <div class="order-title-line">
            <span class="order-title-text">${orderTitle}</span>
            ${isInternational ? '<span class="order-tag international">INTL</span>' : ''}
            ${order.platform ? `<span class="order-tag platform-tag platform-${order.platform}">${order.platform}</span>` : ''}
            ${deleteBtn}
          </div>
          ${items.length === 1 && items[0].variations && items[0].variations.length > 0 ? `
            <div class="variation-tags">
              ${items[0].variations.map((v, i) =>
                `<span class="variation-tag">${i === 0 && (items[0].quantity || 1) > 1 ? `${items[0].quantity}x ` : ''}${v}</span>`
              ).join('')}
            </div>
          ` : ''}
          ${items.length > 1 ? `
            <div class="variation-tags">
              ${items.map(item => {
                // Use AI-shortened name if available, otherwise fallback to truncate
                let itemName = item.shortName || item.title || 'Item';
                if (!item.shortName) {
                  if (itemName.includes('|')) itemName = itemName.split('|')[0].trim();
                  if (itemName.length > 20) itemName = itemName.substring(0, 18) + '...';
                }
                return `<span class="variation-tag">${itemName}</span>`;
              }).join('')}
            </div>
          ` : ''}
          <div class="order-subtitle">
            <span class="order-customer">${order.customerName || 'Unknown'}</span>
          </div>
        </div>
      </div>
      ${currentStatusTab === 'in-progress' ? `
        <div class="print-jobs-section">
          ${items.map((item, idx) => {
            const sku = item.sku || '';
            const orderQty = item.quantity || 1;
            const origIdx = item.__originalIndex != null ? item.__originalIndex : idx;
            // Validated: don't render the "cached" branch when the entry has
            // a null file — that would lock the UI to an empty plates panel
            // until the next re-render, even though populatePrintJobs below
            // would otherwise resolve it live.
            const mapHit = sku ? clientPrintJobs.get(sku) : null;
            const cached = isValidPrintJobCache(mapHit)
              ? mapHit
              : (sku && isValidPrintJobCache(item.printJob) ? item.printJob : null);
            if (cached) {
              if (sku && !clientPrintJobs.has(sku)) clientPrintJobs.set(sku, cached);
              const pp = item.partsProgress || null;
              return `
                <div class="print-jobs-panel" data-sku="${sku}" data-order-qty="${orderQty}" data-item-index="${origIdx}" data-rendered="1">
                  ${renderPrintJobsPanel(cached, sku, orderQty, pp, order.id, origIdx)}
                </div>
              `;
            }
            return `
              <div class="print-jobs-panel" data-sku="${sku}" data-order-qty="${orderQty}" data-item-index="${origIdx}">
                <div class="print-jobs-loading">Loading print jobs for ${sku || 'item'}…</div>
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}
      ${isExpandable && currentStatusTab !== 'in-progress' ? `<span class="expand-text" onclick="event.stopPropagation();">Expand ↓</span>` : ''}
      ${isExpandable && currentStatusTab !== 'in-progress' ? `
        <div class="order-card-body">
          <div class="order-items">
            ${items.map((item, idx) => {
              const origIdx = item.__originalIndex != null ? item.__originalIndex : idx;
              const isPrinted = order.printedItems && order.printedItems.includes(origIdx);
              // In "new" tab: blur printed items
              // In "in-progress" tab: blur unprinted items
              const shouldBlur = (currentStatusTab === 'new' && isPrinted) ||
                                 (currentStatusTab === 'in-progress' && !isPrinted);
              const itemThumb = item.imageUrl || item.thumbnail || null;
              const safeReprintTitle = String(item.shortName || item.title || item.sku || '')
                .replace(/'/g, "\\'");
              const reprintBtn = (currentStatusTab === 'printed' && item.sku)
                ? `<button class="btn btn-reprint"
                            onclick="event.stopPropagation(); openSendToPrinter('${item.sku}', '${safeReprintTitle}', '${order.id}', ${origIdx}, { reprintMode: true })"
                            title="Reprint a part for this item — does not change order status">🔄 Reprint</button>`
                : '';
              return `
              <div class="order-item ${shouldBlur ? 'item-blurred' : ''}" data-item-index="${origIdx}">
                ${itemThumb
                  ? `<img src="${itemThumb}" class="item-thumbnail" alt="" onerror="this.outerHTML='<div class=\\'item-thumbnail placeholder\\'>📦</div>'">`
                  : `<div class="item-thumbnail placeholder">📦</div>`
                }
                <div class="item-info">
                  <div class="item-title">${item.title || 'Item'}</div>
                  <div class="item-sku">${item.sku || 'NO SKU'}</div>
                  ${item.variations && item.variations.length > 0 ?
                    `<div class="item-variations">${item.variations.join(' · ')}</div>` : ''}
                </div>
                <div class="item-qty">×${item.quantity || 1}</div>
                ${reprintBtn}
              </div>
            `}).join('')}
          </div>
        </div>
      ` : ''}
      ${currentStatusTab === 'printed' ? `
        <div class="order-actions order-actions-footer">
          ${!isExpandable && items[0] && items[0].sku ? `
            <button class="btn btn-reprint"
                    onclick="event.stopPropagation(); openSendToPrinter('${items[0].sku}', '${String(items[0].shortName || items[0].title || items[0].sku || '').replace(/'/g, "\\'")}', '${order.id}', ${items[0].__originalIndex != null ? items[0].__originalIndex : 0}, { reprintMode: true })"
                    title="Reprint a part for this item — does not change order status">🔄 Reprint</button>
          ` : ''}
          <select class="order-package-select" onchange="updateOrderPackage('${order.id}', this.value); event.stopPropagation();">
            ${packageOptions}
          </select>
          <button class="btn btn-rates" onclick="getRates(new Set(['${order.id}'])); event.stopPropagation();">
            🚢 Rates
          </button>
        </div>
      ` : ''}
      ${currentStatusTab === 'shipped' ? (() => {
        const tn = order.trackingNumber || '';
        const tnSafe = tn.replace(/[^A-Za-z0-9]/g, '');
        const trackingRow = tnSafe
          ? `<div class="order-tracking-row">
               <span class="order-tracking-label">Tracking</span>
               <button type="button" class="order-tracking-pill" title="Click to copy"
                       onclick="event.stopPropagation(); copyTrackingNumber(this, '${tnSafe}');">${tnSafe}</button>
             </div>`
          : `<div class="order-tracking-row">
               <span class="order-tracking-label">Tracking</span>
               <span class="order-tracking-pill order-tracking-missing">No tracking</span>
             </div>`;
        const reprintDisabled = tnSafe ? '' : 'disabled';
        return `
        ${trackingRow}
        <div class="order-actions order-actions-footer">
          <button class="btn btn-reprint" ${reprintDisabled}
                  onclick="event.stopPropagation(); reprintLabel('${order.id}', '${tnSafe}');"
                  title="Reprint the saved shipping label on the Rollo">🏷️ Reprint Label</button>
          <button class="btn btn-reprint"
                  onclick="event.stopPropagation(); reprintParts('${order.id}');"
                  title="Reprint parts for this order">🔄 Reprint Parts</button>
        </div>
        `;
      })() : ''}
    </div>
  `;
}

// Render inventory
function renderInventory() {
  const container = document.getElementById('inventory-list');
  const emptyState = document.getElementById('inventory-empty');

  const hasSpare = Array.isArray(spareParts) && spareParts.length > 0;
  const hasFilament = state.inventory && state.inventory.length > 0;

  if (!hasSpare && !hasFilament) {
    if (container) container.style.display = 'none';
    if (emptyState) emptyState.style.display = 'block';
    return;
  }

  if (container) container.style.display = 'block';
  if (emptyState) emptyState.style.display = 'none';

  if (!container) return;

  const spareHtml = hasSpare ? renderSparePartsByProduct(spareParts) : '';

  const filamentHtml = hasFilament ? `
    <div class="inventory-section">
      <h3 class="inventory-section-title">Filament Requests <span class="inventory-section-count">${state.inventory.length}</span></h3>
      <div class="inventory-grid">
        ${state.inventory.map(item => renderFilamentCard(item)).join('')}
      </div>
    </div>
  ` : '';

  container.innerHTML = spareHtml + filamentHtml;

  bindSparePartActions();

  updateLastSync();
}

// Group the flat spare-parts list by product. A part that belongs to multiple
// products shows up under each — it's physically one pile, but this is the
// natural "where would I go looking for it" view. Parts whose BOM has been
// deleted or never existed land in an "Uncategorized" group at the bottom.
function renderSparePartsByProduct(parts) {
  const byProduct = new Map();  // productKey → { name, sku, items: [] }
  const UNCAT = '__uncategorized__';

  for (const part of parts) {
    const products = part.products && part.products.length > 0
      ? part.products
      : [{ id: UNCAT, name: 'Uncategorized', sku: null }];
    for (const prod of products) {
      const key = prod.id != null ? String(prod.id) : UNCAT;
      if (!byProduct.has(key)) {
        byProduct.set(key, { id: prod.id, name: prod.name || 'Unknown', sku: prod.sku || null, items: [] });
      }
      byProduct.get(key).items.push(part);
    }
  }

  // Sort: real products alphabetically, Uncategorized last.
  const groups = [...byProduct.values()].sort((a, b) => {
    if (a.id === UNCAT) return 1;
    if (b.id === UNCAT) return -1;
    return a.name.localeCompare(b.name);
  });

  const totalParts = parts.length;
  const totalUnits = parts.reduce((s, p) => s + (p.count || 0), 0);

  const groupsHtml = groups.map(g => {
    const totalForGroup = g.items.reduce((s, p) => s + (p.count || 0), 0);
    const rows = g.items.map(p => renderSparePartDisplayRow(p)).join('');
    const skuBadge = g.sku ? `<span class="spare-group-sku">${g.sku}</span>` : '';
    return `
      <div class="spare-group">
        <div class="spare-group-header">
          <span class="spare-group-name">${g.name}</span>
          ${skuBadge}
          <span class="spare-group-count">${g.items.length} part${g.items.length === 1 ? '' : 's'} · ${totalForGroup} unit${totalForGroup === 1 ? '' : 's'}</span>
        </div>
        <div class="spare-group-body">${rows}</div>
      </div>
    `;
  }).join('');

  return `
    <div class="inventory-section">
      <h3 class="inventory-section-title">Spare Printed Parts <span class="inventory-section-count">${totalParts} part${totalParts === 1 ? '' : 's'} · ${totalUnits} unit${totalUnits === 1 ? '' : 's'}</span></h3>
      <div class="spare-groups">${groupsHtml}</div>
    </div>
  `;
}

// --- Spare part row rendering + inline edit ---------------------------------

function spareEscapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderSparePartDisplayRow(p) {
  const low = p.count < 2;
  const pid = spareEscapeHtml(p.partId);
  const swatch = p.color
    ? `<span class="spare-swatch" title="${spareEscapeHtml(p.color)}" style="background:${spareColorToBg(p.color)}" data-color-hex="${spareColorToBg(p.color)}" data-color-name="${spareEscapeHtml(p.color)}"></span>`
    : '<span class="spare-swatch" style="background:#333"></span>';
  const metaText = [p.color, p.material].filter(Boolean).join(' · ');
  return `
    <div class="spare-part-row ${low ? 'low' : ''}" data-part-id="${pid}">
      ${swatch}
      <span class="spare-part-name" data-thumb-part="${pid}" data-thumb-name="${spareEscapeHtml(p.name || p.partId)}">${spareEscapeHtml(p.name || p.partId)}</span>
      <span class="spare-part-id">${pid}</span>
      <span class="spare-part-meta">${spareEscapeHtml(metaText)}</span>
      <span class="spare-part-count">×${p.count}</span>
      <span class="spare-part-actions">
        ${userCapabilities.isAdmin ? `
        <button type="button" class="spare-part-action" data-action="edit" title="Edit" aria-label="Edit part">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z"/></svg>
        </button>
        <button type="button" class="spare-part-action spare-part-action--danger" data-action="delete" title="Delete" aria-label="Delete part">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/></svg>
        </button>` : ''}
      </span>
    </div>
  `;
}

function renderSparePartEditRow(p) {
  const pid = spareEscapeHtml(p.partId);
  return `
    <div class="spare-part-row is-editing" data-part-id="${pid}">
      <span class="spare-swatch spare-edit-swatch" style="background:${spareColorToBg(p.color)}"></span>
      <input class="spare-edit-input spare-edit-name" data-field="name" value="${spareEscapeHtml(p.name || '')}" placeholder="Name">
      <span class="spare-part-id">${pid}</span>
      <input class="spare-edit-input spare-edit-color" data-field="color" value="${spareEscapeHtml(p.color || '')}" placeholder="Color">
      <input class="spare-edit-input spare-edit-material" data-field="material" value="${spareEscapeHtml(p.material || '')}" placeholder="Material">
      <label class="spare-edit-delta" title="Positive adds to stock, negative removes">
        <span class="spare-edit-delta-label">Adjust</span>
        <input type="number" class="spare-edit-delta-input" data-field="delta" value="0" step="1">
      </label>
      <span class="spare-part-count" title="Current stock">×${p.count}</span>
      <span class="spare-part-actions">
        <button type="button" class="spare-part-action spare-part-action--save" data-action="save" title="Save" aria-label="Save changes">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        </button>
        <button type="button" class="spare-part-action" data-action="cancel" title="Cancel" aria-label="Cancel edit">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </span>
    </div>
  `;
}

// Look up an in-memory spareParts entry by partId. The same part can appear
// under multiple product groups in the DOM, so we key off the data and keep
// a single source of truth instead of reading text back out of the row.
function findSparePart(partId) {
  return spareParts.find(x => x.partId === partId) || null;
}

// Swap every DOM row that matches partId (same part can appear in multiple
// product groups) to the given HTML. Keeps the groups consistent.
function replaceSparePartRows(partId, html) {
  const selector = `.spare-part-row[data-part-id="${(window.CSS && CSS.escape) ? CSS.escape(partId) : partId}"]`;
  const nodes = document.querySelectorAll(selector);
  nodes.forEach(node => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html.trim();
    node.replaceWith(wrapper.firstElementChild);
  });
}

function enterSparePartEditMode(partId) {
  const part = findSparePart(partId);
  if (!part) return;
  replaceSparePartRows(partId, renderSparePartEditRow(part));
  const first = document.querySelector(`.spare-part-row.is-editing[data-part-id="${(window.CSS && CSS.escape) ? CSS.escape(partId) : partId}"] .spare-edit-name`);
  if (first) { first.focus(); first.select(); }
}

function exitSparePartEditMode(partId) {
  const part = findSparePart(partId);
  if (!part) return;
  replaceSparePartRows(partId, renderSparePartDisplayRow(part));
}

async function saveSparePartEdit(partId) {
  // Read the edit inputs from the first matching row (all duplicates share the
  // same values since they were rendered from the same source).
  const sel = (window.CSS && CSS.escape) ? CSS.escape(partId) : partId;
  const row = document.querySelector(`.spare-part-row.is-editing[data-part-id="${sel}"]`);
  if (!row) return;
  const getVal = (f) => {
    const el = row.querySelector(`[data-field="${f}"]`);
    return el ? el.value : undefined;
  };
  const payload = {
    name: getVal('name'),
    color: getVal('color'),
    material: getVal('material'),
  };
  const deltaRaw = getVal('delta');
  const deltaNum = deltaRaw === undefined || deltaRaw === '' ? 0 : Number(deltaRaw);
  if (Number.isFinite(deltaNum) && deltaNum !== 0) payload.delta = deltaNum;

  try {
    const res = await fetch(`${API_BASE}/api/inventory/spare-parts/${encodeURIComponent(partId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    await fetchSpareParts();
    renderInventory();
  } catch (e) {
    alert('Save failed: ' + e.message);
  }
}

async function deleteSparePart(partId) {
  try {
    const res = await fetch(`${API_BASE}/api/inventory/spare-parts/${encodeURIComponent(partId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    await fetchSpareParts();
    renderInventory();
  } catch (e) {
    alert('Delete failed: ' + e.message);
  }
}

// Single delegated listener on the inventory container. Survives re-renders
// because it's attached to the long-lived #inventory-list wrapper, not the
// rows themselves (which get replaced whenever we re-render).
function bindSparePartActions() {
  const root = document.getElementById('inventory-list');
  if (!root || root.dataset.sparePartActionsBound === '1') return;
  root.dataset.sparePartActionsBound = '1';

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const row = btn.closest('.spare-part-row[data-part-id]');
    if (!row) return;
    const partId = row.dataset.partId;
    const action = btn.dataset.action;
    if (action === 'edit') enterSparePartEditMode(partId);
    else if (action === 'cancel') exitSparePartEditMode(partId);
    else if (action === 'save') saveSparePartEdit(partId);
    else if (action === 'delete') deleteSparePart(partId);
  });

  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    const input = e.target.closest('.spare-edit-input');
    if (!input) return;
    const row = input.closest('.spare-part-row.is-editing[data-part-id]');
    if (!row) return;
    e.preventDefault();
    if (e.key === 'Enter') saveSparePartEdit(row.dataset.partId);
    else exitSparePartEditMode(row.dataset.partId);
  });
}

// Filament-color hex map populated from the live parts_list (3d_filament
// rows). Refreshed by loadSpareFilamentColors so a newly-added filament
// (e.g. "Olive Green") shows its real hex on spare-part swatches without
// requiring a code change to the hardcoded palette.
//
// Persisted to localStorage so swatch colors render synchronously on reload
// and a stale map is refreshed on the next fetch instead of every tab visit.
let spareFilamentColorMap = null;
let spareFilamentColorsLoading = null;
const FILAMENT_COLOR_LS_KEY = 'pm:filamentColors:v1';

(function hydrateFilamentColorCache() {
  try {
    const raw = localStorage.getItem(FILAMENT_COLOR_LS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.expiresAt || parsed.expiresAt < Date.now()) return;
    spareFilamentColorMap = new Map(Object.entries(parsed.map || {}));
  } catch { /* ignore corrupt cache */ }
})();

function loadSpareFilamentColors() {
  if (spareFilamentColorsLoading) return spareFilamentColorsLoading;
  spareFilamentColorsLoading = fetch('/api/catalog/parts_list')
    .then(r => r.ok ? r.json() : { rows: [] })
    .then(data => {
      const map = new Map();
      for (const r of (data.rows || [])) {
        if (r.category !== '3d_filament' || !r.color || !r.hex) continue;
        const key = r.color.toLowerCase().trim();
        if (!map.has(key)) {
          const hex = r.hex.startsWith('#') ? r.hex : '#' + r.hex;
          map.set(key, hex.slice(0, 7));
        }
      }
      spareFilamentColorMap = map;
      try {
        localStorage.setItem(FILAMENT_COLOR_LS_KEY, JSON.stringify({
          map: Object.fromEntries(map.entries()),
          expiresAt: Date.now() + CACHE_TTL_MS,
        }));
      } catch { /* quota — drop the write */ }
      // Re-render so swatches that landed on the fallback flip to their
      // real hex now that the map is populated.
      if (typeof renderInventory === 'function') renderInventory();
      if (currentStatusTab === 'new' && typeof renderOrders === 'function') {
        // Color chart was painted with fallback hexes — repaint with real ones.
        const allOrdersRaw = [...(state.orders.etsy || []), ...(state.orders.ebay || []), ...(state.orders.medusa || [])];
        const newOrders = allOrdersRaw.filter(o => (o.items || []).some(it => itemColumn(o, it) === 'new'));
        renderColorsChart(newOrders);
      }
    })
    .catch(() => { spareFilamentColorMap = spareFilamentColorMap || new Map(); });
  return spareFilamentColorsLoading;
}

function spareColorToBg(name) {
  const key = (name || '').toLowerCase().trim();
  if (!key) return '#555';
  // Live inventory wins — every color the user has actually stocked maps
  // to the hex they entered. Kick off the fetch on the first miss so
  // later renders pick it up.
  if (spareFilamentColorMap) {
    const hit = spareFilamentColorMap.get(key);
    if (hit) return hit;
  } else {
    loadSpareFilamentColors();
  }
  // Fallback for the brief window before the fetch resolves, and for any
  // color we don't stock as filament (e.g. spare hardware in misc colors).
  const PALETTE = {
    red: '#cc1111', black: '#000', white: '#fff', pink: '#ff66cc',
    blue: '#1144cc', 'light blue': '#88ccff', yellow: '#ffee44',
    gray: '#888', silver: '#c8c8c8', green: '#22aa44', orange: '#ff7722',
    purple: '#8844cc', brown: '#884422', gold: '#ead24d',
  };
  return PALETTE[key] || '#555';
}

function renderFilamentCard(item) {
  // Legacy path — kept as a function so renderInventory's layout stays tidy.
  const prev = renderLegacyFilamentCard(item);
  return prev;
}

function renderLegacyFilamentCard(item) {
  const isLow = item.stock < 5;
  return `
    <div class="inventory-card ${isLow ? 'low-stock' : ''}">
      <div class="inventory-header">
        <div class="inventory-name">${item.name}</div>
        <span class="stock-badge ${isLow ? 'low' : 'ok'}">
          ${isLow ? '⚠️ LOW' : '✓ OK'}
        </span>
      </div>
      <div class="inventory-details">
        <div class="inventory-row">
          <span class="inventory-label">Stock</span>
          <span class="inventory-value">${item.stock || 0}</span>
        </div>
        ${item.sku ? `
          <div class="inventory-row">
            <span class="inventory-label">SKU</span>
            <span class="inventory-value">${item.sku}</span>
          </div>
        ` : ''}
        ${item.location ? `
          <div class="inventory-row">
            <span class="inventory-label">Location</span>
            <span class="inventory-value">${item.location}</span>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

// Update last sync display
function updateLastSync() {
  const el = document.getElementById('last-sync-info');
  if (!el) return;

  const times = [state.lastSync.orders, state.lastSync.inventory].filter(Boolean);
  if (times.length === 0) {
    el.textContent = 'Last sync: Never';
    return;
  }

  const latest = new Date(Math.max(...times.map(t => new Date(t))));
  const now = new Date();
  const diff = Math.floor((now - latest) / 1000 / 60);

  let timeStr = '';
  if (diff < 1) timeStr = 'just now';
  else if (diff < 60) timeStr = `${diff}m ago`;
  else if (diff < 1440) timeStr = `${Math.floor(diff / 60)}h ago`;
  else timeStr = `${Math.floor(diff / 1440)}d ago`;

  el.textContent = `Last sync: ${timeStr}`;
}

// Initialize page-specific functions
window.initOrdersPage = async function() {
  await Promise.all([fetchState(), fetchConfig(), fetchActiveJobs(), fetchUserCapabilities(), fetchPackageSuggestions()]);

  // Populate bulk package dropdown
  populatePackageDropdowns();

  // Render orders
  renderOrders();

  // Poll active jobs separately so the confirm prompts appear promptly after
  // a printer FINISH without waiting for a full 30s state refresh.
  setInterval(async () => {
    await fetchActiveJobs();
    if (document.querySelector('.print-jobs-panel')) renderOrders();
  }, 10000);

  // Setup status tab click handlers
  document.querySelectorAll('.status-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      switchStatusTab(tab.dataset.status);
    });
  });

  // Setup event listeners
  const syncBtn = document.getElementById('sync-orders');
  if (syncBtn) {
    syncBtn.addEventListener('click', syncOrders);
  }

  // Sort dropdown
  const sortSelect = document.getElementById('sort-orders');
  if (sortSelect) {
    sortSelect.addEventListener('change', (e) => {
      currentSortOrder = e.target.value;
      renderOrders();
    });
  }

  // Select all checkboxes for both tabs
  const selectAllCheckbox = document.getElementById('select-all-orders');
  if (selectAllCheckbox) {
    selectAllCheckbox.addEventListener('change', toggleSelectAll);
  }
  const selectAllInProgressCheckbox = document.getElementById('select-all-in-progress');
  if (selectAllInProgressCheckbox) {
    selectAllInProgressCheckbox.addEventListener('change', toggleSelectAll);
  }
  const selectAllShippedCheckbox = document.getElementById('select-all-shipped');
  if (selectAllShippedCheckbox) {
    selectAllShippedCheckbox.addEventListener('change', toggleSelectAll);
  }

  // Send to Printer button (New tab) — moves selected items to In Progress.
  const sendToPrinterBtn = document.getElementById('bulk-send-to-printer');
  if (sendToPrinterBtn) {
    sendToPrinterBtn.addEventListener('click', () => {
      sendToPrinter();
    });
  }

  // Print Packing Slips button (New tab) — fires the slip print to Brother
  // and, on success, advances the selected orders into In Progress so the
  // operator's board reflects that the order is now being worked on even
  // though no 3D print job has been queued yet.
  const printSlipsNewBtn = document.getElementById('bulk-print-slips-new');
  if (printSlipsNewBtn) {
    printSlipsNewBtn.addEventListener('click', () => printSlipsAndMoveToInProgress());
  }

  const bulkRatesBtn = document.getElementById('bulk-get-rates-printed');
  if (bulkRatesBtn) {
    bulkRatesBtn.addEventListener('click', () => {
      getRates(selectedOrders);
    });
  }

  // Return to New button (In Progress tab)
  const returnToNewBtn = document.getElementById('bulk-return-to-new');
  if (returnToNewBtn) {
    returnToNewBtn.addEventListener('click', () => {
      returnToNew();
    });
  }

  // Mark Printed (In Progress → Printed)
  const markPrintedBtn = document.getElementById('bulk-mark-printed');
  if (markPrintedBtn) {
    markPrintedBtn.addEventListener('click', () => bulkSetPrintStatus('printed'));
  }

  // Print Packing Slips (In Progress tab)
  const printSlipsBtn = document.getElementById('bulk-print-slips');
  if (printSlipsBtn) {
    printSlipsBtn.addEventListener('click', () => openPackingSlipsForSelection());
  }

  // Return to In Progress (Printed → In Progress)
  const returnToProgressBtn = document.getElementById('bulk-return-to-progress');
  if (returnToProgressBtn) {
    returnToProgressBtn.addEventListener('click', () => bulkSetPrintStatus('in-progress'));
  }

  // Reprint Packing Slip (Printed tab) — re-sends to Brother @ PrintPi.
  const reprintSlipBtn = document.getElementById('bulk-reprint-slip');
  if (reprintSlipBtn) {
    reprintSlipBtn.addEventListener('click', () => reprintPackingSlipsForSelection('bulk-reprint-slip'));
  }

  // Reprint Packing Slip (Shipped tab) — same flow as the Printed-tab button.
  const reprintSlipShippedBtn = document.getElementById('bulk-reprint-slip-shipped');
  if (reprintSlipShippedBtn) {
    reprintSlipShippedBtn.addEventListener('click', () => reprintPackingSlipsForSelection('bulk-reprint-slip-shipped'));
  }

  // Reprint Labels (Shipped tab) — bulk-reprints saved label PDFs on the Rollo.
  const reprintLabelsBtn = document.getElementById('bulk-reprint-labels');
  if (reprintLabelsBtn) {
    reprintLabelsBtn.addEventListener('click', () => bulkReprintLabels());
  }

  // Schedule USPS Pickup (Printed tab) — opens the day/count/weight modal.
  const schedulePickupBtn = document.getElementById('bulk-schedule-pickup');
  if (schedulePickupBtn) {
    schedulePickupBtn.addEventListener('click', () => openSchedulePickupModal());
  }

  // Show bulk actions bar
  updateBulkActionsUI();
};

// USPS Schedule-Pickup Modal --------------------------------------------------
// Collects day-of-week + package count + weight, then POSTs to
// /api/usps/schedule-pickup which drives the public USPS form via Puppeteer.
// Pickup is always for USPS Ground Advantage at our preset shop address.
function openSchedulePickupModal() {
  if (document.getElementById('schedule-pickup-modal')) return;

  // Mon–Sat only. USPS doesn't offer Sunday pickups; per the calendar's
  // greyed-out Sunday cells, picking one would always fail at Step 3.
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayButtons = days.map(d =>
    `<button type="button" class="pickup-day-btn" data-day="${d}">${d.slice(0, 3)}</button>`
  ).join('');

  const modal = document.createElement('div');
  modal.id = 'schedule-pickup-modal';
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal-content" style="max-width: 480px;">
      <div class="modal-header">
        <h3>📮 Schedule USPS Pickup</h3>
        <button class="modal-close" onclick="closeSchedulePickupModal()">✕</button>
      </div>
      <div class="modal-body">
        <p style="margin-top: 0; color: #666;">Pickup uses the address configured by the server operator. USPS Ground Advantage only.</p>

        <label style="display:block; margin-top:16px; font-weight:600;">Pickup day</label>
        <div class="pickup-day-grid" style="display:grid; grid-template-columns:repeat(7,1fr); gap:6px; margin-top:8px;">
          ${dayButtons}
        </div>
        <div id="pickup-day-resolved" style="margin-top:6px; font-size:0.85em; color:#666; min-height:1.2em;"></div>

        <label for="pickup-count" style="display:block; margin-top:16px; font-weight:600;">Number of packages</label>
        <input type="number" id="pickup-count" min="1" value="1" style="width:100%; padding:8px; box-sizing:border-box;">

        <label for="pickup-weight" style="display:block; margin-top:16px; font-weight:600;">Total weight (lbs)</label>
        <input type="number" id="pickup-weight" min="1" step="1" value="1" style="width:100%; padding:8px; box-sizing:border-box;">

        <div id="pickup-status" style="margin-top:16px; font-size:0.9em;"></div>
      </div>
      <div class="modal-footer">
        <button class="btn" onclick="closeSchedulePickupModal()">Cancel</button>
        <button id="pickup-submit-btn" class="btn btn-primary" disabled>Schedule Pickup</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  let selectedDay = null;
  const submitBtn = modal.querySelector('#pickup-submit-btn');
  const resolved = modal.querySelector('#pickup-day-resolved');

  // Grid is 6 columns now (Mon–Sat). Override the inline 7-col template.
  const grid = modal.querySelector('.pickup-day-grid');
  if (grid) grid.style.gridTemplateColumns = 'repeat(6,1fr)';

  modal.querySelectorAll('.pickup-day-btn').forEach(btn => {
    btn.style.cssText = 'padding:10px 6px; border:1px solid #ccc; background:#fff; border-radius:4px; cursor:pointer; font-weight:600;';
    btn.addEventListener('click', () => {
      selectedDay = btn.dataset.day;
      modal.querySelectorAll('.pickup-day-btn').forEach(b => {
        b.style.background = '#fff';
        b.style.color = '#000';
        b.style.borderColor = '#ccc';
      });
      btn.style.background = '#1a3a8f';
      btn.style.color = '#fff';
      btn.style.borderColor = '#1a3a8f';
      const d = nextOccurrenceOfDay(selectedDay);
      resolved.textContent = `Next ${selectedDay}: ${d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })}`;
      submitBtn.disabled = false;
    });
  });

  submitBtn.addEventListener('click', async () => {
    const packageCount = parseInt(modal.querySelector('#pickup-count').value, 10);
    const weightLbs = parseFloat(modal.querySelector('#pickup-weight').value);
    if (!selectedDay || !(packageCount >= 1) || !(weightLbs > 0)) {
      alert('Pick a day and enter valid package count + weight');
      return;
    }
    const statusEl = modal.querySelector('#pickup-status');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Scheduling…';
    statusEl.style.color = '#666';
    statusEl.textContent = 'Driving USPS form via Chrome — this can take ~30s. Watch the browser window.';

    try {
      const resp = await fetch('/api/usps/schedule-pickup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dayOfWeek: selectedDay, packageCount, weightLbs }),
      });
      const data = await resp.json();
      if (data.ok) {
        statusEl.style.color = '#0a7d2f';
        statusEl.innerHTML = `✓ Pickup scheduled for ${data.pickupDate}` +
          (data.confirmation ? ` (confirmation ${data.confirmation})` : '');
        submitBtn.textContent = 'Done';
      } else {
        statusEl.style.color = '#c00';
        statusEl.textContent = `Failed${data.step ? ` at ${data.step}` : ''}: ${data.error || 'unknown error'}`;
        submitBtn.disabled = false;
        submitBtn.textContent = 'Retry';
      }
    } catch (e) {
      statusEl.style.color = '#c00';
      statusEl.textContent = `Request failed: ${e.message}`;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Retry';
    }
  });
}

function closeSchedulePickupModal() {
  const m = document.getElementById('schedule-pickup-modal');
  if (m) m.remove();
}

// Mirrors usps-pickup-browser's nextOccurrenceOf — kept in sync so the
// preview date in the UI matches what the backend will actually use.
function nextOccurrenceOfDay(dayName) {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const targetIdx = days.indexOf(dayName);
  const now = new Date();
  let diff = (targetIdx - now.getDay() + 7) % 7;
  if (diff === 0) diff = 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff);
}

// Generic bulk status setter for selected orders/items.
async function bulkSetPrintStatus(printStatus) {
  const orderIds = Array.from(selectedOrders);
  const itemSelections = {};
  selectedItems.forEach(key => {
    const [id, idxStr] = key.split(':');
    if (!itemSelections[id]) itemSelections[id] = [];
    itemSelections[id].push(parseInt(idxStr, 10));
  });
  if (orderIds.length === 0 && Object.keys(itemSelections).length === 0) {
    alert('Nothing selected.');
    return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/orders/print-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderIds, itemSelections, printStatus }),
    });
    if (!res.ok) throw new Error('Failed to update status');
    selectedOrders.clear();
    selectedItems.clear();
    await fetchState();
    renderOrders();
  } catch (e) {
    alert(e.message);
  }
}

window.initInventoryPage = function() {
  Promise.all([fetchState(), fetchSpareParts()]).then(() => {
    renderInventory();
  });

  const syncBtn = document.getElementById('sync-inventory');
  if (syncBtn) {
    syncBtn.addEventListener('click', syncInventory);
  }

  const addBtn = document.getElementById('add-spare-part');
  if (addBtn) {
    addBtn.addEventListener('click', openAddPartPicker);
  }
  bindAddPartPicker();
};

// --- Add Part picker --------------------------------------------------------
// Loads the 3D-printed parts catalog (parts table where category='3d_filament'),
// dedupes by part_id (the same printable part can appear under multiple BOMs),
// and lets the user pick one + a quantity to add to spare-parts inventory.
let addPartCatalog = null;          // dedupe-by-part_id list, lazy-loaded
let addPartFiltered = [];           // current filter result driving the list
let addPartSelectedId = null;       // selected catalog row's part_id

async function loadAddPartCatalog() {
  if (addPartCatalog) return addPartCatalog;
  const res = await fetch(`${API_BASE}/api/catalog/parts`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { rows } = await res.json();
  // Dedupe by part_id — the same printable part can be referenced in many
  // product BOMs, but spare-parts stock is keyed by part_id alone.
  const byPartId = new Map();
  for (const r of rows || []) {
    if (r.category !== '3d_filament') continue;
    if (!r.part_id) continue;
    if (r.parts_list_id) continue;  // skip parts_list mirrors (not 3D-printed originals)
    if (!byPartId.has(r.part_id)) {
      byPartId.set(r.part_id, {
        partId: r.part_id,
        name: r.name || r.part_id,
        color: r.color || null,
        material: r.material || null,
      });
    }
  }
  addPartCatalog = [...byPartId.values()].sort((a, b) => a.name.localeCompare(b.name));
  return addPartCatalog;
}

async function openAddPartPicker() {
  const overlay = document.getElementById('add-part-overlay');
  const searchEl = document.getElementById('add-part-search');
  const qtyEl = document.getElementById('add-part-qty');
  const confirmBtn = document.getElementById('add-part-confirm');
  if (!overlay) return;

  addPartSelectedId = null;
  if (searchEl) searchEl.value = '';
  if (qtyEl) qtyEl.value = '1';
  if (confirmBtn) confirmBtn.disabled = true;
  overlay.style.display = 'flex';
  if (searchEl) searchEl.focus();

  try {
    await loadAddPartCatalog();
    renderAddPartList('');
  } catch (e) {
    const list = document.getElementById('add-part-list');
    if (list) list.innerHTML = `<div class="bom-add-empty">Failed to load: ${spareEscapeHtml(e.message)}</div>`;
  }
}

function closeAddPartPicker() {
  const overlay = document.getElementById('add-part-overlay');
  if (overlay) overlay.style.display = 'none';
  addPartSelectedId = null;
}

function renderAddPartList(term) {
  const list = document.getElementById('add-part-list');
  if (!list || !addPartCatalog) return;
  const t = (term || '').trim().toLowerCase();
  addPartFiltered = !t
    ? addPartCatalog
    : addPartCatalog.filter(p => {
        const hay = [p.partId, p.name, p.color, p.material].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(t);
      });

  if (addPartFiltered.length === 0) {
    list.innerHTML = '<div class="bom-add-empty">No parts match.</div>';
    return;
  }

  list.innerHTML = addPartFiltered.map(p => {
    const isSel = p.partId === addPartSelectedId;
    const sub = [p.partId, p.material, p.color].filter(Boolean).join(' · ');
    return `<div class="bom-add-row ${isSel ? 'selected' : ''}" data-part-id="${spareEscapeHtml(p.partId)}">
      <div class="bom-add-row-main">
        <div class="bom-add-row-name">${spareEscapeHtml(p.name)}</div>
        <div class="bom-add-row-sub">${spareEscapeHtml(sub)}</div>
      </div>
    </div>`;
  }).join('');
}

function bindAddPartPicker() {
  const overlay = document.getElementById('add-part-overlay');
  const searchEl = document.getElementById('add-part-search');
  const list = document.getElementById('add-part-list');
  const closeBtn = document.getElementById('add-part-close');
  const cancelBtn = document.getElementById('add-part-cancel');
  const confirmBtn = document.getElementById('add-part-confirm');
  if (!overlay) return;

  if (closeBtn) closeBtn.addEventListener('click', closeAddPartPicker);
  if (cancelBtn) cancelBtn.addEventListener('click', closeAddPartPicker);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeAddPartPicker();
  });

  if (searchEl) {
    searchEl.addEventListener('input', () => renderAddPartList(searchEl.value));
  }

  if (list) {
    list.addEventListener('click', (e) => {
      const row = e.target.closest('.bom-add-row[data-part-id]');
      if (!row) return;
      addPartSelectedId = row.dataset.partId;
      list.querySelectorAll('.bom-add-row.selected').forEach(el => el.classList.remove('selected'));
      row.classList.add('selected');
      if (confirmBtn) confirmBtn.disabled = false;
    });
  }

  if (confirmBtn) {
    confirmBtn.addEventListener('click', confirmAddPart);
  }
}

async function confirmAddPart() {
  if (!addPartSelectedId || !addPartCatalog) return;
  const part = addPartCatalog.find(p => p.partId === addPartSelectedId);
  if (!part) return;
  const qtyEl = document.getElementById('add-part-qty');
  const qty = Math.max(1, parseInt(qtyEl?.value, 10) || 1);
  const confirmBtn = document.getElementById('add-part-confirm');
  if (confirmBtn) confirmBtn.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/api/inventory/spare-parts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partId: part.partId,
        name: part.name,
        color: part.color,
        material: part.material,
        count: qty,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    closeAddPartPicker();
    await fetchSpareParts();
    renderInventory();
  } catch (e) {
    if (confirmBtn) confirmBtn.disabled = false;
    alert('Add failed: ' + e.message);
  }
}

let spareParts = [];
async function fetchSpareParts() {
  try {
    const res = await fetch(`${API_BASE}/api/inventory/spare-parts`);
    if (!res.ok) return;
    const data = await res.json();
    spareParts = Array.isArray(data.parts) ? data.parts : [];
  } catch (e) {
    console.error('Failed to load spare parts:', e);
    spareParts = [];
  }
}

// Initialize on page load
window.addEventListener('DOMContentLoaded', async () => {
  await fetchState();

  const path = window.location.pathname;

  if (path === '/' || path === '/index.html') {
    // Dashboard page has its own init in dashboard.js (window selector, KPIs,
    // per-printer cards, sparkline). We still refresh state in the background
    // so printers.js's ribbon pills stay in sync, but the old 4-tile grid +
    // sync-all binding moved to dashboard.js.
  }

  // Auto-refresh every 30 seconds
  setInterval(async () => {
    await Promise.all([fetchState(), fetchActiveJobs()]);
    refreshCurrentPage();
  }, 30000);
});
