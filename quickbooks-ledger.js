/**
 * Local QuickBooks ledger.
 *
 * Mirrors the data the accounting page needs into SQLite so the page can
 * render entirely offline. The page never calls QB; it reads from these
 * tables. The "Sync with QuickBooks" button is the only thing that talks
 * to QB — it pulls fresh data via quickbooks-api and upserts the rows here.
 *
 * If QB is unreachable, syncs fail per-slice but the existing rows stay
 * intact, so the page keeps showing whatever was last synced.
 *
 * Storage shape:
 *   • qb_accounts                 — full chart-of-accounts row (replace-all)
 *   • qb_transactions             — per-account TransactionList rows (upsert,
 *                                   then delete-stale within the synced
 *                                   (accountId, date-range) window)
 *   • qb_pnl_snapshots            — full P&L response keyed by (from,to)
 *   • qb_owner_draws_snapshots    — owner-draws result keyed by (from,to)
 *   • qb_sync_state               — singleton row with last_sync_at and a
 *                                   per-slice status JSON
 */

const catalogDb = require('./db');
const qbApi = require('./quickbooks-api');

function db() {
  return catalogDb.getDb();
}

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------

function getSyncState() {
  const row = db().prepare(
    `SELECT last_sync_at, last_status, slices_json FROM qb_sync_state WHERE id = 1`
  ).get();
  if (!row) return { lastSyncAt: null, lastStatus: null, slices: {} };
  let slices = {};
  try { slices = JSON.parse(row.slices_json || '{}'); } catch { /* ignore */ }
  return { lastSyncAt: row.last_sync_at, lastStatus: row.last_status, slices };
}

