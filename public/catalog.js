/**
 * Catalog Database Editor
 * Full CRUD UI for the Mission Control product catalog SQLite database.
 */

(function () {
  'use strict';

  // Per-page override hook. Set window.CATALOG_PAGE_CONFIG before this script
  // loads to reuse the catalog editor on another page (e.g. inventory.html)
  // with a different set of tables. Without it we fall through to the
  // database-page defaults below.
  //   schemas      — full TABLE_SCHEMAS map (replaces the defaults)
  //   defaultTable — which tab to load first
  const PAGE_CFG = (typeof window !== 'undefined' && window.CATALOG_PAGE_CONFIG) || {};

  // Table schemas: column definitions for each table
  const DEFAULT_TABLE_SCHEMAS = {
    products: {
      columns: ['sku', 'game', 'name', 'variant1', 'variant2', 'is_bundle', 'scale', 'author', 'file_path', 'cost_grams', 'cost', 'updated_at'],
      editable: ['sku', 'game', 'name', 'variant1', 'variant2', 'is_bundle', 'scale', 'author', 'file_path'],
      bulkEditable: ['game', 'variant1', 'variant2', 'is_bundle', 'author'],
      required: ['name'],
      types: { scale: 'number', is_bundle: 'boolean' },
      defaults: { game: 'other', is_bundle: 0 },
      columnLabels: { file_path: 'File Path', cost_grams: 'Filament', cost: 'Cost', is_bundle: 'Bundle' },
      // Fields rendered as a dropdown of Mission Control users. author is
      // the royalty-attribution hook: royalties.html filters each user's
      // statement to the products whose author matches their username.
      userDropdown: ['author'],
    },
    parts: {
      columns: ['part_id', 'name', 'material', 'color', 'file_path', 'updated_at'],
      editable: ['part_id', 'name', 'color', 'material', 'file_path'],
      bulkEditable: ['material', 'color'],
      required: ['name'],
      types: { notes: 'textarea' },
      defaults: {},
      selectFrom: {
        color: { table: 'parts_list', filter: { category: '3d_filament' }, valueCol: 'color', displayCol: 'name' },
        material: { table: 'parts_list', filter: { category: '3d_filament' }, valueCol: 'material', displayCol: 'material', unique: true },
      },
      // product hover card shown on part name instead of separate column
      partProductHover: true,
      columnLabels: { name: 'Part Name' },
    },
    product_parts: {
      columns: ['id', 'product_id', 'part_id', 'quantity', 'notes'],
      editable: ['product_id', 'part_id', 'quantity', 'notes'],
      required: ['product_id', 'part_id'],
      types: { product_id: 'number', part_id: 'number', quantity: 'number', notes: 'textarea' },
      defaults: { quantity: 1 },
      fk: {
        product_id: { table: 'products', display: 'name' },
        part_id: { table: 'parts', display: 'name' },
      },
      customRender: 'bom',
    },
    parts_list: {
      columns: ['merchant_id', 'name', 'category', 'brand', 'color', 'material', 'price_per_unit', 'notes', 'updated_at'],
      editable: ['merchant_id', 'name', 'category', 'brand', 'color', 'hex', 'material', 'price_per_unit', 'notes'],
      required: ['name', 'category'],
      types: { notes: 'textarea', price_per_unit: 'number' },
      defaults: { category: '3d_filament' },
      columnLabels: { merchant_id: 'Merchant ID', brand: 'Supplier', price_per_unit: 'Price / Unit' },
      // Columns rendered as "dropdown of distinct values in this table
      // plus a '+ Create new' option". Lets the operator pick an existing
      // category / supplier / color / material without retyping, but
      // still create a new one without leaving the add-row modal.
      selfDropdown: ['category', 'brand', 'color', 'material'],
    },
  };

  const TABLE_SCHEMAS = PAGE_CFG.schemas || DEFAULT_TABLE_SCHEMAS;

  let currentTable = PAGE_CFG.defaultTable || 'products';
  let tableData = {};
  let fkCache = {}; // Cache for foreign key lookups
  let searchTerm = '';
  let sortColumn = null;
  let sortAsc = true;
  let currentPage = 1;
  const PAGE_SIZE = 50;
  let groupVariants = false;
  const expandedGroups = new Set();
  const selectedRows = new Set(); // track selected row IDs for bulk edit

  // Capabilities — loaded once at init from /api/auth/me. Default-deny so a
  // failed fetch doesn't accidentally expose admin affordances. The middleware
  // would still 403 a non-admin write, but we hide the buttons too so the UI
  // matches what the user can actually do.
  let userCapabilities = { isAdmin: false, isRoot: false };
  async function fetchUserCapabilities() {
    try {
      const r = await fetch('/api/auth/me');
      if (!r.ok) return;
      const data = await r.json();
      if (data && data.capabilities) userCapabilities = data.capabilities;
    } catch { /* non-fatal — keep defaults */ }
  }

  // DOM refs
  const thead = document.getElementById('catalog-thead');
  const tbody = document.getElementById('catalog-tbody');
  const tabs = document.getElementById('table-tabs');
  const modalOverlay = document.getElementById('modal-overlay');
  const modalForm = document.getElementById('modal-form');
  const modalTitle = document.getElementById('modal-title');
  const deleteOverlay = document.getElementById('delete-overlay');
  const deleteMessage = document.getElementById('delete-message');
  const searchInput = document.getElementById('search-input');

  // -------------------------------------------------------------------------
  // API helpers
  // -------------------------------------------------------------------------

  async function api(method, path, body) {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch('/api/catalog' + path, opts);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  async function loadTable(table) {
    const data = await api('GET', '/' + table);
    tableData[table] = data.rows;
    return data.rows;
  }

  async function loadAllCounts() {
    const data = await api('GET', '/stats');
    for (const [table, count] of Object.entries(data.counts)) {
      const el = document.getElementById('count-' + table);
      if (el) el.textContent = count;
    }
  }

  // Load FK reference data, selectFrom data, and color lookup data
  async function loadFkData(table) {
    const schema = TABLE_SCHEMAS[table];
    if (schema.fk) {
      for (const [col, ref] of Object.entries(schema.fk)) {
        if (!fkCache[ref.table]) {
          const data = await api('GET', '/' + ref.table);
          fkCache[ref.table] = data.rows;
        }
      }
    }
    if (schema.selectFrom) {
      for (const [col, ref] of Object.entries(schema.selectFrom)) {
        if (!fkCache[ref.table]) {
          const data = await api('GET', '/' + ref.table);
          fkCache[ref.table] = data.rows;
        }
      }
    }
    // Load products for part name hover cards
    if (schema.partProductHover && !fkCache['products']) {
      const data = await api('GET', '/products');
      fkCache['products'] = data.rows;
    }
    // Load parts_list for color hex lookups. Needed for any view that
    // renders a color swatch: tables with their own 'color' column, and
    // the BOM view which pulls colors indirectly through parts → parts_list.
    const needsFilamentHexes = schema.columns.includes('color') || schema.customRender === 'bom';
    if (needsFilamentHexes && !fkCache['parts_list']) {
      const data = await api('GET', '/parts_list');
      fkCache['parts_list'] = data.rows;
    }
    // Bundle composition is part of the BOM view too: when a product row has
    // is_bundle=1, the parts section renders the linked component products
    // instead of the empty-BOM message. We pull the junction table once and
    // index by bundle_product_id at render time.
    //
    // Tolerate fetch failure (e.g. daemon still serving pre-edit server.js
    // without the /product_bundles route). Caching `[]` plus an `_error`
    // marker means: don't retry every render, and the renderer can show a
    // diagnostic instead of pretending the bundle is empty.
    if (schema.customRender === 'bom' && !fkCache['product_bundles']) {
      try {
        const data = await api('GET', '/product_bundles');
        fkCache['product_bundles'] = data.rows || [];
      } catch (e) {
        console.warn('[catalog] failed to load product_bundles:', e.message);
        fkCache['product_bundles'] = [];
        fkCache['_product_bundles_error'] = e.message;
      }
    }
    // User directory — used to populate userDropdown fields (e.g. author).
    // Not behind /api/catalog, so call directly instead of through api().
    if (schema.userDropdown && !fkCache['_users']) {
      try {
        const res = await fetch('/api/users/directory');
        const data = res.ok ? await res.json() : { users: [] };
        fkCache['_users'] = data.users || [];
      } catch {
        fkCache['_users'] = [];
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function getFilteredRows() {
    let rows = tableData[currentTable] || [];
    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      rows = rows.filter(row =>
        Object.values(row).some(v => v !== null && String(v).toLowerCase().includes(term))
      );
    }
    if (sortColumn) {
      const getSortVal = (row) => row[sortColumn];
      rows = [...rows].sort((a, b) => {
        let va = getSortVal(a), vb = getSortVal(b);
        if (va === null || va === undefined) return 1;
        if (vb === null || vb === undefined) return -1;
        if (typeof va === 'number' && typeof vb === 'number') {
          return sortAsc ? va - vb : vb - va;
        }
        va = String(va).toLowerCase();
        vb = String(vb).toLowerCase();
        if (va < vb) return sortAsc ? -1 : 1;
        if (va > vb) return sortAsc ? 1 : -1;
        return 0;
      });
    }
    return rows;
  }

  function buildProductCard(product) {
    let details = '';
    if (product.sku) details += `<div class="pcard-row"><span class="pcard-label">SKU</span>${escapeHtml(product.sku)}</div>`;
    if (product.game) details += `<div class="pcard-row"><span class="pcard-label">Game</span>${escapeHtml(product.game)}</div>`;
    if (product.variant1) details += `<div class="pcard-row"><span class="pcard-label">Variant 1</span>${escapeHtml(product.variant1)}</div>`;
    if (product.variant2) details += `<div class="pcard-row"><span class="pcard-label">Variant 2</span>${escapeHtml(product.variant2)}</div>`;
    if (product.author) details += `<div class="pcard-row"><span class="pcard-label">Author</span>${escapeHtml(product.author)}</div>`;
    if (product.file_path) details += `<div class="pcard-row"><span class="pcard-label">Path</span>${escapeHtml(product.file_path)}</div>`;
    return `<div class="hover-card"><div class="pcard-title">${escapeHtml(product.name)}</div>${details}</div>`;
  }

  function renderCell(schema, row, col) {
    let val = row[col];

    // Cost / filament: 2-decimal money/grams. Cost cell falls back to a Calc
    // button when the row has never been computed (a failed compute also
    // leaves cost NULL, so this also serves as the retry affordance).
    // If the last compute returned a non-actionable result (e.g., empty BOM,
    // missing sliced file), `__costError` carries the user-facing message
    // and renderCell surfaces it as an inline chip with a tooltip.
    // The data-col attribute lets the loading-state CSS target these cells
    // by attribute when the row gets the `is-cost-loading` class during a
    // calc run.
    if (currentTable === 'products' && (col === 'cost' || col === 'cost_grams')) {
      if (val == null) {
        if (col === 'cost') {
          if (row.__costError) {
            const errLabel = escapeHtml(row.__costError);
            const errTip = escapeAttr(row.__costErrorTitle || row.__costError);
            return `<td data-col="cost"><button class="cost-calc-cell-btn cost-calc-error" data-cost-calc="${row.id}" title="${errTip}">${errLabel}</button></td>`;
          }
          return `<td data-col="cost"><button class="cost-calc-cell-btn" data-cost-calc="${row.id}">Calc</button></td>`;
        }
        return `<td data-col="cost_grams"></td>`;
      }
      const tip = buildCostHoverTip(row, col);
      const titleAttr = tip ? ` title="${escapeAttr(tip)}"` : '';
      const formatted = col === 'cost'
        ? `$${Number(val).toFixed(2)}`
        : `${Number(val).toFixed(1)} g`;
      return `<td data-col="${col}"${titleAttr}>${formatted}</td>`;
    }

    // Part name with product hover card (parts table only). The STL thumb
    // hover attaches via data-thumb-part / data-thumb-name — the existing
    // product hover-card is a different popover; both can coexist since the
    // thumb tip sits outside the cell's hover-card tree.
    if (col === 'name' && schema.partProductHover) {
      const products = fkCache['products'] || [];
      const product = row.product_id && products.find(p => p.id === row.product_id);
      const partCode = row.part_id || '';
      // Printed parts key on part_id (STL render); non-printed parts with
      // a parts_list link key on pl-<id> (image render).
      const thumbKey = partCode || (row.parts_list_id ? `pl-${row.parts_list_id}` : '');
      const thumbAttrs = thumbKey
        ? ` data-thumb-part="${escapeAttr(thumbKey)}" data-thumb-name="${escapeAttr(String(val))}"`
        : '';
      if (product) {
        return `<td class="has-hover-card">
          <span class="hover-trigger"${thumbAttrs}>${escapeHtml(String(val))}</span>
          ${buildProductCard(product)}
        </td>`;
      }
      if (thumbKey) {
        return `<td><span${thumbAttrs}>${escapeHtml(String(val))}</span></td>`;
      }
    }

    // parts_list name column: attach STL thumb hover for sticker/hardware
    // rows that have a rendered image at /thumbnails/pl-<id>.png.
    if (col === 'name' && currentTable === 'parts_list' && row.id) {
      const thumbAttrs = ` data-thumb-part="pl-${row.id}" data-thumb-name="${escapeAttr(String(val))}"`;
      return `<td title="${escapeAttr(String(val ?? ''))}"><span${thumbAttrs}>${escapeHtml(String(val))}</span></td>`;
    }

    // FK: product_id — show "Product Name (SKU)" with inline hover card
    if (schema.fk && schema.fk[col] && fkCache[schema.fk[col].table]) {
      const ref = schema.fk[col];
      const refRow = fkCache[ref.table].find(r => r.id === val);
      if (refRow) {
        const sku = refRow.sku || '—';
        const displayText = escapeHtml(`${refRow[ref.display]} (${sku})`);

        if (ref.table === 'products') {
          return `<td class="has-hover-card">
            <span class="hover-trigger">${displayText}</span>
            ${buildProductCard(refRow)}
          </td>`;
        }
        return `<td>${displayText}</td>`;
      }
    }

    // file_path — parts: right-aligned truncation; products: plain text.
    // On the parts table, also carry the STL thumb hover so hovering the
    // path pops up the same render that hovering the name does.
    if (col === 'file_path' && val) {
      const str = String(val);
      if (currentTable === 'parts') {
        const partCode = row.part_id || '';
        const partName = row.name || '';
        const thumbAttrs = partCode
          ? ` data-thumb-part="${escapeAttr(partCode)}" data-thumb-name="${escapeAttr(String(partName))}"`
          : '';
        return `<td title="${escapeAttr(str)}"><div class="filepath-cell-inner"${thumbAttrs}>${escapeHtml(str)}</div></td>`;
      }
      return `<td title="${escapeAttr(str)}">${escapeHtml(str)}</td>`;
    }

    // color column — show colored circle + text, look up hex from parts_list
    if (col === 'color' && val) {
      const filaments = (fkCache['parts_list'] || []).filter(r => r.category === '3d_filament');

      function getHex(colorName) {
        const match = filaments.find(f => f.color && f.color.toLowerCase() === colorName.toLowerCase());
        return match?.hex || null;
      }

      const strVal = String(val);
      if (strVal.startsWith('multi:')) {
        try {
          const colors = JSON.parse(strVal.substring(6));
          const colorDots = colors.map(c => {
            const hex = getHex(c) || '#888';
            return `<div class="color-list-item"><span class="color-swatch" style="background:${escapeAttr(hex)}" data-color-hex="${escapeAttr(hex)}" data-color-name="${escapeAttr(c)}"></span>${escapeHtml(c)}</div>`;
          }).join('');
          return `<td class="has-hover-card">
            <span class="hover-trigger"><span class="color-swatch color-swatch-multi"></span>Multi</span>
            <div class="hover-card color-list-card">${colorDots}</div>
          </td>`;
        } catch (e) {}
      } else {
        // On parts_list table, use the row's own hex; otherwise look it up
        const hex = (currentTable === 'parts_list' ? row.hex : getHex(strVal)) || '#888';
        const hexSuffix = row.hex ? ` <span style="color:var(--text-muted)">(${escapeHtml(row.hex)})</span>` : '';
        return `<td><span class="color-swatch" style="background:${escapeAttr(hex)}" data-color-hex="${escapeAttr(hex)}" data-color-name="${escapeAttr(strVal)}"></span>${escapeHtml(strVal)}${hexSuffix}</td>`;
      }
    }

    if (schema.types[col] === 'boolean') val = val ? 'Yes' : 'No';
    const display = val === null || val === undefined ? '<span class="null-val">NULL</span>' : escapeHtml(String(val));
    return `<td title="${escapeAttr(String(val ?? ''))}">${display}</td>`;
  }

  function renderRow(schema, row) {
    const cells = schema.columns.map(col => renderCell(schema, row, col)).join('');
    const checked = selectedRows.has(row.id) ? 'checked' : '';
    // Render-thumbnail button — only on the parts table since that's the
    // only table whose rows have an STL thumbnail. Uses part_id (the
    // human code like "01-0205") not row.id, because the renderer's
    // --only flag matches on part_id.
    const renderBtn = (currentTable === 'parts' && row.part_id && userCapabilities.isAdmin)
      ? `<button class="tbl-btn tbl-btn-rerender" data-render-part="${escapeAttr(row.part_id)}" title="Re-render STL thumbnail">${RERENDER_ICON}</button>`
      : '';
    const printBtn = renderPrintButton(row);
    const writable = userCapabilities.isAdmin && !schema.readOnly;
    const actionsCell = userCapabilities.isAdmin
      ? `<td class="col-actions">
           ${writable ? `<button class="tbl-btn tbl-btn-edit" onclick="catalogEditor.editRow(${inlineRowId(row.id)})">Edit</button>
           <button class="tbl-btn tbl-btn-delete" onclick="catalogEditor.deleteRow(${inlineRowId(row.id)})">Del</button>` : ''}
           ${printBtn}
           ${renderBtn}
         </td>`
      : '';
    return `<tr data-id="${row.id}">
      <td class="col-select"><input type="checkbox" class="row-checkbox" data-row-id="${row.id}" ${checked}></td>
      ${cells}
      ${actionsCell}
    </tr>`;
  }

  // Renders the row's "Print" action — only on products/parts (the two tables
  // whose rows have a printable identifier). Wraps a click handler that opens
  // the existing send-to-printer modal in reprint mode (no order context, so
  // no credit / status side-effects). The handler is delegated to a
  // catalogEditor.printRow method below — keeps the inline onclick short and
  // makes the click target consistent with Edit/Del.
  function renderPrintButton(row) {
    if (currentTable !== 'products' && currentTable !== 'parts') return '';
    const id = currentTable === 'products' ? row.sku : row.part_id;
    if (!id) return '';
    return `<button class="tbl-btn tbl-btn-print" onclick="catalogEditor.printRow(${inlineRowId(row.id)})" title="Send to printer">Print</button>`;
  }

  // Inline SVG used for both the parts-table action button and the BOM
  // far-left button — circular-arrow icon. Hoisted into a constant so the
  // markup stays readable in the row builders below.
  const RERENDER_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13" aria-hidden="true">' +
      '<path d="M21 12a9 9 0 1 1-3.5-7.1"/>' +
      '<polyline points="21 4 21 10 15 10"/>' +
    '</svg>';

  // Columns to blank out on collapsed group header rows
  const GROUP_HIDE_COLS = new Set(['sku', 'variant1', 'variant2', 'file_path']);

  function renderGroupHeaderRow(schema, name, count, expanded) {
    const arrow = expanded ? '▼' : '▶';
    const cells = schema.columns.map(col => {
      if (col === 'name') {
        return `<td class="group-header-name">${arrow} ${escapeHtml(name)} <span class="group-count">(${count})</span></td>`;
      }
      if (GROUP_HIDE_COLS.has(col)) return '<td></td>';
      // Show shared values from the group if they're all the same
      return '<td></td>';
    }).join('');
    const groupHeaderActions = userCapabilities.isAdmin ? '<td class="col-actions"></td>' : '';
    return `<tr class="group-header" data-group="${escapeAttr(name)}"><td class="col-select"></td>${cells}${groupHeaderActions}</tr>`;
  }

  // BOM expanded state (separate from groupVariants)
  const bomExpanded = new Set();

  // BOM clipboard: { sourceName, entries: { [part_id]: {quantity, category} } }
  //   sourceName — display-only label ("copied from X"); paste is NOT
  //                restricted by name any more. Any target can be a
  //                paste target once a copy is on the clipboard.
  //   entries    — keyed by parts.id. category drives the paste rule:
  //                non-filament rows upsert (add if missing, update if
  //                present); 3d_filament rows only sync quantity on
  //                parts that exist on both sides. We never create a
  //                new filament link on paste — the target's printed
  //                BOM comes from its own sliced 3MF.
  let bomClipboard = null;

  async function updateBomQuantity(bomId, delta) {
    const rows = tableData['product_parts'] || [];
    const row = rows.find(r => r.id === bomId);
    if (!row) return;
    const newQty = (row.quantity || 1) + delta;
    if (newQty <= 0) {
      // Delete from BOM — gate only this branch; plain quantity changes don't prompt.
      if (!(await window.authGate.requireConfirm('Remove BOM part'))) return;
      try {
        await api('DELETE', '/product_parts/' + bomId);
        const idx = rows.indexOf(row);
        if (idx !== -1) rows.splice(idx, 1);
        renderTable();
      } catch (e) {
        alert('Error removing part: ' + e.message);
      }
      return;
    }
    try {
      await api('PUT', '/product_parts/' + bomId, { quantity: newQty });
      row.quantity = newQty;
      renderTable();
    } catch (e) {
      alert('Error updating quantity: ' + e.message);
    }
  }

  function copyBomQuantities(productId) {
    const rows = tableData['product_parts'] || [];
    const products = fkCache['products'] || [];
    const parts = fkCache['parts'] || [];
    const source = products.find(p => p.id === productId);
    if (!source) return;
    const productRows = rows.filter(r => r.product_id === productId);
    const entries = {};
    for (const r of productRows) {
      const part = parts.find(p => p.id === r.part_id);
      entries[r.part_id] = {
        quantity: r.quantity || 1,
        category: part?.category || null,
      };
    }
    bomClipboard = { sourceName: source.name, entries };
    renderTable();
  }

  // Paste clipboard onto target product's BOM:
  //   (1) Update quantity on rows the target already has (matching by
  //       parts.id). Applies to every category — so a matching sticker's
  //       quantity syncs, and a matching 3D part's quantity syncs.
  //   (2) ADD non-filament rows (stickers, hardware, …) that the source
  //       has but the target lacks. We never auto-add 3d_filament rows —
  //       those belong to whatever's in the target's sliced 3MF, not
  //       whatever was copied.
  // Paste is allowed on any target — the user may intentionally be
  // cross-pollinating hardware between unrelated products (e.g. a
  // universal magnet, a Bambu build-plate sticker).
  async function pasteBomQuantities(productId) {
    if (!bomClipboard) return;
    const products = fkCache['products'] || [];
    const target = products.find(p => p.id === productId);
    if (!target) return;
    const parts = fkCache['parts'] || [];
    const rows = tableData['product_parts'] || [];
    const targetRows = rows.filter(r => r.product_id === productId);
    const targetPartIds = new Set(targetRows.map(r => r.part_id));

    // Pre-compute additions (non-filament entries the target lacks) so we
    // can confirm before mutating. Filament is never auto-added — it's
    // driven by the target's own sliced 3MF.
    const additions = [];
    for (const [rawPartId, entry] of Object.entries(bomClipboard.entries)) {
      const partId = Number(rawPartId);
      if (targetPartIds.has(partId)) continue;
      if (entry.category === '3d_filament') continue;
      additions.push({ partId, entry });
    }

    if (additions.length > 0) {
      const labels = additions.map(({ partId, entry }) => {
        const p = parts.find(x => x.id === partId);
        const name = p?.name || `part #${partId}`;
        return `${name} × ${entry.quantity}`;
      });
      const ok = await window.authGate.requireConfirm(
        `Add ${additions.length} new part${additions.length === 1 ? '' : 's'} to “${target.name}” BOM?`,
        labels,
      );
      if (!ok) return;
    }

    let updated = 0, added = 0;

    // (1) Update quantities on rows that exist on both sides.
    for (const r of targetRows) {
      const entry = bomClipboard.entries[r.part_id];
      if (!entry) continue;
      if (entry.quantity === (r.quantity || 1)) continue;
      try {
        await api('PUT', '/product_parts/' + r.id, { quantity: entry.quantity });
        r.quantity = entry.quantity;
        updated++;
      } catch (e) { /* skip */ }
    }

    // (2) Carry over non-filament entries the target doesn't have yet.
    for (const { partId, entry } of additions) {
      try {
        const result = await api('POST', '/product_parts', {
          product_id: productId,
          part_id: partId,
          quantity: entry.quantity,
        });
        const newId = result?.id || result?.lastInsertRowid;
        if (newId) {
          rows.push({
            id: newId,
            product_id: productId,
            part_id: partId,
            quantity: entry.quantity,
            notes: null,
            default_plate: null,
          });
        }
        added++;
      } catch (e) {
        console.warn('paste-add failed for part', partId, e);
      }
    }

    if (updated > 0 || added > 0) renderTable();
  }

  // -------------------------------------------------------------------------
  // BOM: Add part from parts_list
  //
  // Opens a picker modal scoped to parts_list rows (stickers, hardware,
  // optionally filament), then POSTs /api/bom/add-from-parts-list which
  // mirrors the selected parts_list row into `parts` (or reuses an
  // existing mirror) and links it to the product via product_parts.
  // -------------------------------------------------------------------------
  // 3D filament is intentionally excluded from this picker — BOM entries
  // for printed parts are created by slicing workflows, not by hand. The
  // picker only adds non-3D items (stickers, hardware, misc supplies).
  let bomAddState = { productId: null, selectedId: null, filter: 'all', search: '' };
  const bomAddOverlay = document.getElementById('bom-add-overlay');
  const bomAddListEl = document.getElementById('bom-add-list');
  const bomAddSearchEl = document.getElementById('bom-add-search');
  const bomAddQtyEl = document.getElementById('bom-add-quantity');
  const bomAddConfirmEl = document.getElementById('bom-add-confirm');
  const bomAddTitleEl = document.getElementById('bom-add-title');

  async function openBomAddPicker(productId) {
    const products = fkCache['products'] || [];
    const product = products.find(p => p.id === productId);
    // selectedSource tracks whether the currently-selected row came from
    // parts_list (stickers/hardware) or parts (3D printed). Confirm
    // branches on it because the two sources need different insert paths.
    bomAddState = { productId, selectedId: null, selectedSource: null, filter: 'all', search: '' };
    if (bomAddTitleEl) bomAddTitleEl.textContent = product
      ? `Add part to “${product.name}” BOM`
      : 'Add part to BOM';
    if (bomAddSearchEl) bomAddSearchEl.value = '';
    if (bomAddQtyEl) bomAddQtyEl.value = '1';
    if (bomAddConfirmEl) bomAddConfirmEl.disabled = true;
    // Sync the category-toggle active state to the default filter.
    document.querySelectorAll('#bom-add-category-toggle .bom-add-cat-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cat === bomAddState.filter);
    });
    // Preload both sources so filter toggles don't incur per-switch loads.
    try {
      const toLoad = [];
      if (!fkCache['parts_list']) toLoad.push(api('GET', '/parts_list').then(d => { fkCache['parts_list'] = d.rows; }));
      if (!fkCache['parts']) toLoad.push(api('GET', '/parts').then(d => { fkCache['parts'] = d.rows; }));
      if (toLoad.length) await Promise.all(toLoad);
    } catch (e) {
      alert('Failed to load part data: ' + e.message);
      return;
    }
    bomAddOverlay.style.display = '';
    renderBomAddList();
    if (bomAddSearchEl) bomAddSearchEl.focus();
  }

  function closeBomAddPicker() {
    bomAddOverlay.style.display = 'none';
    bomAddState = { productId: null, selectedId: null, selectedSource: null, filter: 'all', search: '' };
  }

  function renderBomAddList() {
    if (!bomAddListEl) return;
    const term = (bomAddState.search || '').trim().toLowerCase();
    const filter = bomAddState.filter;

    // Two data sources:
    //   parts       — 3D printed parts (3d_filament rows)
    //   parts_list  — stickers / hardware / misc inventory
    // 'all' merges both; specific filters narrow to one source.
    // The row's `__source` drives which API we POST to on confirm.
    const rows = [];

    if (filter !== '3d_parts') {
      const all = fkCache['parts_list'] || [];
      for (const r of all) {
        // 3d_filament rows live in `parts`, not here.
        if (r.category === '3d_filament') continue;
        if (filter !== 'all' && r.category !== filter) continue;
        if (term) {
          const hay = [r.name, r.brand, r.color, r.material, r.notes, r.merchant_id]
            .filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(term)) continue;
        }
        rows.push({ ...r, __source: 'parts_list' });
      }
    }

    if (filter === 'all' || filter === '3d_parts') {
      const all = fkCache['parts'] || [];
      for (const r of all) {
        if (r.category !== '3d_filament') continue;
        // Skip mirrors of parts_list entries (addPartsListToBom creates these).
        // The originals live in parts_list; we show those there, not here.
        if (r.parts_list_id) continue;
        if (term) {
          const hay = [r.name, r.part_id, r.color, r.material, r.notes, r.file_path]
            .filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(term)) continue;
        }
        rows.push({ ...r, __source: 'parts' });
      }
    }

    rows.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    if (rows.length === 0) {
      bomAddListEl.innerHTML = '<div class="bom-add-empty">No parts match.</div>';
      return;
    }

    bomAddListEl.innerHTML = rows.map(r => {
      const isSel = r.id === bomAddState.selectedId && r.__source === bomAddState.selectedSource;
      // Detail line shape differs per source: parts_list has brand/price;
      // parts has the part_id code and color/material metadata.
      const details = r.__source === 'parts'
        ? [r.part_id, r.material, r.color].filter(Boolean).join(' · ')
        : [r.brand, r.material, r.color].filter(Boolean).join(' · ');
      const price = r.__source === 'parts_list'
        && Number.isFinite(r.price_per_unit) && r.price_per_unit != null
          ? ` · $${Number(r.price_per_unit).toFixed(2)}/unit` : '';
      return `<div class="bom-add-row ${isSel ? 'selected' : ''}" data-row-id="${r.id}" data-row-source="${r.__source}">
        <span class="bom-category-chip bom-category-${escapeAttr(r.category || 'hardware')}">${escapeHtml(formatCategoryLabel(r.category))}</span>
        <div class="bom-add-row-main">
          <div class="bom-add-row-name">${escapeHtml(r.name || '')}</div>
          <div class="bom-add-row-sub">${escapeHtml(details)}${price}</div>
        </div>
      </div>`;
    }).join('');
  }

  async function confirmBomAdd() {
    if (!bomAddState.productId || !bomAddState.selectedId) return;
    const qty = Math.max(1, parseInt(bomAddQtyEl.value, 10) || 1);
    const productId = bomAddState.productId;
    const selectedId = bomAddState.selectedId;
    const source = bomAddState.selectedSource;
    if (!(await window.authGate.requirePassword('Add part to BOM'))) return;
    bomAddConfirmEl.disabled = true;
    try {
      if (source === 'parts') {
        // 3D part — insert directly into product_parts, or bump quantity
        // if the target already has this part (uniqueness is (product, part)).
        const rows = tableData['product_parts'] || [];
        const existing = rows.find(r => r.product_id === productId && r.part_id === selectedId);
        if (existing) {
          const newQty = (existing.quantity || 1) + qty;
          await api('PUT', '/product_parts/' + existing.id, { quantity: newQty });
        } else {
          await api('POST', '/product_parts', {
            product_id: productId, part_id: selectedId, quantity: qty,
          });
        }
      } else {
        // parts_list → backend mirrors into `parts` (or reuses an existing
        // mirror) and creates the product_parts link in one shot.
        const res = await fetch('/api/bom/add-from-parts-list', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ product_id: productId, parts_list_id: selectedId, quantity: qty }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      }

      // Reload parts FK cache + the product_parts table so the BOM view
      // re-renders with the new entry (and any newly-created parts row).
      fkCache['parts'] = null;
      const [pr, pp] = await Promise.all([
        api('GET', '/parts'),
        api('GET', '/product_parts'),
      ]);
      fkCache['parts'] = pr.rows;
      tableData['product_parts'] = pp.rows;
      bomExpanded.add(productId);
      closeBomAddPicker();
      renderTable();
    } catch (e) {
      alert('Failed to add part: ' + e.message);
      bomAddConfirmEl.disabled = false;
    }
  }

  // Wire modal events once on init (elements exist after DOMContentLoaded —
  // catalog.js runs at the bottom of the page so they're ready).
  if (bomAddOverlay) {
    document.getElementById('bom-add-close').addEventListener('click', closeBomAddPicker);
    document.getElementById('bom-add-cancel').addEventListener('click', closeBomAddPicker);
    bomAddOverlay.addEventListener('click', (e) => {
      if (e.target === bomAddOverlay) closeBomAddPicker();
    });
    bomAddSearchEl.addEventListener('input', (e) => {
      bomAddState.search = e.target.value;
      renderBomAddList();
    });
    document.getElementById('bom-add-category-toggle').addEventListener('click', (e) => {
      const btn = e.target.closest('.bom-add-cat-btn');
      if (!btn) return;
      bomAddState.filter = btn.dataset.cat;
      bomAddState.selectedId = null;
      bomAddState.selectedSource = null;
      if (bomAddConfirmEl) bomAddConfirmEl.disabled = true;
      document.querySelectorAll('#bom-add-category-toggle .bom-add-cat-btn').forEach(b => {
        b.classList.toggle('active', b === btn);
      });
      renderBomAddList();
    });
    bomAddListEl.addEventListener('click', (e) => {
      const row = e.target.closest('.bom-add-row');
      if (!row) return;
      bomAddState.selectedId = parseInt(row.dataset.rowId, 10);
      bomAddState.selectedSource = row.dataset.rowSource;
      bomAddConfirmEl.disabled = false;
      renderBomAddList();
    });
    bomAddConfirmEl.addEventListener('click', confirmBomAdd);
  }

  // Render the "what's in this bundle" panel for a bundle product. Pulls
  // rows from product_bundles where bundle_product_id matches, joins each
  // to its component product, and lists them with quantity + variant. Each
  // row is clickable: it scrolls to the component product's BOM card so the
  // operator can drill into the component's parts.
  function renderBundleComponentsSection(bundleProduct, allBundles, allProducts) {
    // Distinguish three failure modes so the operator can act on them:
    //   1. fetch error  — daemon doesn't expose /api/catalog/product_bundles
    //                     (typically: server.js was edited but daemon not
    //                     restarted; restart per CLAUDE.md).
    //   2. table empty  — endpoint works but no rows at all anywhere in the
    //                     DB (no bundles have been migrated yet).
    //   3. genuinely empty for THIS bundle — endpoint works, other bundles
    //                     have rows, but nothing links to this product's id.
    const fetchErr = fkCache['_product_bundles_error'];
    if (fetchErr) {
      return `<div class="bom-parts-empty">⚠ Couldn't load bundle composition: <code>${escapeHtml(fetchErr)}</code>.<br>
        If you just edited <code>server.js</code>, restart the daemon so the new <code>/api/catalog/product_bundles</code> route is live.</div>`;
    }

    const links = allBundles
      .filter(b => b.bundle_product_id === bundleProduct.id)
      .map(b => {
        const comp = allProducts.find(p => p.id === b.component_product_id);
        return { qty: b.quantity || 1, comp };
      })
      .filter(x => x.comp);  // skip dangling links

    if (links.length === 0) {
      const totalRows = allBundles.length;
      const diag = totalRows === 0
        ? ' (the <code>product_bundles</code> table is empty — run <code>scripts/migrate-add-bundles.js --apply</code>)'
        : ` (table has ${totalRows} rows but none reference this product, id=${bundleProduct.id})`;
      return `<div class="bom-parts-empty">This product is flagged as a bundle but has no components linked yet${diag}.</div>`;
    }

    const rowsHtml = links.map(({ qty, comp }) => {
      const variants = [comp.variant1, comp.variant2].filter(Boolean).map(v => `<span class="bom-variant-badge">${escapeHtml(String(v))}</span>`).join('');
      return `<div class="bom-bundle-component" data-bundle-target="${comp.id}"
                   title="Jump to this product's BOM card">
        <div class="bom-bundle-qty">${qty}×</div>
        <div class="bom-bundle-info">
          <div class="bom-bundle-name">${escapeHtml(comp.name)}</div>
          <div class="bom-bundle-meta">
            <span class="bom-bundle-sku">${escapeHtml(comp.sku || '')}</span>
            ${variants}
          </div>
        </div>
        <div class="bom-bundle-jump">↗</div>
      </div>`;
    }).join('');

    return `
      <div class="bom-bundle-section">
        <div class="bom-bundle-header">
          <span class="bom-bundle-badge">📦 Bundle</span>
          <span class="bom-bundle-summary">Composed of ${links.length} ${links.length === 1 ? 'component' : 'components'}</span>
        </div>
        <div class="bom-bundle-list">${rowsHtml}</div>
      </div>
    `;
  }

  function renderBom() {
    // Pull all junction rows raw — the search filter is applied at the
    // product-entry level below (matching name/sku/part name), not against
    // the junction row's own fields. Otherwise a search like "spy" would
    // strip every part out (junction rows only contain IDs + quantity, no
    // searchable text) and every product would show "0 parts".
    const rows = tableData[currentTable] || [];
    const products = fkCache['products'] || [];
    const parts = fkCache['parts'] || [];
    const filaments = (fkCache['parts_list'] || []).filter(r => r.category === '3d_filament');

    const getHex = (colorName) => {
      if (!colorName) return null;
      const m = filaments.find(f => f.color && f.color.toLowerCase() === colorName.toLowerCase());
      return m?.hex || null;
    };

    // Group junction rows by product_id
    const byProduct = new Map();
    for (const row of rows) {
      if (!byProduct.has(row.product_id)) byProduct.set(row.product_id, []);
      byProduct.get(row.product_id).push(row);
    }

    // Include all products, even those with no parts
    for (const product of products) {
      if (!byProduct.has(product.id)) byProduct.set(product.id, []);
    }

    // Build product entries sorted by name
    const entries = [];
    for (const [pid, junctionRows] of byProduct) {
      const product = products.find(p => p.id === pid);
      if (!product) continue;
      if (searchTerm) {
        const term = searchTerm.toLowerCase();
        const partNames = junctionRows.map(r => {
          const part = parts.find(p => p.id === r.part_id);
          return part ? part.name.toLowerCase() : '';
        });
        const matches = product.name.toLowerCase().includes(term)
          || (product.sku || '').toLowerCase().includes(term)
          || partNames.some(n => n.includes(term));
        if (!matches) continue;
      }
      entries.push({ product, junctionRows });
    }
    entries.sort((a, b) => a.product.name.localeCompare(b.product.name));

    // BOM view uses its own card-based layout inside a full-width canvas cell,
    // so we clear the table header (each card carries its own structure).
    thead.innerHTML = '';

    if (entries.length === 0) {
      const msg = searchTerm ? 'No products match your search.' : 'No products in the catalog yet.';
      tbody.innerHTML = `<tr class="bom-canvas-row"><td class="bom-canvas" colspan="5"><div class="bom-empty">${msg}</div></td></tr>`;
      renderPagination(0, 1);
      return;
    }

    const totalPages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
    if (currentPage > totalPages) currentPage = totalPages;
    const start = (currentPage - 1) * PAGE_SIZE;
    const pageEntries = entries.slice(start, start + PAGE_SIZE);

    const cards = pageEntries.map(({ product, junctionRows }) => {
      const expanded = bomExpanded.has(product.id);
      const variantBadges = [product.variant1, product.variant2].filter(Boolean)
        .map(v => `<span class="bom-variant-badge">${escapeHtml(String(v))}</span>`).join('');
      const partCount = junctionRows.reduce((sum, jr) => sum + (jr.quantity || 1), 0);

      // Paste is allowed on any product once a copy is on the clipboard.
      // Disabled only when nothing has been copied yet.
      const canPaste = !!bomClipboard;
      const pasteDisabled = canPaste ? '' : ' disabled';
      const pasteTitle = !bomClipboard
        ? 'Copy a BOM first'
        : `Paste from “${bomClipboard.sourceName}” — syncs quantities on matching parts; always brings over stickers/hardware`;

      // Print file: first two path segments ("game/product-slug/") as a breadcrumb
      const printFileEl = product.file_path
        ? `<span class="bom-print-path" title="${escapeAttr(String(product.file_path))}">${escapeHtml(product.file_path.split('/').slice(0, 2).join('/'))}</span>`
        : '<span class="bom-print-missing">no print file linked</span>';

      let partsSection = '';
      if (expanded) {
        // Bundles don't have their own BOM — they reference other catalog
        // products via the product_bundles table. Render those components
        // here instead of the empty-BOM message so the operator sees what's
        // in the bundle without having to query the DB by hand.
        if (product.is_bundle) {
          partsSection = renderBundleComponentsSection(product, fkCache['product_bundles'] || [], fkCache['products'] || []);
        } else if (junctionRows.length === 0) {
          partsSection = `<div class="bom-parts-empty">No parts linked to this product yet.</div>`;
        } else {
          // Scale is a product-level attribute (stored as percentage int, e.g.,
          // 100 or 150). Echoed on every row since it applies to the whole BOM.
          const productScale = Number.isFinite(product.scale) ? product.scale : null;
          const scaleCellHtml = productScale != null
            ? `<span class="bom-scale-val">${productScale}%</span>`
            : '<span class="bom-dim">—</span>';

          const rowsHtml = junctionRows.map(jr => {
            const part = parts.find(p => p.id === jr.part_id);
            const partName = part ? part.name : 'Unknown part';
            const partColor = part?.color || '';
            const partMaterial = part?.material || '';
            const partFile = part?.file_path ? part.file_path.split('/').pop() : '';
            const qty = jr.quantity || 1;
            const partCode = part?.part_id || '';
            const partCategory = part?.category || '';
            // Thumbnail key: printed parts key off their part_id (STL renders),
            // non-printed parts (stickers/hardware linked to parts_list) key off
            // parts_list.id with a "pl-" prefix (image renders). The batch
            // scripts write PNGs to both shapes of filename.
            const thumbKey = partCode || (part?.parts_list_id ? `pl-${part.parts_list_id}` : '');

            let colorCell = '<span class="bom-dim">—</span>';
            if (partColor) {
              if (partColor.startsWith('multi:')) {
                // Mirror the parts-table multi-color hover: show a "Multi"
                // pill that reveals the per-color breakdown on hover. Reuses
                // the generic .has-hover-card / .hover-card mechanism so it
                // floats to document.body the same way.
                try {
                  const colors = JSON.parse(partColor.substring(6));
                  const colorDots = colors.map(c => {
                    const hex = getHex(c) || '#888';
                    return `<div class="color-list-item"><span class="color-swatch" style="background:${escapeAttr(hex)}" data-color-hex="${escapeAttr(hex)}" data-color-name="${escapeAttr(c)}"></span>${escapeHtml(c)}</div>`;
                  }).join('');
                  colorCell = `<span class="has-hover-card bom-color-multi">
                    <span class="hover-trigger"><span class="color-swatch color-swatch-multi"></span>Multi</span>
                    <div class="hover-card color-list-card">${colorDots}</div>
                  </span>`;
                } catch (e) {
                  colorCell = `<span class="color-swatch color-swatch-multi"></span><span>Multi</span>`;
                }
              } else {
                const hex = getHex(partColor) || '#888';
                colorCell = `<span class="color-swatch" style="background:${escapeAttr(hex)}" data-color-hex="${escapeAttr(hex)}" data-color-name="${escapeAttr(partColor)}"></span><span>${escapeHtml(partColor)}</span>`;
              }
            }

            const categoryCell = partCategory
              ? `<span class="bom-category-chip bom-category-${escapeAttr(partCategory)}">${escapeHtml(formatCategoryLabel(partCategory))}</span>`
              : '<span class="bom-dim">—</span>';

            const materialCell = partMaterial
              ? `<span>${escapeHtml(partMaterial)}</span>`
              : '<span class="bom-dim">—</span>';

            // Re-render thumbnail button (far left of each BOM part row).
            // Only shown when we have a partCode — multi-coded entries
            // pick the first code as the render target, mirroring how the
            // batch script keys its work.
            const rerenderBtn = partCode
              ? `<button class="bom-rerender-btn" data-render-part="${escapeAttr(partCode)}" title="Re-render STL thumbnail">${RERENDER_ICON}</button>`
              : '<span class="bom-rerender-spacer"></span>';
            return `<div class="bom-part-item">
              ${rerenderBtn}
              <div class="bom-part-qty">
                <button class="bom-qty-btn" data-bom-id="${jr.id}" data-delta="-1" title="Decrease quantity">−</button>
                <span class="bom-qty-val">${qty}×</span>
                <button class="bom-qty-btn" data-bom-id="${jr.id}" data-delta="1" title="Increase quantity">+</button>
              </div>
              <div class="bom-part-name">
                <span class="bom-part-name-text" title="${escapeAttr(partName)}"${thumbKey ? ` data-thumb-part="${escapeAttr(thumbKey)}" data-thumb-name="${escapeAttr(partName)}"` : ''}>${escapeHtml(partName)}</span>
                ${partCode ? `<span class="bom-part-code">${escapeHtml(partCode)}</span>` : ''}
              </div>
              <div class="bom-part-category">${categoryCell}</div>
              <div class="bom-part-scale">${scaleCellHtml}</div>
              <div class="bom-part-material">${materialCell}</div>
              <div class="bom-part-color">${colorCell}</div>
              <div class="bom-part-file" title="${escapeAttr(partFile || '')}"${thumbKey && partFile ? ` data-thumb-part="${escapeAttr(thumbKey)}" data-thumb-name="${escapeAttr(partName)}"` : ''}>${partFile ? escapeHtml(partFile) : '<span class="bom-dim">—</span>'}</div>
            </div>`;
          }).join('');

          partsSection = `<div class="bom-parts-list">
            <div class="bom-parts-header">
              <div></div>
              <div>Qty</div>
              <div>Part</div>
              <div>Category</div>
              <div>Scale</div>
              <div>Material</div>
              <div>Color</div>
              <div>File</div>
            </div>
            ${rowsHtml}
          </div>`;
        }
      }

      return `<div class="bom-card ${expanded ? 'expanded' : ''}" data-bom-pid="${product.id}">
        <div class="bom-card-header" data-bom-toggle="${product.id}">
          <div class="bom-expand-arrow">${expanded ? '▼' : '▶'}</div>
          <div class="bom-sku" title="${escapeAttr(String(product.sku || ''))}">${escapeHtml(String(product.sku || '—'))}</div>
          <div class="bom-title-col">
            <div class="bom-title-row">
              <span class="bom-title">${escapeHtml(String(product.name))}</span>
              ${variantBadges}
            </div>
            <div class="bom-print-file"><span class="bom-print-icon">📦</span>${printFileEl}</div>
          </div>
          <div class="bom-card-meta">
            <span class="bom-count-pill">${partCount} part${partCount !== 1 ? 's' : ''}</span>
            <div class="bom-card-actions">
              <button class="bom-action-btn bom-add-part-btn" data-bom-add="${product.id}" title="Add a sticker, hardware, or other non-3D-printed part from the parts list">+ Add part</button>
              <button class="bom-action-btn" data-bom-copy="${product.id}" title="Copy quantities from this BOM">Copy</button>
              <button class="bom-action-btn" data-bom-paste="${product.id}" title="${escapeAttr(pasteTitle)}"${pasteDisabled}>Paste</button>
            </div>
          </div>
        </div>
        ${partsSection}
      </div>`;
    }).join('');

    tbody.innerHTML = `<tr class="bom-canvas-row"><td class="bom-canvas" colspan="5"><div class="bom-list">${cards}</div></td></tr>`;
    renderPagination(entries.length, totalPages);
  }

  function renderTable() {
    const schema = TABLE_SCHEMAS[currentTable];

    // Custom BOM render
    if (schema.customRender === 'bom') {
      renderBom();
      return;
    }

    const allRows = getFilteredRows();

    // Header
    thead.innerHTML = '<tr>' +
      '<th class="col-select"><input type="checkbox" id="select-all"></th>' +
      schema.columns.map(col => {
        const arrow = sortColumn === col ? (sortAsc ? ' ▲' : ' ▼') : '';
        const cls = sortColumn === col ? ' class="th-sorted"' : '';
        const label = schema.columnLabels?.[col] || formatColumnName(col);
        return `<th${cls} data-sort="${col}" style="cursor:pointer;user-select:none;">${label}${arrow}</th>`;
      }).join('') +
      (userCapabilities.isAdmin ? '<th class="col-actions">Actions</th>' : '') +
      '</tr>';

    if (allRows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${schema.columns.length + 1}" class="empty-state">No rows found</td></tr>`;
      renderPagination(0, 1);
      return;
    }

    // If grouping is off or table doesn't have a 'name' column, render flat
    if (!groupVariants || !schema.columns.includes('name')) {
      const totalPages = Math.max(1, Math.ceil(allRows.length / PAGE_SIZE));
      if (currentPage > totalPages) currentPage = totalPages;
      const start = (currentPage - 1) * PAGE_SIZE;
      const rows = allRows.slice(start, start + PAGE_SIZE);
      tbody.innerHTML = rows.map(row => renderRow(schema, row)).join('');
      renderPagination(allRows.length, totalPages);
      return;
    }

    // Grouped mode: group by name, preserving row order
    const groups = [];
    const groupMap = new Map();
    for (const row of allRows) {
      const key = row.name || '';
      if (!groupMap.has(key)) {
        const g = { name: key, rows: [] };
        groupMap.set(key, g);
        groups.push(g);
      }
      groupMap.get(key).rows.push(row);
    }

    // Build visible rows: collapsed groups = 1 header row, expanded = header + children
    const visibleEntries = [];
    for (const g of groups) {
      if (g.rows.length === 1) {
        // Single row, no grouping needed
        visibleEntries.push({ type: 'row', row: g.rows[0] });
      } else {
        const expanded = expandedGroups.has(g.name);
        visibleEntries.push({ type: 'group', name: g.name, count: g.rows.length, expanded });
        if (expanded) {
          for (const row of g.rows) {
            visibleEntries.push({ type: 'child', row });
          }
        }
      }
    }

    // Paginate the visible entries
    const totalPages = Math.max(1, Math.ceil(visibleEntries.length / PAGE_SIZE));
    if (currentPage > totalPages) currentPage = totalPages;
    const start = (currentPage - 1) * PAGE_SIZE;
    const pageEntries = visibleEntries.slice(start, start + PAGE_SIZE);

    let html = '';
    for (const entry of pageEntries) {
      if (entry.type === 'group') {
        html += renderGroupHeaderRow(schema, entry.name, entry.count, entry.expanded);
      } else {
        const row = entry.row;
        const cls = entry.type === 'child' ? ' class="group-child"' : '';
        const checked = selectedRows.has(row.id) ? 'checked' : '';
        const cells = schema.columns.map(col => renderCell(schema, row, col)).join('');
        const groupedActionsCell = userCapabilities.isAdmin
          ? `<td class="col-actions">
               <button class="tbl-btn tbl-btn-edit" onclick="catalogEditor.editRow(${inlineRowId(row.id)})">Edit</button>
               <button class="tbl-btn tbl-btn-delete" onclick="catalogEditor.deleteRow(${inlineRowId(row.id)})">Del</button>
               ${renderPrintButton(row)}
             </td>`
          : '';
        html += `<tr${cls} data-id="${row.id}">
          <td class="col-select"><input type="checkbox" class="row-checkbox" data-row-id="${row.id}" ${checked}></td>
          ${cells}
          ${groupedActionsCell}
        </tr>`;
      }
    }
    tbody.innerHTML = html;
    renderPagination(visibleEntries.length, totalPages);
  }

  function renderPagination(totalRows, totalPages) {
    let el = document.getElementById('catalog-pagination');
    if (!el) {
      el = document.createElement('div');
      el.id = 'catalog-pagination';
      el.className = 'catalog-pagination';
      document.querySelector('.catalog-table-wrapper').appendChild(el);
    }

    if (totalPages <= 1) {
      el.innerHTML = `<span class="pagination-info">${totalRows} row${totalRows !== 1 ? 's' : ''}</span>`;
      return;
    }

    const start = (currentPage - 1) * PAGE_SIZE + 1;
    const end = Math.min(currentPage * PAGE_SIZE, totalRows);

    // Build page buttons — show first, last, and neighbors of current
    let pages = '';
    for (let p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || (p >= currentPage - 2 && p <= currentPage + 2)) {
        const cls = p === currentPage ? 'pagination-btn active' : 'pagination-btn';
        pages += `<button class="${cls}" data-page="${p}">${p}</button>`;
      } else if (p === currentPage - 3 || p === currentPage + 3) {
        pages += '<span class="pagination-ellipsis">&hellip;</span>';
      }
    }

    el.innerHTML = `
      <span class="pagination-info">${start}–${end} of ${totalRows}</span>
      <div class="pagination-controls">
        <button class="pagination-btn" data-page="prev" ${currentPage <= 1 ? 'disabled' : ''}>&lsaquo;</button>
        ${pages}
        <button class="pagination-btn" data-page="next" ${currentPage >= totalPages ? 'disabled' : ''}>&rsaquo;</button>
      </div>
    `;
  }

  // Friendly label for a category string coming from parts.category or
  // parts_list.category. Unknown categories fall back to a title-cased
  // version of the raw value so new categories show up usefully without
  // a code change.
  function formatCategoryLabel(cat) {
    if (!cat) return '';
    const map = {
      '3d_filament': '3D Filament',
      'sticker': 'Sticker',
      'hardware': 'Hardware',
    };
    if (map[cat]) return map[cat];
    return cat.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }

  function formatColumnName(col) {
    return col.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }

  function escapeHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Render a row id as a JS literal safe to inline inside a double-quoted
  // HTML attribute. Numbers come out bare (`5`), strings come out with their
  // surrounding quotes HTML-entity-encoded so the attribute keeps parsing
  // correctly. Used by inline onclick handlers — virtual tables have string
  // ids (e.g. spare-parts partId) so the previous unescaped form broke them.
  function inlineRowId(id) {
    return JSON.stringify(id).replace(/"/g, '&quot;');
  }

  function escapeAttr(str) {
    return str.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // -------------------------------------------------------------------------
  // Multi-color picker helpers
  // -------------------------------------------------------------------------

  function buildMultiColorHtml(selectedColors, uniqueOptions, ref) {
    // Build dropdowns for each existing color + one empty one at the end
    const colors = [...selectedColors, ''];
    return colors.map(c => buildMultiColorRow(c, uniqueOptions, ref)).join('');
  }

  function buildMultiColorRow(selectedColor, uniqueOptions, ref) {
    const options = uniqueOptions.map(r =>
      `<option value="${escapeAttr(r[ref.valueCol])}" ${r[ref.valueCol] === selectedColor ? 'selected' : ''}>${escapeHtml(r[ref.displayCol])}</option>`
    ).join('');
    return `<div class="multi-color-row">
      <select class="multi-color-select"><option value="">-- Add Color --</option>${options}</select>
      ${selectedColor ? '<button type="button" class="multi-color-remove tbl-btn">✕</button>' : ''}
    </div>`;
  }

  function refreshMultiContainer(container) {
    const select = container.closest('.form-group').querySelector('select[name="color"]');
    const colorOptionsHtml = select.dataset.colorOptions;
    // Get all currently selected colors
    const selects = container.querySelectorAll('.multi-color-select');
    const hasEmpty = Array.from(selects).some(s => s.value === '');
    // If no empty dropdown exists, add one
    if (!hasEmpty) {
      const div = document.createElement('div');
      div.className = 'multi-color-row';
      div.innerHTML = `<select class="multi-color-select"><option value="">-- Add Color --</option>${colorOptionsHtml}</select>`;
      container.appendChild(div);
    }
  }

  // -------------------------------------------------------------------------
  // Modal form
  // -------------------------------------------------------------------------

  function openModal(title, row) {
    const schema = TABLE_SCHEMAS[currentTable];
    modalTitle.textContent = title;

    modalForm.innerHTML = schema.editable.map(col => {
      const type = schema.types[col] || 'text';
      const value = row ? (row[col] ?? '') : (schema.defaults[col] ?? '');
      const required = schema.required.includes(col) ? 'required' : '';
      const label = formatColumnName(col);

      // FK dropdown
      if (schema.fk && schema.fk[col]) {
        const ref = schema.fk[col];
        const options = (fkCache[ref.table] || []).map(r => {
          const identifier = r.sku || r.id;
          return `<option value="${r.id}" ${r.id === value ? 'selected' : ''}>${r[ref.display]} (${identifier})</option>`;
        }).join('');
        return `<div class="form-group">
          <label>${label} ${required ? '*' : ''}</label>
          <select name="${col}" ${required}><option value="">-- Select --</option>${options}</select>
        </div>`;
      }

      // User dropdown — select from every Mission Control user (used for
      // products.author). We store the username so the match against a
      // user's identity survives display-name changes. Legacy values that
      // don't match any username are preserved at the top of the list and
      // flagged so root can re-assign them without losing data.
      if (schema.userDropdown && schema.userDropdown.includes(col)) {
        const users = fkCache['_users'] || [];
        const valueLower = String(value || '').toLowerCase();
        const matchedUser = users.find(u =>
          u.username.toLowerCase() === valueLower ||
          (u.display_name || '').toLowerCase() === valueLower
        );
        // If the existing value doesn't resolve to any known user, keep it
        // in the dropdown as a disabled "(legacy)" option so it's visible
        // and the user can deliberately pick a replacement.
        const legacyOpt = (!matchedUser && value)
          ? `<option value="${escapeAttr(String(value))}" selected>${escapeHtml(String(value))} (legacy)</option>`
          : '';
        const options = users.map(u => {
          // Match on username OR display name so "Designer" existing values
          // round-trip to the configured user transparently — the canonical
          // saved value is always the username.
          const isSelected = matchedUser && u.username === matchedUser.username;
          return `<option value="${escapeAttr(u.username)}" ${isSelected ? 'selected' : ''}>${escapeHtml(u.display_name)}</option>`;
        }).join('');
        return `<div class="form-group">
          <label>${label} ${required ? '*' : ''}</label>
          <select name="${col}" ${required}><option value="">-- Select --</option>${legacyOpt}${options}</select>
        </div>`;
      }

      // selectFrom dropdown (e.g., color from parts_list)
      if (schema.selectFrom && schema.selectFrom[col]) {
        const ref = schema.selectFrom[col];
        let rows = fkCache[ref.table] || [];
        if (ref.filter) {
          rows = rows.filter(r => Object.entries(ref.filter).every(([k, v]) => r[k] === v));
        }
        // Deduplicate by value column
        const seen = new Set();
        const unique = rows.filter(r => {
          const v = r[ref.valueCol];
          if (!v || seen.has(v)) return false;
          seen.add(v);
          return true;
        });
        const isMulti = String(value).startsWith('multi:');
        const options = unique.map(r =>
          `<option value="${escapeAttr(r[ref.valueCol])}" ${!isMulti && r[ref.valueCol] === value ? 'selected' : ''}>${escapeHtml(r[ref.displayCol])}</option>`
        ).join('');
        // Build color options HTML for reuse in multi dropdowns
        const colorOptionsHtml = unique.map(r =>
          `<option value="${escapeAttr(r[ref.valueCol])}">${escapeHtml(r[ref.displayCol])}</option>`
        ).join('');
        // Parse existing multi colors
        let multiColors = [];
        if (isMulti) {
          try { multiColors = JSON.parse(String(value).substring(6)); } catch (e) {}
        }
        const multiHtml = isMulti ? buildMultiColorHtml(multiColors, unique, ref) : '';
        return `<div class="form-group">
          <label>${label} ${required ? '*' : ''}</label>
          <select name="${col}" ${required} data-color-options="${escapeAttr(colorOptionsHtml)}"><option value="">-- Select --</option><option value="multi" ${isMulti ? 'selected' : ''}>Multi</option>${options}</select>
          <div class="multi-color-container"${isMulti ? '' : ' style="display:none"'}>${multiHtml}</div>
        </div>`;
      }

      // Self-dropdown: distinct values from THIS table + a "Create new"
      // sentinel. Used on parts_list for category/brand/color/material so
      // the user picks consistent values and only types when genuinely
      // adding a new option.
      if (schema.selfDropdown && schema.selfDropdown.includes(col)) {
        const allRows = tableData[currentTable] || [];
        const distinct = [...new Set(
          allRows.map(r => r[col]).filter(v => v != null && String(v).trim() !== '')
        )].sort((a, b) => String(a).localeCompare(String(b)));
        const format = col === 'category' ? formatCategoryLabel : (v => String(v));
        const currentStr = value == null ? '' : String(value);
        const isNew = currentStr !== '' && !distinct.includes(currentStr);
        const optsHtml = distinct.map(v => {
          const sel = !isNew && v === currentStr ? 'selected' : '';
          return `<option value="${escapeAttr(v)}" ${sel}>${escapeHtml(format(v))}</option>`;
        }).join('');
        const placeholder = `Enter new ${label.toLowerCase()}`;
        return `<div class="form-group">
          <label>${label} ${required ? '*' : ''}</label>
          <select name="${col}" class="self-dropdown" data-new-input="${col}__new" ${required}>
            <option value="">-- Select --</option>
            ${optsHtml}
            <option value="__new__" ${isNew ? 'selected' : ''}>+ Create new…</option>
          </select>
          <input type="text" name="${col}__new" class="self-dropdown-new"
                 placeholder="${escapeAttr(placeholder)}"
                 value="${escapeAttr(isNew ? currentStr : '')}"
                 ${isNew ? '' : 'style="display:none"'}>
        </div>`;
      }

      if (type === 'boolean') {
        return `<div class="form-group">
          <label>${label}</label>
          <select name="${col}">
            <option value="1" ${value ? 'selected' : ''}>Yes</option>
            <option value="0" ${!value ? 'selected' : ''}>No</option>
          </select>
        </div>`;
      }

      if (type === 'textarea') {
        return `<div class="form-group">
          <label>${label} ${required ? '*' : ''}</label>
          <textarea name="${col}" ${required}>${escapeHtml(String(value))}</textarea>
        </div>`;
      }

      if (type === 'number') {
        return `<div class="form-group">
          <label>${label} ${required ? '*' : ''}</label>
          <input type="number" name="${col}" value="${escapeAttr(String(value))}" step="any" ${required}>
        </div>`;
      }

      return `<div class="form-group">
        <label>${label} ${required ? '*' : ''}</label>
        <input type="text" name="${col}" value="${escapeAttr(String(value))}" ${required}>
      </div>`;
    }).join('');

    modalOverlay.style.display = 'block';
  }

  function closeModal() {
    modalOverlay.style.display = 'none';
  }

  function getFormData() {
    const schema = TABLE_SCHEMAS[currentTable];
    const data = {};
    for (const col of schema.editable) {
      const el = modalForm.querySelector(`[name="${col}"]`);
      if (!el) continue;
      let val = el.value;
      const type = schema.types[col] || 'text';
      // Self-dropdown "+ Create new" sentinel → read the paired text input.
      if (val === '__new__') {
        const newInput = modalForm.querySelector(`[name="${col}__new"]`);
        val = newInput ? newInput.value.trim() : '';
      }
      if (type === 'number' || type === 'boolean') {
        val = val === '' ? null : Number(val);
      } else if (val === 'multi') {
        // Collect multi-color selections
        const container = el.closest('.form-group').querySelector('.multi-color-container');
        const colors = [];
        if (container) {
          container.querySelectorAll('.multi-color-select').forEach(s => {
            if (s.value) colors.push(s.value);
          });
        }
        val = colors.length > 0 ? 'multi:' + JSON.stringify(colors) : null;
      } else {
        val = val === '' ? null : val;
      }
      data[col] = val;
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // CRUD actions
  // -------------------------------------------------------------------------

  let editingId = null;

  async function addRow() {
    await loadFkData(currentTable);
    editingId = null;
    openModal('Add ' + formatColumnName(currentTable.replace(/s$/, '')), null);
  }

  async function editRow(id) {
    await loadFkData(currentTable);
    const row = (tableData[currentTable] || []).find(r => r.id === id);
    if (!row) return;
    editingId = id;
    openModal('Edit ' + formatColumnName(currentTable.replace(/s$/, '')), row);
  }

  async function saveModal() {
    if (editingId === 'bulk') {
      await saveBulkEdit();
      return;
    }
    const data = getFormData();
    try {
      if (editingId !== null) {
        await api('PUT', '/' + currentTable + '/' + editingId, data);
      } else {
        await api('POST', '/' + currentTable, data);
      }
      closeModal();
      await refresh();
    } catch (e) {
      alert('Error: ' + e.message);
    }
  }

  let deletingId = null;

  function deleteRow(id) {
    deletingId = id;
    const row = (tableData[currentTable] || []).find(r => r.id === id);
    const label = row ? (row.name || row.sku || row.filename || row.title_pattern || `#${id}`) : `#${id}`;
    deleteMessage.textContent = `Delete "${label}" from ${currentTable}?`;
    deleteOverlay.style.display = 'block';
  }

  // Open the send-to-printer modal for a catalog row. Always reprintMode so
  // there's no order/credit side-effect — the catalog flow is "I just want
  // to print this thing now," not "fulfill this order."
  //
  // Products: pass row.sku straight to the modal; live-resolve via
  //   /api/print-jobs/<sku>.
  // Parts: parts aren't directly printable (their file_path points at an
  //   STL, not a sliced 3MF), so we first ask the server to find a parent
  //   product whose sliced 3MF includes this part on a plate. The resolver
  //   returns the standard payload + `pinnedPlate`; we hand both to the
  //   modal as `prefetched` so it skips re-resolving and auto-selects the
  //   plate that contains the part.
  async function printRow(id) {
    if (typeof window.openSendToPrinter !== 'function') {
      alert('Print modal not loaded on this page.');
      return;
    }
    const row = (tableData[currentTable] || []).find(r => r.id === id);
    if (!row) return;

    if (currentTable === 'products') {
      if (!row.sku) { alert('This product has no SKU.'); return; }
      window.openSendToPrinter(row.sku, row.name || row.sku, null, null, { reprintMode: true });
      return;
    }

    if (currentTable === 'parts') {
      if (!row.part_id) { alert('This part has no part_id.'); return; }
      try {
        const r = await fetch('/api/print-jobs/by-part/' + encodeURIComponent(row.part_id));
        const data = await r.json();
        if (!r.ok || data.error) {
          alert(`Can't print ${row.part_id}: ${data.error || ('HTTP ' + r.status)}`);
          return;
        }
        const productSku = data.product && data.product.sku;
        const productName = (data.product && data.product.name) || row.name || row.part_id;
        if (!productSku) {
          alert(`Resolver returned no product SKU for ${row.part_id}.`);
          return;
        }
        window.openSendToPrinter(productSku, productName, null, null, {
          reprintMode: true,
          prefetched: data,
          pinnedPlate: data.pinnedPlate != null ? data.pinnedPlate : null,
        });
      } catch (e) {
        alert(`Lookup failed: ${e.message}`);
      }
      return;
    }
  }

  async function confirmDelete() {
    if (deletingId === null) return;
    if (!(await window.authGate.requirePassword('Delete row from ' + currentTable))) return;
    try {
      await api('DELETE', '/' + currentTable + '/' + deletingId);
      deleteOverlay.style.display = 'none';
      deletingId = null;
      await refresh();
    } catch (e) {
      alert('Error: ' + e.message);
    }
  }

  // -------------------------------------------------------------------------
  // Selection & bulk edit
  // -------------------------------------------------------------------------

  const bulkEditBtn = document.getElementById('btn-bulk-edit');
  const bulkCountEl = document.getElementById('bulk-count');

  // Default label for the Calculate costs button. With rows selected the
  // button targets just those; otherwise it's a "fill missing costs" sweep.
  function calcDefaultLabel() {
    const n = (currentTable === 'products') ? selectedRows.size : 0;
    return n > 0 ? `Calculate costs (${n})` : 'Calculate costs';
  }

  function updateBulkButton() {
    const count = selectedRows.size;
    bulkCountEl.textContent = count;
    // Bulk-edit hits an admin-write endpoint; never show it to non-admins
    // regardless of selection state.
    bulkEditBtn.style.display = (count > 0 && userCapabilities.isAdmin) ? 'inline-flex' : 'none';
    // Calc button reflects selection so the user can see "Calculate costs (5)"
    // before clicking. Skipped while a sweep is running so we don't clobber
    // the live progress label.
    const calcAllBtn = document.getElementById('btn-calc-all-costs');
    if (calcAllBtn && !calcAllBtn.classList.contains('btn-calc-running')) {
      calcAllBtn.textContent = calcDefaultLabel();
    }
  }

  function openBulkEditModal() {
    const schema = TABLE_SCHEMAS[currentTable];
    modalTitle.textContent = `Bulk Edit (${selectedRows.size} items)`;

    // Use bulkEditable if defined, otherwise fall back to editable
    const fields = schema.bulkEditable || schema.editable;

    // Show editable fields with blank values — only filled fields will be applied
    modalForm.innerHTML = '<p class="bulk-hint">Only fields you fill in will be updated. Leave blank to keep current value.</p>' +
      fields.map(col => {
        const type = schema.types[col] || 'text';
        const label = schema.columnLabels?.[col] || formatColumnName(col);

        if (schema.fk && schema.fk[col]) {
          const ref = schema.fk[col];
          const options = (fkCache[ref.table] || []).map(r => {
            const identifier = r.sku || r.id;
            return `<option value="${r.id}">${r[ref.display]} (${identifier})</option>`;
          }).join('');
          return `<div class="form-group">
            <label>${label}</label>
            <select name="${col}"><option value="">— no change —</option>${options}</select>
          </div>`;
        }

        if (schema.selectFrom && schema.selectFrom[col]) {
          const ref = schema.selectFrom[col];
          let rows = fkCache[ref.table] || [];
          if (ref.filter) rows = rows.filter(r => Object.entries(ref.filter).every(([k, v]) => r[k] === v));
          const seen = new Set();
          const unique = rows.filter(r => { const v = r[ref.valueCol]; if (!v || seen.has(v)) return false; seen.add(v); return true; });
          const options = unique.map(r =>
            `<option value="${escapeAttr(r[ref.valueCol])}">${escapeHtml(r[ref.displayCol])}</option>`
          ).join('');
          return `<div class="form-group">
            <label>${label}</label>
            <select name="${col}"><option value="">— no change —</option>${options}</select>
          </div>`;
        }

        if (schema.userDropdown && schema.userDropdown.includes(col)) {
          const users = fkCache['_users'] || [];
          const options = users.map(u =>
            `<option value="${escapeAttr(u.username)}">${escapeHtml(u.display_name)}</option>`
          ).join('');
          return `<div class="form-group">
            <label>${label}</label>
            <select name="${col}"><option value="">— no change —</option>${options}</select>
          </div>`;
        }

        if (type === 'boolean') {
          return `<div class="form-group">
            <label>${label}</label>
            <select name="${col}"><option value="">— no change —</option><option value="1">Yes</option><option value="0">No</option></select>
          </div>`;
        }

        if (type === 'textarea') {
          return `<div class="form-group">
            <label>${label}</label>
            <textarea name="${col}" placeholder="Leave blank for no change"></textarea>
          </div>`;
        }

        if (type === 'number') {
          return `<div class="form-group">
            <label>${label}</label>
            <input type="number" name="${col}" placeholder="No change" step="any">
          </div>`;
        }

        return `<div class="form-group">
          <label>${label}</label>
          <input type="text" name="${col}" placeholder="No change">
        </div>`;
      }).join('');

    editingId = 'bulk';
    modalOverlay.style.display = 'block';
  }

  async function saveBulkEdit() {
    const schema = TABLE_SCHEMAS[currentTable];
    const fields = schema.bulkEditable || schema.editable;
    const data = {};
    for (const col of fields) {
      const el = modalForm.querySelector(`[name="${col}"]`);
      if (!el || el.value === '') continue;
      const type = schema.types[col] || 'text';
      data[col] = (type === 'number' || type === 'boolean') ? Number(el.value) : el.value;
    }

    if (Object.keys(data).length === 0) {
      alert('No fields to update');
      return;
    }

    try {
      const promises = [...selectedRows].map(id =>
        api('PUT', '/' + currentTable + '/' + id, data)
      );
      await Promise.all(promises);
      closeModal();
      selectedRows.clear();
      updateBulkButton();
      await refresh();
    } catch (e) {
      alert('Bulk edit error: ' + e.message);
    }
  }

  // -------------------------------------------------------------------------
  // Tab switching & refresh
  // -------------------------------------------------------------------------

  async function switchTable(table) {
    currentTable = table;
    searchInput.value = '';
    searchTerm = '';
    sortColumn = null;
    sortAsc = true;
    currentPage = 1;
    selectedRows.clear();
    updateBulkButton();

    // Update tab active state
    tabs.querySelectorAll('.status-tab').forEach(t => {
      t.classList.toggle('active', t.dataset.table === table);
    });

    updateToolbarButtons();
    await loadFkData(table);
    await loadTable(table);
    renderTable();
  }

  // Open the BOM tab focused on a single product: search by SKU and
  // auto-expand its card. Clearing the search box collapses everything,
  // which matches the search-input handler below — that's the "untoggle"
  // path. Reachable from a click on any row in the products table.
  async function navigateProductToBom(productId, sku) {
    await switchTable('product_parts');
    if (sku) {
      searchInput.value = sku;
      searchTerm = sku;
    }
    bomExpanded.add(productId);
    renderTable();
  }

  async function refresh() {
    fkCache = {};
    await loadFkData(currentTable);
    await loadTable(currentTable);
    await loadAllCounts();
    renderTable();
  }

  // -------------------------------------------------------------------------
  // Cost / filament columns
  //
  // Cost and cost_grams are real columns on `products` — populated by a
  // successful run of /api/catalog/product-cost/:id, which writes back to
  // the row. The catalog UI just renders them like any other column. The
  // toolbar button below recomputes anything still missing a stored cost.
  // -------------------------------------------------------------------------

  const COST_CONCURRENCY = 3;
  let batchAbort = false;

  // Build the hover-tooltip text for a cost or cost_grams cell.
  //   col === 'cost'        → "$X.XX (Y.Y g filament) plates: 3 (1, 1, 3)"
  //   col === 'cost_grams'  → "Y.Y g total · Z.Z g model · W.W g waste"
  // Reads cost_plates_used JSON from the row. Older rows that pre-date the
  // model/waste split fall back to total-only on the filament tooltip.
  function buildCostHoverTip(row, col) {
    let plates = [];
    try {
      plates = row.cost_plates_used ? JSON.parse(row.cost_plates_used) : [];
    } catch { plates = []; }

    if (col === 'cost') {
      const cost = Number(row.cost || 0);
      const grams = Number(row.cost_grams || 0);
      const totalPrints = plates.reduce((s, p) => s + (p.times || 1), 0);
      const plateNumbers = plates
        .flatMap((p) => Array(p.times || 1).fill(p.plate_number))
        .sort((a, b) => a - b)
        .join(', ');
      const platesLabel = totalPrints > 0 ? `plates: ${totalPrints} (${plateNumbers})` : '';
      return `$${cost.toFixed(2)}  (${grams.toFixed(2)} g filament)${platesLabel ? '\n' + platesLabel : ''}`;
    }

    if (col === 'cost_grams') {
      const grams = Number(row.cost_grams || 0);
      const hasSplit = plates.some((p) => p.model_grams != null || p.waste_grams != null);
      if (!hasSplit) {
        return `${grams.toFixed(2)} g total\n(model/waste split unavailable — recompute to populate)`;
      }
      const model = plates.reduce((s, p) => s + (Number(p.model_grams) || 0), 0);
      const waste = plates.reduce((s, p) => s + (Number(p.waste_grams) || 0), 0);
      const denom = model + waste;
      const modelPct = denom > 0 ? (model / denom) * 100 : 0;
      const wastePct = denom > 0 ? (waste / denom) * 100 : 0;
      return `${grams.toFixed(2)} g total\n${model.toFixed(2)} g model  (${modelPct.toFixed(1)}%)  parts in BOM\n${waste.toFixed(2)} g waste  (${wastePct.toFixed(1)}%)  wipe tower + extra parts`;
    }
    return '';
  }

  // Toggle the loading state on the Filament + Cost cells of a row. CSS in
  // style.css (.is-cost-loading) hides the cells' content and overlays a
  // spinner via ::after, so the underlying DOM (Calc button, current value)
  // is preserved and reappears when the class is removed.
  function setRowCostLoading(productId, on) {
    const tr = document.querySelector(`tr[data-id="${CSS.escape(String(productId))}"]`);
    if (tr) tr.classList.toggle('is-cost-loading', !!on);
  }

  // The cost endpoint returns 200 OK with `source: 'empty_bom'` (cost=0)
  // for products that have no parts assigned in product_parts. That's not
  // a real $0 cost — store nothing, surface a fix-this hint instead.
  function mapCostSoftError(data) {
    if (data?.source === 'empty_bom') {
      return {
        label: 'No BOM',
        title: 'This product has no BOM yet. Add parts in the Product Parts tab, then click Calc again.',
      };
    }
    return null;
  }

  // Compute cost for a single product on demand (the in-row Calc button).
  // Disables the button while running, then re-renders the table so the
  // cell flips to the formatted number on success. On failure, the button
  // turns amber and its tooltip + the inline label show the error so the
  // user can diagnose without opening DevTools.
  async function computeOneCost(productId, btn) {
    const row = (tableData.products || []).find((r) => r.id === productId);
    const label = row ? `${row.sku || '(no sku)'} ${row.name || ''}`.trim() : `id ${productId}`;
    const url = `/api/catalog/product-cost/${productId}`;
    console.log(`[cost] → POST ${url}  (product ${productId}: ${label})`);
    const startedAt = performance.now();
    if (row) {
      // Clear any prior soft error so the retry doesn't render the old chip
      // before the fresh result lands.
      row.__costError = null;
      row.__costErrorTitle = null;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = '…';
      btn.classList.remove('cost-calc-error');
    }
    setRowCostLoading(productId, true);
    let res, data = {};
    try {
      res = await fetch(url);
      try { data = await res.json(); } catch (e) { data = { _parseError: e.message }; }
    } catch (e) {
      const ms = Math.round(performance.now() - startedAt);
      console.error(`[cost] ✗ product ${productId} (${label}) — fetch threw after ${ms}ms:`, e);
      setRowCostLoading(productId, false);
      if (btn) {
        btn.textContent = 'fetch err';
        btn.disabled = false;
        btn.classList.add('cost-calc-error');
        btn.title = `Fetch failed: ${e.message}`;
      }
      return;
    }
    setRowCostLoading(productId, false);
    const ms = Math.round(performance.now() - startedAt);
    if (res.ok) {
      console.log(`[cost] ✓ product ${productId} (${label}) in ${ms}ms — cost=${data.cost} grams=${data.grams} source=${data.source} cached=${data.cached}`, data);
      // Server returns 200 + cost: 0 + source: 'empty_bom' when the product
      // has no parts in product_parts. Surface this as an actionable hint
      // instead of storing a misleading $0.00 value.
      const softError = mapCostSoftError(data);
      if (softError && row) {
        row.__costError = softError.label;
        row.__costErrorTitle = softError.title;
        row.cost = null;
        row.cost_grams = null;
      } else if (row) {
        row.cost = data.cost;
        row.cost_grams = data.grams;
        row.cost_plates_used = JSON.stringify(data.plates_used || []);
        row.cost_unmet = JSON.stringify(data.unmet || []);
        row.cost_source = data.source;
        row.cost_bed_type = data.bed_type;
        row.cost_file_name = data.file_name;
        row.cost_bom_size = data.bom_size;
      }
      renderTable();
    } else {
      const err = data.error || `HTTP ${res.status}`;
      console.warn(`[cost] ✗ product ${productId} (${label}) in ${ms}ms — ${res.status}: ${err}`, data);
      if (btn) {
        // Truncate the inline label so a long error doesn't blow up the row.
        const short = err.length > 14 ? err.slice(0, 12) + '…' : err;
        btn.textContent = short;
        btn.disabled = false;
        btn.classList.add('cost-calc-error');
        btn.title = `Click to retry. ${res.status}: ${err}`;
      }
    }
  }

  async function calculateAllCosts({ forceAll = false, productIds = null } = {}) {
    batchAbort = false;
    const rows = tableData.products || [];
    let todo;
    if (Array.isArray(productIds) && productIds.length) {
      // Caller chose specific rows (e.g., the user's row selection). Always
      // force a recompute on these — explicit selection means "do these now."
      const validIds = new Set(rows.map((r) => r.id));
      todo = productIds.filter((id) => validIds.has(id));
    } else {
      // Recompute anything that doesn't have a stored cost yet OR is missing
      // newer per-plate fields (e.g., model/waste split). Failed previous
      // computes leave cost NULL, so retries get picked up automatically.
      // Shift+click forces a recompute of every product regardless.
      const needsRecompute = (r) => {
        if (forceAll) return true;
        if (r.cost == null) return true;
        try {
          const plates = r.cost_plates_used ? JSON.parse(r.cost_plates_used) : [];
          if (plates.length === 0) return false;
          return !plates.some((p) => p.model_grams != null || p.waste_grams != null);
        } catch { return true; }
      };
      todo = rows.filter(needsRecompute).map((r) => r.id);
    }

    const btn = document.getElementById('btn-calc-all-costs');
    if (!todo.length) {
      if (btn) {
        btn.textContent = 'All caught up — Shift+click to force';
        setTimeout(() => { btn.textContent = calcDefaultLabel(); }, 2000);
      }
      return;
    }

    console.log(`[cost] batch: ${forceAll ? 'force-recomputing' : 'recomputing'} ${todo.length} product(s)`);

    let done = 0;
    const total = todo.length;
    const setLabel = () => {
      if (!btn) return;
      btn.textContent = batchAbort
        ? `Stopped (${done}/${total})`
        : `Calculating… ${done}/${total}  (click to stop)`;
    };
    setLabel();
    btn?.classList.add('btn-calc-running');

    const queue = todo.slice();
    const workers = Array.from({ length: COST_CONCURRENCY }, async () => {
      while (queue.length && !batchAbort) {
        const pid = queue.shift();
        setRowCostLoading(pid, true);
        try {
          const res = await fetch(`/api/catalog/product-cost/${pid}?force=1`);
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            const row = rows.find((r) => r.id === pid);
            const softError = mapCostSoftError(data);
            if (row && softError) {
              row.__costError = softError.label;
              row.__costErrorTitle = softError.title;
              row.cost = null;
              row.cost_grams = null;
            } else if (row) {
              row.__costError = null;
              row.__costErrorTitle = null;
              row.cost = data.cost;
              row.cost_grams = data.grams;
              row.cost_plates_used = JSON.stringify(data.plates_used || []);
              row.cost_unmet = JSON.stringify(data.unmet || []);
              row.cost_source = data.source;
              row.cost_bed_type = data.bed_type;
              row.cost_file_name = data.file_name;
              row.cost_bom_size = data.bom_size;
            }
          } else {
            console.warn(`[cost] product ${pid} failed:`, data.error || res.status);
          }
        } catch (e) {
          console.warn(`[cost] product ${pid} threw:`, e);
        }
        setRowCostLoading(pid, false);
        done += 1;
        setLabel();
      }
    });
    await Promise.all(workers);
    renderTable();

    if (btn) {
      btn.classList.remove('btn-calc-running');
      btn.textContent = calcDefaultLabel();
    }
  }

  // Re-render an STL thumbnail on demand. Triggered from either the parts
  // table action button or the far-left button on a BOM part row — both
  // share `[data-render-part="<part_id>"]`. POSTs to the catalog endpoint
  // which spawns the headless-Chrome renderer; while we wait, the icon is
  // swapped for a pulsing dot so the user knows something's happening
  // (typical cold-start is a few seconds because Chrome has to launch).
  async function rerenderThumbnail(btn) {
    const partId = btn.getAttribute('data-render-part');
    if (!partId || btn.disabled) return;
    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    // Keep the SVG icon in place during loading — the .is-rendering class
    // applies a CSS rotate animation to the <svg>, which spins around its
    // own center. (The earlier swap to a Unicode glyph drifted off-center
    // because the glyph's bounding box doesn't match the SVG's.)
    btn.classList.add('is-rendering');
    try {
      const res = await fetch('/api/catalog/parts/' + encodeURIComponent(partId) + '/render-thumbnail', {
        method: 'POST',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) {
        throw new Error(body.error || ('HTTP ' + res.status));
      }
      // Bust any cached image for this part so the very next hover (or any
      // <img> already pointed at /thumbnails/<id>.png) pulls the fresh
      // bytes. Browsers ignore Cache-Control on already-loaded <img> tags;
      // only a URL change forces a real re-fetch.
      if (typeof window.bustStlThumb === 'function') {
        window.bustStlThumb(partId);
      }
      btn.classList.remove('is-rendering');
      btn.classList.add('is-rendered');
      setTimeout(() => {
        btn.classList.remove('is-rendered');
        btn.disabled = false;
      }, 1200);
    } catch (e) {
      btn.classList.remove('is-rendering');
      btn.classList.add('is-render-failed');
      btn.title = 'Re-render failed: ' + e.message;
      setTimeout(() => {
        btn.classList.remove('is-render-failed');
        btn.title = 'Re-render STL thumbnail';
        btn.disabled = false;
      }, 2500);
    }
  }

  // -------------------------------------------------------------------------
  // Event listeners
  // -------------------------------------------------------------------------

  tabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.status-tab');
    if (tab && tab.dataset.table) switchTable(tab.dataset.table);
  });

  document.getElementById('btn-add-row').addEventListener('click', addRow);
  document.getElementById('btn-refresh').addEventListener('click', refresh);
  document.getElementById('btn-bulk-edit').addEventListener('click', async () => {
    await loadFkData(currentTable);
    openBulkEditModal();
  });

  // -------------------------------------------------------------------------
  // Add Product — unified multi-platform listing creation
  // -------------------------------------------------------------------------

  const addProductBtn = document.getElementById('btn-add-product');
  const addProductOverlay = document.getElementById('add-product-overlay');
  const addProductForm = document.getElementById('add-product-form');
  const addProductResults = document.getElementById('listing-results');
  const addRowBtn = document.getElementById('btn-add-row');
  let dropdownsLoaded = false;
  let ebaySpecificCount = 1;

  function updateToolbarButtons() {
    const calcAllBtn = document.getElementById('btn-calc-all-costs');
    const bulkEditBtn = document.getElementById('btn-bulk-edit');
    const showProductsOnly = currentTable === 'products';
    // Add / Bulk-edit / Calculate-all are all admin-write actions. Hide them
    // entirely for non-admins; the API would 403 anyway but the buttons
    // shouldn't appear. Tabs flagged read-only in their schema (e.g.
    // filament_requests) hide the +Add Row button too.
    const isAdmin = userCapabilities.isAdmin;
    const schema = TABLE_SCHEMAS[currentTable] || {};
    const writable = isAdmin && !schema.readOnly;
    if (addProductBtn) addProductBtn.style.display = (showProductsOnly && isAdmin) ? '' : 'none';
    if (addRowBtn) addRowBtn.style.display = writable ? '' : 'none';
    if (calcAllBtn) calcAllBtn.style.display = (showProductsOnly && isAdmin) ? '' : 'none';
    if (bulkEditBtn && !writable) bulkEditBtn.style.display = 'none';
  }

  // The Add Product modal is products-page-specific. Skip the entire init
  // block if its DOM isn't on the page (e.g. when catalog.js is reused on
  // inventory.html). The toolbar button visibility above is already null-safe.
  if (addProductBtn) {

  // --- Platform section visibility ---
  function updatePlatformSections() {
    const etsy = addProductForm.querySelector('[name="platform_etsy"]').checked;
    const ebay = addProductForm.querySelector('[name="platform_ebay"]').checked;
    const medusa = addProductForm.querySelector('[name="platform_medusa"]').checked;
    document.getElementById('etsy-fields').style.display = etsy ? '' : 'none';
    document.getElementById('ebay-fields').style.display = ebay ? '' : 'none';
    document.getElementById('medusa-fields').style.display = medusa ? '' : 'none';
  }

  // --- Personalization sub-fields ---
  function updatePersonalizationFields() {
    const on = addProductForm.querySelector('[name="is_personalizable"]').value === 'true';
    document.getElementById('personalization-max-group').style.display = on ? '' : 'none';
    document.getElementById('personalization-instructions-group').style.display = on ? '' : 'none';
  }

  // --- Open modal ---
  addProductBtn.addEventListener('click', () => openAddProductModal());

  async function openAddProductModal() {
    addProductResults.style.display = 'none';
    addProductResults.innerHTML = '';
    addProductForm.reset();

    // Restore defaults after reset
    addProductForm.querySelector('[name="quantity"]').value = '10';
    addProductForm.querySelector('[name="who_made"]').value = 'collective';
    addProductForm.querySelector('[name="when_made"]').value = 'made_to_order';
    addProductForm.querySelector('[name="game"]').value = 'tf2';
    addProductForm.querySelector('[name="processing_min"]').value = '1';
    addProductForm.querySelector('[name="processing_max"]').value = '6';
    addProductForm.querySelector('[name="should_auto_renew"]').value = 'true';
    addProductForm.querySelector('[name="etsy_state"]').value = 'draft';
    addProductForm.querySelector('[name="is_personalizable"]').value = 'false';
    addProductForm.querySelector('[name="ebay_category_id"]').value = '38583';
    addProductForm.querySelector('[name="ebay_condition_id"]').value = '1000';
    addProductForm.querySelector('[name="ebay_dispatch_time"]').value = '6';
    addProductForm.querySelector('[name="ebay_pkg_length"]').value = '16';
    addProductForm.querySelector('[name="ebay_pkg_width"]').value = '6';
    addProductForm.querySelector('[name="ebay_pkg_depth"]').value = '6';
    addProductForm.querySelector('[name="ebay_weight_lbs"]').value = '0';
    addProductForm.querySelector('[name="ebay_weight_oz"]').value = '8';
    addProductForm.querySelector('[name="ebay_best_offer"]').value = 'false';

    // Re-check all platform checkboxes
    addProductForm.querySelectorAll('.platform-toggle input').forEach(cb => { cb.checked = true; });

    // Reset eBay specifics to just one row
    ebaySpecificCount = 1;
    const list = document.getElementById('ebay-specifics-list');
    list.innerHTML = `<div class="form-row ebay-specific-row">
      <div class="form-group"><label>Name</label><input type="text" name="ebay_specific_name_0" placeholder="e.g. Material"></div>
      <div class="form-group"><label>Value</label><input type="text" name="ebay_specific_value_0" placeholder="e.g. PLA Plastic"></div>
    </div>`;

    updatePlatformSections();
    updatePersonalizationFields();
    addProductOverlay.style.display = 'block';

    // Load all dropdowns on first open
    if (!dropdownsLoaded) {
      const loads = [
        fetch('/api/listings/shipping-profiles').then(r => r.json()).then(data => {
          const sel = document.getElementById('shipping-profile-select');
          sel.innerHTML = (data.profiles || []).length > 0
            ? data.profiles.map(p => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('')
            : '<option value="">No profiles found</option>';
        }).catch(() => {
          document.getElementById('shipping-profile-select').innerHTML = '<option value="">Error</option>';
        }),

        fetch('/api/listings/shop-sections').then(r => r.json()).then(data => {
          const sel = document.getElementById('etsy-section-select');
          sel.innerHTML = '<option value="">-- None --</option>' +
            (data.sections || []).map(s => `<option value="${s.id}">${escapeHtml(s.title)}</option>`).join('');
        }).catch(() => {}),

        fetch('/api/listings/medusa-categories').then(r => r.json()).then(data => {
          const sel = document.getElementById('medusa-category-select');
          sel.innerHTML = (data.categories || []).length > 0
            ? '<option value="">-- Select --</option>' + data.categories.map(c =>
                `<option value="${escapeAttr(c.id)}">${escapeHtml(c.name)}</option>`).join('')
            : '<option value="">No categories</option>';
        }).catch(() => {
          document.getElementById('medusa-category-select').innerHTML = '<option value="">Error</option>';
        }),
      ];
      await Promise.all(loads);
      dropdownsLoaded = true;
    }
  }

  function closeAddProductModal() {
    addProductOverlay.style.display = 'none';
  }

  // --- Event listeners for the Add Product form ---

  // Platform toggles
  addProductForm.addEventListener('change', (e) => {
    if (e.target.name && e.target.name.startsWith('platform_')) {
      updatePlatformSections();
    }
    if (e.target.name === 'is_personalizable') {
      updatePersonalizationFields();
    }
  });

  // Title character counter
  addProductForm.querySelector('[name="title"]').addEventListener('input', (e) => {
    const len = e.target.value.length;
    const counter = document.getElementById('title-char-count');
    counter.textContent = `${len} / 140`;
    counter.style.color = len > 80 ? '#ff6b6b' : '';
  });

  // Add eBay item specific row
  document.getElementById('btn-add-ebay-specific').addEventListener('click', () => {
    const list = document.getElementById('ebay-specifics-list');
    const i = ebaySpecificCount++;
    const row = document.createElement('div');
    row.className = 'form-row ebay-specific-row';
    row.innerHTML = `
      <div class="form-group"><label>Name</label><input type="text" name="ebay_specific_name_${i}" placeholder="e.g. Brand"></div>
      <div class="form-group"><label>Value</label><input type="text" name="ebay_specific_value_${i}" placeholder="e.g. Mission Control"></div>`;
    list.appendChild(row);
  });

  // Close modal
  document.getElementById('add-product-close').addEventListener('click', closeAddProductModal);
  document.getElementById('add-product-cancel').addEventListener('click', closeAddProductModal);
  addProductOverlay.addEventListener('click', (e) => {
    if (e.target === addProductOverlay) closeAddProductModal();
  });

  // --- Submit ---
  document.getElementById('add-product-submit').addEventListener('click', async () => {
    const form = addProductForm;
    const submitBtn = document.getElementById('add-product-submit');

    // Collect selected platforms
    const platforms = [];
    form.querySelectorAll('.platform-toggle input:checked').forEach(cb => platforms.push(cb.value));

    if (platforms.length === 0) {
      alert('Select at least one platform');
      return;
    }

    // --- Validate shared fields ---
    const title = form.querySelector('[name="title"]').value.trim();
    const description = form.querySelector('[name="description"]').value.trim();
    const price = form.querySelector('[name="price"]').value;
    const quantity = form.querySelector('[name="quantity"]').value;

    if (!title) { alert('Title is required'); return; }
    if (!price || parseFloat(price) <= 0) { alert('Price is required'); return; }
    if (!quantity || parseInt(quantity) < 1) { alert('Quantity is required'); return; }

    // Description required for Etsy and eBay
    if ((platforms.includes('etsy') || platforms.includes('ebay')) && !description) {
      alert('Description is required for Etsy and eBay');
      return;
    }

    // Images required for eBay (min 1)
    const imageUrlsVal = form.querySelector('[name="image_urls"]').value.trim();
    const imageUrls = imageUrlsVal ? imageUrlsVal.split('\n').map(u => u.trim()).filter(Boolean) : [];
    if (platforms.includes('ebay') && imageUrls.length === 0) {
      alert('At least one image URL is required for eBay');
      return;
    }

    // --- Etsy-specific validation ---
    if (platforms.includes('etsy')) {
      if (!form.querySelector('[name="taxonomy_id"]').value) { alert('Etsy taxonomy ID is required'); return; }
      if (!form.querySelector('[name="shipping_profile_id"]').value) { alert('Etsy shipping profile is required'); return; }
    }

    // --- Medusa-specific validation ---
    if (platforms.includes('medusa')) {
      if (!form.querySelector('[name="medusa_category_id"]').value) { alert('Medusa store category is required'); return; }
    }

    // --- Build product object ---
    const fv = (name) => (form.querySelector('[name="' + name + '"]')?.value || '').trim();

    const product = {
      title,
      description,
      price: parseFloat(price).toFixed(2),
      quantity: parseInt(quantity, 10),
      sku: fv('sku') || undefined,
      game: fv('game'),
    };

    if (imageUrls.length > 0) product.image_urls = imageUrls;

    // Tags
    const tagsVal = fv('tags');
    if (tagsVal) product.tags = tagsVal.split(',').map(t => t.trim()).filter(Boolean);

    // Materials
    const matsVal = fv('materials');
    if (matsVal) product.materials = matsVal.split(',').map(m => m.trim()).filter(Boolean);

    // Etsy fields
    if (platforms.includes('etsy')) {
      product.who_made = fv('who_made');
      product.when_made = fv('when_made');
      product.taxonomy_id = fv('taxonomy_id');
      product.shipping_profile_id = fv('shipping_profile_id');
      product.processing_min = fv('processing_min') || '1';
      product.processing_max = fv('processing_max') || '6';
      product.should_auto_renew = fv('should_auto_renew') === 'true';
      product.etsy_state = fv('etsy_state');
      if (fv('etsy_shop_section_id')) product.etsy_shop_section_id = fv('etsy_shop_section_id');

      if (fv('is_personalizable') === 'true') {
        product.is_personalizable = true;
        product.personalization_is_required = false;
        if (fv('personalization_char_count_max')) product.personalization_char_count_max = fv('personalization_char_count_max');
        if (fv('personalization_instructions')) product.personalization_instructions = fv('personalization_instructions');
      }
    }

    // eBay fields
    if (platforms.includes('ebay')) {
      product.ebay_category_id = fv('ebay_category_id') || undefined;
      product.ebay_condition_id = fv('ebay_condition_id') || undefined;
      product.ebay_dispatch_time = fv('ebay_dispatch_time') || undefined;
      product.ebay_pkg_length = fv('ebay_pkg_length') || undefined;
      product.ebay_pkg_width = fv('ebay_pkg_width') || undefined;
      product.ebay_pkg_depth = fv('ebay_pkg_depth') || undefined;
      product.ebay_weight_lbs = fv('ebay_weight_lbs') || undefined;
      product.ebay_weight_oz = fv('ebay_weight_oz') || undefined;
      product.ebay_best_offer = fv('ebay_best_offer') === 'true';

      // Custom item specifics
      const specifics = [];
      for (let i = 0; i < ebaySpecificCount; i++) {
        const sn = fv('ebay_specific_name_' + i);
        const sv = fv('ebay_specific_value_' + i);
        if (sn && sv) specifics.push({ name: sn, value: sv });
      }
      if (specifics.length > 0) product.ebay_item_specifics = specifics;
    }

    // Medusa fields
    if (platforms.includes('medusa')) {
      product.medusa_category_id = fv('medusa_category_id') || undefined;
    }

    // --- Submit ---
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating...';
    addProductResults.style.display = 'block';
    addProductResults.innerHTML = '<div class="listing-status listing-pending">Posting to ' + platforms.join(', ') + '...</div>';

    try {
      const resp = await fetch('/api/listings/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product, platforms }),
      });
      const data = await resp.json();

      if (data.error) {
        addProductResults.innerHTML = `<div class="listing-status listing-error">Error: ${escapeHtml(data.error)}</div>`;
      } else {
        let html = '';
        for (const r of data.results) {
          if (r.success) {
            const link = r.url ? ` <a href="${escapeHtml(r.url)}" target="_blank" style="color:#6c9fff;">View</a>` : '';
            html += `<div class="listing-status listing-success">${escapeHtml(r.platform)} — Created${link}</div>`;
          } else {
            html += `<div class="listing-status listing-error">${escapeHtml(r.platform)} — Failed: ${escapeHtml(r.error)}</div>`;
          }
        }
        addProductResults.innerHTML = html;
      }
    } catch (e) {
      addProductResults.innerHTML = `<div class="listing-status listing-error">Network error: ${escapeHtml(e.message)}</div>`;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Create Listings';
    }
  });

  } // end if (addProductBtn)

  // Checkbox handling: individual rows + select all
  tbody.addEventListener('change', (e) => {
    if (e.target.classList.contains('row-checkbox')) {
      // Numeric SQL tables keep ids as numbers; virtual tables (e.g.
      // spare_parts_stock) use string part_ids — keep both shapes intact so
      // selectedRows.has(row.id) matches whichever the row carries.
      const raw = e.target.dataset.rowId;
      const id = /^\d+$/.test(raw) ? Number(raw) : raw;
      if (e.target.checked) selectedRows.add(id);
      else selectedRows.delete(id);
      updateBulkButton();
    }
  });
  thead.addEventListener('change', (e) => {
    if (e.target.id === 'select-all') {
      const rows = getFilteredRows();
      const start = (currentPage - 1) * PAGE_SIZE;
      const pageRows = rows.slice(start, start + PAGE_SIZE);
      const pageIds = pageRows.map(r => r.id);
      const allSelected = pageIds.every(id => selectedRows.has(id));
      if (allSelected) {
        // All on this page are selected — deselect all
        pageIds.forEach(id => selectedRows.delete(id));
      } else {
        // Some or none selected — select all on this page
        pageIds.forEach(id => selectedRows.add(id));
      }
      updateBulkButton();
      renderTable();
    }
  });
  document.getElementById('modal-save').addEventListener('click', saveModal);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('delete-cancel').addEventListener('click', () => {
    deleteOverlay.style.display = 'none';
    deletingId = null;
  });
  document.getElementById('delete-confirm').addEventListener('click', confirmDelete);

  modalOverlay.addEventListener('click', (e) => {
    if (e.target === modalOverlay) closeModal();
  });

  // Multi-color: show/hide container when main color dropdown changes
  modalForm.addEventListener('change', (e) => {
    const sel = e.target;
    // Self-dropdown "+ Create new" toggle: reveal the paired text input.
    if (sel.classList && sel.classList.contains('self-dropdown')) {
      const targetName = sel.dataset.newInput;
      const input = targetName ? modalForm.querySelector(`[name="${targetName}"]`) : null;
      if (input) {
        if (sel.value === '__new__') {
          input.style.display = '';
          input.focus();
        } else {
          input.style.display = 'none';
          input.value = '';
        }
      }
    }
    if (sel.name === 'color') {
      const container = sel.closest('.form-group').querySelector('.multi-color-container');
      if (!container) return;
      if (sel.value === 'multi') {
        container.style.display = '';
        if (!container.querySelector('.multi-color-row')) {
          refreshMultiContainer(container);
        }
      } else {
        container.style.display = 'none';
      }
    }
    // When a multi-color dropdown is filled, add a new empty one
    if (sel.classList.contains('multi-color-select') && sel.value) {
      // Add remove button if not present
      if (!sel.parentElement.querySelector('.multi-color-remove')) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'multi-color-remove tbl-btn';
        btn.textContent = '\u2715';
        sel.parentElement.appendChild(btn);
      }
      refreshMultiContainer(sel.closest('.multi-color-container'));
    }
  });

  // Multi-color: remove a color row
  modalForm.addEventListener('click', (e) => {
    if (e.target.classList.contains('multi-color-remove')) {
      const row = e.target.closest('.multi-color-row');
      const container = row.closest('.multi-color-container');
      row.remove();
      refreshMultiContainer(container);
    }
  });
  deleteOverlay.addEventListener('click', (e) => {
    if (e.target === deleteOverlay) {
      deleteOverlay.style.display = 'none';
      deletingId = null;
    }
  });

  searchInput.addEventListener('input', (e) => {
    searchTerm = e.target.value;
    currentPage = 1;
    // On the BOM tab, an empty search collapses every auto-expanded card —
    // that's how the user "untoggles" a product they navigated into from
    // the products table.
    if (currentTable === 'product_parts' && !searchTerm) {
      bomExpanded.clear();
    }
    renderTable();
  });

  document.getElementById('collapse-check').addEventListener('change', (e) => {
    groupVariants = e.target.checked;
    expandedGroups.clear();
    currentPage = 1;
    renderTable();
  });

  tbody.addEventListener('click', (e) => {
    // Cost cell "Calc" button — only present when row.cost is null. Hits the
    // compute endpoint, which writes cost + cost_grams back to the row, then
    // re-renders so the cells flip from button → number.
    const costBtn = e.target.closest('[data-cost-calc]');
    if (costBtn) {
      e.stopPropagation();
      const pid = parseInt(costBtn.dataset.costCalc, 10);
      computeOneCost(pid, costBtn);
      return;
    }
    // Re-render thumbnail button — present on the parts table actions column
    // and at the far left of every BOM part row. Both render the same way:
    // POST to the catalog endpoint, swap the icon to a spinner while waiting,
    // then on success rerender the table so any open hover thumbnail picks
    // up the new bytes (Cache-Control on /thumbnails forces revalidation).
    const renderBtn = e.target.closest('[data-render-part]');
    if (renderBtn) {
      e.stopPropagation();
      rerenderThumbnail(renderBtn);
      return;
    }
    // Group variant expand/collapse
    const groupRow = e.target.closest('.group-header');
    if (groupRow) {
      const name = groupRow.dataset.group;
      if (expandedGroups.has(name)) expandedGroups.delete(name);
      else expandedGroups.add(name);
      renderTable();
      return;
    }
    // BOM quantity +/- buttons
    const qtyBtn = e.target.closest('.bom-qty-btn');
    if (qtyBtn) {
      e.stopPropagation();
      const bomId = parseInt(qtyBtn.dataset.bomId);
      const delta = parseInt(qtyBtn.dataset.delta);
      updateBomQuantity(bomId, delta);
      return;
    }
    // BOM "+ Add part" button — opens the parts_list picker modal.
    const addBtn = e.target.closest('[data-bom-add]');
    if (addBtn) {
      e.stopPropagation();
      openBomAddPicker(parseInt(addBtn.dataset.bomAdd, 10));
      return;
    }
    // BOM copy/paste buttons (match by data attr — survives class renames)
    const copyBtn = e.target.closest('[data-bom-copy]');
    if (copyBtn) {
      e.stopPropagation();
      copyBomQuantities(parseInt(copyBtn.dataset.bomCopy));
      return;
    }
    const pasteBtn = e.target.closest('[data-bom-paste]');
    if (pasteBtn && !pasteBtn.disabled) {
      e.stopPropagation();
      pasteBomQuantities(parseInt(pasteBtn.dataset.bomPaste));
      return;
    }
    // BOM card header toggle (expand/collapse)
    const cardHeader = e.target.closest('.bom-card-header');
    if (cardHeader) {
      const pid = parseInt(cardHeader.dataset.bomToggle);
      if (bomExpanded.has(pid)) bomExpanded.delete(pid);
      else bomExpanded.add(pid);
      renderTable();
      return;
    }
    // Bundle component → expand the component's own BOM card and scroll
    // to it. Lets the operator drill from a bundle to a component's parts
    // in one click without losing place.
    const bundleTargetEl = e.target.closest('[data-bundle-target]');
    if (bundleTargetEl) {
      e.stopPropagation();
      const targetId = parseInt(bundleTargetEl.dataset.bundleTarget, 10);
      if (!Number.isNaN(targetId)) {
        bomExpanded.add(targetId);
        renderTable();
        // requestAnimationFrame so the re-rendered card exists in the DOM
        // before we try to scroll to it.
        requestAnimationFrame(() => {
          const card = document.querySelector(`.bom-card[data-bom-pid="${targetId}"]`);
          if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            card.classList.add('bom-card-flash');
            setTimeout(() => card.classList.remove('bom-card-flash'), 1200);
          }
        });
      }
      return;
    }
    // Products table: click anywhere on a data row (outside interactive
    // controls) to jump to that product's BOM entry. Excludes clicks on
    // checkboxes, inputs, and buttons so existing controls keep working.
    if (currentTable === 'products' &&
        !e.target.closest('input, button, a, select, textarea, .col-actions, .col-select')) {
      const tr = e.target.closest('tr[data-id]');
      if (tr) {
        const id = parseInt(tr.dataset.id, 10);
        const product = (tableData['products'] || []).find(p => p.id === id);
        if (product) {
          navigateProductToBom(id, product.sku || '');
          return;
        }
      }
    }
  });

  thead.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const col = th.dataset.sort;
    if (sortColumn === col) {
      sortAsc = !sortAsc;
    } else {
      sortColumn = col;
      sortAsc = true;
    }
    currentPage = 1;
    renderTable();
  });

  document.querySelector('.catalog-table-wrapper').addEventListener('click', (e) => {
    const btn = e.target.closest('.pagination-btn');
    if (!btn || btn.disabled) return;
    const page = btn.dataset.page;
    if (page === 'prev') currentPage--;
    else if (page === 'next') currentPage++;
    else currentPage = parseInt(page);
    renderTable();
    document.querySelector('.catalog-table-scroll').scrollTop = 0;
  });

  // Position hover cards by moving them to document.body
  // (backdrop-filter on .unified-container breaks position:fixed inside it)
  let activeHoverCard = null;
  let activeHoverCell = null;

  document.addEventListener('mouseover', (e) => {
    const cell = e.target.closest('.has-hover-card');
    if (!cell || cell === activeHoverCell) return;
    // Clean up any existing card first
    if (activeHoverCard) {
      activeHoverCard.remove();
      activeHoverCard = null;
      activeHoverCell = null;
    }
    const card = cell.querySelector('.hover-card');
    if (!card) return;
    // Clone the card and append to body so fixed positioning works correctly
    const clone = card.cloneNode(true);
    clone.className = 'hover-card hover-card-floating';
    document.body.appendChild(clone);
    activeHoverCard = clone;
    activeHoverCell = cell;

    const anchor = cell.querySelector('.hover-trigger') || cell;
    const rect = anchor.getBoundingClientRect();
    // Measure
    clone.style.left = '-9999px';
    clone.style.top = '-9999px';
    clone.style.display = 'block';
    const cardW = clone.offsetWidth;
    const cardH = clone.offsetHeight;
    let left = rect.left;
    let top = rect.bottom + 4;
    if (left + cardW > window.innerWidth - 8) left = window.innerWidth - cardW - 8;
    if (left < 8) left = 8;
    if (top + cardH > window.innerHeight - 8) top = rect.top - cardH - 4;
    clone.style.left = left + 'px';
    clone.style.top = top + 'px';
  });

  document.addEventListener('mouseout', (e) => {
    const cell = e.target.closest('.has-hover-card');
    if (!cell || cell !== activeHoverCell) return;
    if (cell.contains(e.relatedTarget)) return;
    if (activeHoverCard) {
      activeHoverCard.remove();
      activeHoverCard = null;
      activeHoverCell = null;
    }
  });

  // Expose for inline onclick handlers
  window.catalogEditor = { editRow, deleteRow, printRow };

  // "Calculate all costs" toolbar button (products tab only).
  // Click once to start the sweep; click again mid-sweep to stop it.
  const calcAllBtn = document.getElementById('btn-calc-all-costs');
  if (calcAllBtn) {
    calcAllBtn.addEventListener('click', (e) => {
      if (calcAllBtn.classList.contains('btn-calc-running')) {
        batchAbort = true;
      } else if (currentTable === 'products' && selectedRows.size > 0) {
        // Selected mode: recompute exactly those rows, force-recompute even
        // if they already have a stored cost (the user explicitly picked them).
        calculateAllCosts({ productIds: [...selectedRows], forceAll: true });
      } else {
        // Shift+click forces a recompute of every product, even ones that
        // already have a fully populated cost row.
        calculateAllCosts({ forceAll: e.shiftKey });
      }
    });
  }

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------

  // Load capabilities BEFORE first render so non-admin users never see the
  // Edit/Del/Add/Bulk-edit buttons even briefly.
  fetchUserCapabilities().then(() => {
    updateToolbarButtons();
    return refresh();
  });
})();