function setSyncState({ lastSyncAt, lastStatus, slices }) {
  db().prepare(`
    INSERT INTO qb_sync_state (id, last_sync_at, last_status, slices_json)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      last_sync_at = excluded.last_sync_at,
      last_status = excluded.last_status,
      slices_json = excluded.slices_json
  `).run(lastSyncAt, lastStatus, JSON.stringify(slices || {}));
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

function getAccounts() {
  const rows = db().prepare(
    `SELECT id, name, type, subtype, currency, current_balance, active, fetched_at
     FROM qb_accounts
     WHERE active = 1
     ORDER BY type, name`
  ).all();
  // Bank first, then credit card — matches what the live API used to return.
  const typeOrder = { 'Bank': 0, 'Credit Card': 1 };
  return rows
    .map(r => ({
      id: r.id,
      name: r.name,
      type: r.type,
      subtype: r.subtype,
      currency: r.currency || 'USD',
      currentBalance: r.current_balance || 0,
      active: !!r.active,
      fetchedAt: r.fetched_at,
    }))
    .sort((a, b) => {
      const t = (typeOrder[a.type] ?? 99) - (typeOrder[b.type] ?? 99);
      return t !== 0 ? t : a.name.localeCompare(b.name);
    });
}

async function syncAccounts() {
  const fresh = await qbApi.listAccounts();
  const now = Date.now();
  const upsert = db().prepare(`
    INSERT INTO qb_accounts (id, name, type, subtype, currency, current_balance, active, fetched_at)
    VALUES (@id, @name, @type, @subtype, @currency, @current_balance, @active, @fetched_at)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      type = excluded.type,
      subtype = excluded.subtype,
      currency = excluded.currency,
      current_balance = excluded.current_balance,
      active = excluded.active,
      fetched_at = excluded.fetched_at
  `);
  const tx = db().transaction((rows) => {
    for (const a of rows) {
      upsert.run({
        id: String(a.id),
        name: a.name,
        type: a.type,
        subtype: a.subtype || null,
        currency: a.currency || 'USD',
        current_balance: a.currentBalance || 0,
        active: a.active ? 1 : 0,
        fetched_at: now,
      });
    }
  });
  tx(fresh);
  return { count: fresh.length };
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

function getTransactions({ accountIds, from, to }) {
  if (!Array.isArray(accountIds) || accountIds.length === 0) {
    return { transactions: [], totals: { count: 0, inflow: 0, outflow: 0, net: 0 }, totalsByAccount: {}, period: { from, to }, currency: 'USD' };
  }
  const placeholders = accountIds.map(() => '?').join(',');
  const rows = db().prepare(`
    SELECT t.*, COALESCE(g.tag, '') AS tag
    FROM qb_transactions t
    LEFT JOIN qb_transaction_tags g
      ON g.txn_type = t.txn_type AND g.txn_id = t.txn_id
    WHERE t.account_id IN (${placeholders})
      AND t.date >= ? AND t.date <= ?
    ORDER BY t.date DESC, t.txn_id DESC
  `).all(...accountIds.map(String), from, to);

  const transactions = rows.map(r => {
    let categories = null;
    try { categories = r.categories_json ? JSON.parse(r.categories_json) : null; } catch { /* ignore */ }
    return {
      date: r.date,
      type: r.txn_type,
      docNum: r.doc_num || '',
      txnId: r.txn_id,
      name: r.name || '',
      memo: r.memo || '',
      splitAccount: r.split_account || '',
      amount: r.amount,
      accountId: r.account_id,
      accountName: r.account_name || '',
      accountType: r.account_type || '',
      categories: categories || undefined,
      tag: r.tag || '',
    };
  });

  // Totals + per-account totals match the live API shape so the route stays
  // a drop-in replacement.
  let inflow = 0, outflow = 0;
  const totalsByAccount = {};
  for (const t of transactions) {
    if (t.amount > 0) inflow += t.amount; else outflow += t.amount;
    const k = t.accountId;
    if (!totalsByAccount[k]) {
      totalsByAccount[k] = {
        accountName: t.accountName, accountType: t.accountType,
        count: 0, inflow: 0, outflow: 0, net: 0,
      };
    }
    const a = totalsByAccount[k];
    a.count += 1;
    if (t.amount > 0) a.inflow += t.amount; else a.outflow += t.amount;
    a.net = a.inflow + a.outflow;
  }

  // Currency: peek at any one synced account; default USD.
  const currencyRow = db().prepare(
    `SELECT currency FROM qb_accounts WHERE id = ? LIMIT 1`
  ).get(String(accountIds[0]));

  return {
    period: { from, to },
    currency: currencyRow?.currency || 'USD',
    transactions,
    totals: { count: transactions.length, inflow, outflow, net: inflow + outflow },
    totalsByAccount,
  };
}

async function syncTransactions({ accountIds, from, to }) {
  if (!Array.isArray(accountIds) || accountIds.length === 0) {
    throw new Error('accountIds (non-empty) required');
  }
  // Resolve account metadata from the local accounts table — that's what
  // qbApi.fetchTransactionList expects (id/name/type). Falls back to a live
  // listAccounts call if the local table is empty (first sync ever).
  let accountsLocal = getAccounts();
  if (accountsLocal.length === 0) {
    await syncAccounts();
    accountsLocal = getAccounts();
  }
  const accounts = accountIds
    .map(id => accountsLocal.find(a => String(a.id) === String(id)))
    .filter(Boolean);
  if (accounts.length === 0) {
    throw new Error('No matching accounts in local ledger for ' + accountIds.join(','));
  }

  const fresh = await qbApi.fetchTransactionList({ accounts, from, to });
  const now = Date.now();
  const txs = fresh.transactions || [];

  const upsert = db().prepare(`
    INSERT INTO qb_transactions (
      txn_type, txn_id, account_id, date, amount, doc_num, name, memo,
      split_account, categories_json, account_name, account_type, raw_json, fetched_at
    ) VALUES (
      @txn_type, @txn_id, @account_id, @date, @amount, @doc_num, @name, @memo,
      @split_account, @categories_json, @account_name, @account_type, @raw_json, @fetched_at
    )
    ON CONFLICT(txn_type, txn_id, account_id) DO UPDATE SET
      date = excluded.date,
      amount = excluded.amount,
      doc_num = excluded.doc_num,
      name = excluded.name,
      memo = excluded.memo,
      split_account = excluded.split_account,
      categories_json = excluded.categories_json,
      account_name = excluded.account_name,
      account_type = excluded.account_type,
      raw_json = excluded.raw_json,
      fetched_at = excluded.fetched_at
  `);

  // After upsert, anything in the (account, date-window) that we didn't
  // see this round was deleted in QB or re-categorized off this account.
  // We delete by fetched_at < this sync's start so we don't touch other
  // accounts/windows.
  const placeholders = accountIds.map(() => '?').join(',');
  const deleteStale = db().prepare(`
    DELETE FROM qb_transactions
    WHERE account_id IN (${placeholders})
      AND date >= ? AND date <= ?
      AND fetched_at < ?
  `);

  let inserted = 0;
  const tx = db().transaction(() => {
    for (const t of txs) {
      upsert.run({
        txn_type: t.type || '',
        txn_id: String(t.txnId || ''),
        account_id: String(t.accountId || ''),
        date: t.date || '',
        amount: t.amount || 0,
        doc_num: t.docNum || '',
        name: t.name || '',
        memo: t.memo || '',
        split_account: t.splitAccount || '',
        categories_json: t.categories ? JSON.stringify(t.categories) : null,
        account_name: t.accountName || '',
        account_type: t.accountType || '',
        raw_json: null,
        fetched_at: now,
      });
      inserted += 1;
    }
    deleteStale.run(...accountIds.map(String), from, to, now);
  });
  tx();
  return { count: inserted, period: fresh.period };
}

// ---------------------------------------------------------------------------
// Profit & Loss (snapshot)
// ---------------------------------------------------------------------------

function getProfitAndLoss(from, to) {
  const row = db().prepare(
    `SELECT data_json, fetched_at FROM qb_pnl_snapshots
     WHERE period_from = ? AND period_to = ?`
  ).get(from, to);
  if (!row) return null;
  try {
    const data = JSON.parse(row.data_json);
    return { ...data, fetchedAt: row.fetched_at };
  } catch { return null; }
}

async function syncProfitAndLoss(from, to) {
  const fresh = await qbApi.fetchProfitAndLoss(from, to);
  db().prepare(`
    INSERT INTO qb_pnl_snapshots (period_from, period_to, data_json, fetched_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(period_from, period_to) DO UPDATE SET
      data_json = excluded.data_json,
      fetched_at = excluded.fetched_at
  `).run(from, to, JSON.stringify(fresh), Date.now());
  return fresh;
}

// ---------------------------------------------------------------------------
// Owner draws (snapshot)
// ---------------------------------------------------------------------------

function getOwnerDraws(from, to) {
  const row = db().prepare(
    `SELECT data_json, fetched_at FROM qb_owner_draws_snapshots
     WHERE period_from = ? AND period_to = ?`
  ).get(from, to);
  if (!row) return null;
  try {
    const data = JSON.parse(row.data_json);
    return { ...data, fetchedAt: row.fetched_at };
  } catch { return null; }
}

async function syncOwnerDraws(from, to) {
  const fresh = await qbApi.fetchOwnerDrawsNet(from, to);
  db().prepare(`
    INSERT INTO qb_owner_draws_snapshots (period_from, period_to, data_json, fetched_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(period_from, period_to) DO UPDATE SET
      data_json = excluded.data_json,
      fetched_at = excluded.fetched_at
  `).run(from, to, JSON.stringify(fresh), Date.now());
  return fresh;
}

// ---------------------------------------------------------------------------
// Composite sync — refresh every slice for a given date range
// ---------------------------------------------------------------------------

/**
 * Run all four syncs in parallel for the given date range. Each slice
 * succeeds or fails independently; partial failures don't roll back the
 * successful slices. Returns:
 *   {
 *     status: 'ok' | 'partial' | 'error',
 *     slices: {
 *       accounts:     { ok: bool, error?: string, count?: number },
 *       transactions: { ok, error?, count?, period? },
 *       pnl:          { ok, error? },
 *       ownerDraws:   { ok, error? },
 *     },
 *     lastSyncAt,
 *   }
 */
async function syncAll({ accountIds, from, to }) {
  const startedAt = Date.now();
  // Accounts must complete before transactions (the txn sync needs account
  // metadata to issue per-account QB queries). After that the remaining
  // three slices run in parallel.
  const slices = {};
  try {
    const r = await syncAccounts();
    slices.accounts = { ok: true, count: r.count };
  } catch (e) {
    slices.accounts = { ok: false, error: e.message || String(e) };
  }

  // If accountIds wasn't supplied, default to every active account in the
  // ledger. This makes "sync everything" the natural one-button behavior.
  let txnAccountIds = Array.isArray(accountIds) && accountIds.length > 0
    ? accountIds
    : getAccounts().map(a => a.id);

  const [txnRes, pnlRes, drawsRes] = await Promise.allSettled([
    txnAccountIds.length > 0
      ? syncTransactions({ accountIds: txnAccountIds, from, to })
      : Promise.resolve({ count: 0 }),
    syncProfitAndLoss(from, to),
    syncOwnerDraws(from, to),
  ]);

  slices.transactions = txnRes.status === 'fulfilled'
    ? { ok: true, count: txnRes.value.count || 0, period: txnRes.value.period }
    : { ok: false, error: txnRes.reason?.message || String(txnRes.reason) };
  slices.pnl = pnlRes.status === 'fulfilled'
    ? { ok: true }
    : { ok: false, error: pnlRes.reason?.message || String(pnlRes.reason) };
  slices.ownerDraws = drawsRes.status === 'fulfilled'
    ? { ok: true }
    : { ok: false, error: drawsRes.reason?.message || String(drawsRes.reason) };

  const okCount = Object.values(slices).filter(s => s.ok).length;
  const total = Object.keys(slices).length;
  const status = okCount === total ? 'ok' : (okCount === 0 ? 'error' : 'partial');

  const finishedAt = Date.now();
  setSyncState({ lastSyncAt: finishedAt, lastStatus: status, slices });
  return { status, slices, lastSyncAt: finishedAt, durationMs: finishedAt - startedAt };
}

module.exports = {
  // reads
  getAccounts,
  getTransactions,
  getProfitAndLoss,
  getOwnerDraws,
  getSyncState,
  // writes
  syncAccounts,
  syncTransactions,
  syncProfitAndLoss,
  syncOwnerDraws,
  syncAll,
};
