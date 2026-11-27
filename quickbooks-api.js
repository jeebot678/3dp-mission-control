/**
 * QuickBooks Online API helpers — read-only.
 *
 * Pulls credentials from token-manager (in-memory access token, realmId,
 * environment), so callers don't think about auth. token-manager owns the
 * background refresh; we just consume the latest access token on demand.
 *
 * Currently exposes:
 *   fetchProfitAndLoss(start, end) → normalized income/expenses/net + per-account
 */

const tokenManager = require('./token-manager');

const PRODUCTION_HOST = 'https://quickbooks.api.intuit.com';
const SANDBOX_HOST = 'https://sandbox-quickbooks.api.intuit.com';

function apiHost() {
  const { environment } = tokenManager.getQuickbooksCredentials();
  return environment === 'sandbox' ? SANDBOX_HOST : PRODUCTION_HOST;
}

/**
 * Walk a QB Rows container and return every Data leaf as { name, amount }.
 * Sections are recursed into so nested account hierarchies flatten down.
 */
function flattenLeafRows(rowsContainer) {
  const out = [];
  const arr = rowsContainer?.Row;
  if (!Array.isArray(arr)) return out;
  for (const row of arr) {
    if (row.type === 'Data') {
      const name = row.ColData?.[0]?.value || '(unnamed)';
      const amount = parseFloat(row.ColData?.[1]?.value || '0') || 0;
      out.push({ name, amount });
    } else if (row.type === 'Section') {
      out.push(...flattenLeafRows(row.Rows));
    }
  }
  return out;
}

/**
 * Find a top-level section by `group` name (e.g. "Income", "Expenses") and
 * return its summary total + flattened leaf accounts.
 */
function extractSection(report, groupName) {
  const rows = report.Rows?.Row;
  if (!Array.isArray(rows)) return { total: 0, accounts: [] };
  for (const row of rows) {
    if (row.type === 'Section' && row.group === groupName) {
      const total = parseFloat(row.Summary?.ColData?.[1]?.value || '0') || 0;
      const accounts = flattenLeafRows(row.Rows);
      return { total, accounts };
    }
  }
  return { total: 0, accounts: [] };
}

/**
 * Net income in QB P&L is a sibling section without its own sub-rows — just
 * a Summary row with the bottom-line number.
 */
function extractNetIncome(report) {
  const rows = report.Rows?.Row;
  if (!Array.isArray(rows)) return 0;
  for (const row of rows) {
    if (row.group === 'NetIncome') {
      return parseFloat(row.Summary?.ColData?.[1]?.value || '0') || 0;
    }
  }
  return 0;
}

/**
 * Fetch the Profit & Loss report for [startDate, endDate] (YYYY-MM-DD,
 * inclusive — QB treats end_date as the last day of the window) and
 * normalize it down to a small JSON shape:
 *
 *   {
 *     realmId, currency,
 *     period: { from, to },
 *     income:   { total: number, accounts: [{name, amount}, ...] },
 *     expenses: { total: number, accounts: [{name, amount}, ...] },
 *     net: number,
 *   }
 *
 * Money values are dollars (floats) — that's how QB returns them, and we
 * pass them through unchanged. The orders-ledger summary on the same page
 * uses cents (integers); the frontend normalizes for display.
 */
async function fetchProfitAndLoss(startDate, endDate) {
  const { accessToken, realmId } = tokenManager.getQuickbooksCredentials();
  const url = `${apiHost()}/v3/company/${realmId}/reports/ProfitAndLoss`
    + `?start_date=${encodeURIComponent(startDate)}`
    + `&end_date=${encodeURIComponent(endDate)}`
    + `&minorversion=70`;

  const resp = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'application/json',
      // QB caches identical report URLs server-side for ~1 min. Asking for
      // no-cache + a unique correlation id forces a fresh evaluation so
      // newly-posted transactions show up immediately on sync.
      'Cache-Control': 'no-cache',
      'Request-Id': `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    },
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`QuickBooks P&L HTTP ${resp.status}: ${body.slice(0, 300)}`);
  }
  const data = await resp.json();

  // COGS is its own top-level section in QB's P&L. The accounting page
  // treats COGS as an expense (since the user pays for inventory/shipping
  // in real money via the credit card or bank) — UI-side it gets merged
  // with Expenses for the "all expenses" view.
  return {
    realmId,
    currency: data.Header?.Currency || 'USD',
    period: {
      from: data.Header?.StartPeriod || startDate,
      to: data.Header?.EndPeriod || endDate,
    },
    income: extractSection(data, 'Income'),
    cogs: extractSection(data, 'COGS'),
    expenses: extractSection(data, 'Expenses'),
    net: extractNetIncome(data),
  };
}

/**
 * Run a QB SQL-like query against the v3 endpoint and return the parsed
 * QueryResponse object. The caller pulls the entity it cares about off
 * `.QueryResponse[<EntityName>]`.
 */
async function runQuery(query) {
  const { accessToken, realmId } = tokenManager.getQuickbooksCredentials();
  const url = `${apiHost()}/v3/company/${realmId}/query`
    + `?query=${encodeURIComponent(query)}`
    + `&minorversion=70`;
  const resp = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'application/json',
      // QB caches identical report URLs server-side for ~1 min. Asking for
      // no-cache + a unique correlation id forces a fresh evaluation so
      // newly-posted transactions show up immediately on sync.
      'Cache-Control': 'no-cache',
      'Request-Id': `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    },
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`QuickBooks query HTTP ${resp.status}: ${body.slice(0, 300)}`);
  }
  return resp.json();
}

/**
 * List the two accounts the accounting page tracks: 110 · Checking Account
 * (the business bank) and 240 · Business Credit Card. QB's chart-of-accounts
 * names start with the account number prefix, so we whitelist by leading
 * "110 " or "240 ". Everything else (Cash on Hand, Petty Cash, PayPal,
 * Inventory, etc.) is hidden — they're either placeholders or legacy.
 *
 * Returns: [{ id, name, type, subtype, currency, currentBalance, active }, ...]
 * sorted: bank → credit card.
 */
async function listAccounts() {
  const data = await runQuery(
    "SELECT Id, Name, AccountType, AccountSubType, CurrencyRef, CurrentBalance, Active "
    + "FROM Account "
    + "WHERE Active = true "
    + "AND AccountType IN ('Bank', 'Credit Card') "
    + "MAXRESULTS 500"
  );
  const rows = data.QueryResponse?.Account || [];
  const typeOrder = { 'Bank': 0, 'Credit Card': 1 };
  const TRACKED_PREFIX_RX = /^(110|240)\s/;
  return rows
    .filter(a => TRACKED_PREFIX_RX.test(a.Name || ''))
    .map(a => ({
      id: a.Id,
      name: a.Name,
      type: a.AccountType,
      subtype: a.AccountSubType,
      currency: a.CurrencyRef?.value || 'USD',
      currentBalance: typeof a.CurrentBalance === 'number' ? a.CurrentBalance : 0,
      active: !!a.Active,
    }))
    .sort((a, b) => {
      const t = (typeOrder[a.type] ?? 99) - (typeOrder[b.type] ?? 99);
      return t !== 0 ? t : a.name.localeCompare(b.name);
    });
}

/**
 * Fetch transactions for one or more QB accounts over [startDate, endDate].
 *
 * `accounts` is an array of `{ id, name, type }` records (typically pulled
 * from `listAccounts()`). For each, we issue an independent TransactionList
 * report request, post-filter the rows by the account's ID using the
 * `account_name` column (don't trust the `account` query-string filter —
 * it's been observed to return unfiltered data, which is what made every
 * tab show the same transactions), tag each row with its source account,
 * apply the sign flip for Credit Card rows, and merge into one list sorted
 * newest-first.
 *
 * Per-row shape: { date, type, docNum, txnId, name, memo, splitAccount,
 *                  amount, accountId, accountName, accountType }
 *
 * Returned shape:
 *   {
 *     period, currency,
 *     transactions: [...],
 *     totals: { count, inflow, outflow, net },
 *     totalsByAccount: { [accountId]: { count, inflow, outflow, net } }
 *   }
 */
async function fetchTransactionList({ accounts, from, to }) {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error('accounts (non-empty array) required');
  }
  const { accessToken, realmId } = tokenManager.getQuickbooksCredentials();

  const perAccount = await Promise.all(accounts.map(async (acct) => {
    const params = new URLSearchParams({
      start_date: from,
      end_date: to,
      // We still pass the QB-side filter — when it works, it shrinks the
      // payload — but we DO NOT trust it. Post-filter below.
      account: String(acct.id),
      columns: 'tx_date,txn_type,doc_num,txn_id,name,memo,split_acc,account_name,subt_nat_amount',
      minorversion: '70',
    });
    const url = `${apiHost()}/v3/company/${realmId}/reports/TransactionList?${params}`;
    const resp = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Accept': 'application/json',
        'Cache-Control': 'no-cache',
        'Request-Id': `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
      },
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`QuickBooks TransactionList HTTP ${resp.status}: ${body.slice(0, 300)}`);
    }
    const data = await resp.json();
    return { acct, report: data };
  }));

  // Merge the parsed results into one list. Each call's rows are filtered to
  // only those whose `account_name.id` matches the requested account, which
  // is what eliminates the "every tab shows everything" bug.
  const merged = [];
  const totalsByAccount = {};
  let currency = 'USD';
  let earliestPeriodFrom = null;
  let latestPeriodTo = null;

  for (const { acct, report } of perAccount) {
    if (report.Header?.Currency) currency = report.Header.Currency;
    if (report.Header?.StartPeriod) earliestPeriodFrom = report.Header.StartPeriod;
    if (report.Header?.EndPeriod) latestPeriodTo = report.Header.EndPeriod;

    const parsed = parseAndFilterReport(report, acct);
    merged.push(...parsed);

    let inflow = 0, outflow = 0;
    for (const t of parsed) {
      if (t.amount > 0) inflow += t.amount;
      else outflow += t.amount;
    }
    totalsByAccount[acct.id] = {
      accountName: acct.name,
      accountType: acct.type,
      count: parsed.length,
      inflow,
      outflow,
      net: inflow + outflow,
    };
  }

  merged.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  // Enrich every row with the offset-account list (the actual "category"). The
  // TransactionList report's Split column is `-Split-` for any multi-line txn,
  // so we re-fetch each entity's Line array via the Query API and resolve
  // categories from there. Failure is non-fatal — splitAccount stays as the
  // fallback.
  try {
    await enrichWithCategories(merged, accounts);
  } catch (e) {
    console.error('[quickbooks] enrichWithCategories failed:', e.message);
  }

  let inflow = 0, outflow = 0;
  for (const t of merged) {
    if (t.amount > 0) inflow += t.amount;
    else outflow += t.amount;
  }

  return {
    period: { from: earliestPeriodFrom || from, to: latestPeriodTo || to },
    currency,
    transactions: merged,
    totals: {
      count: merged.length,
      inflow,
      outflow,
      net: inflow + outflow,
    },
    totalsByAccount,
  };
}

/**
 * Parse a TransactionList JSON report into per-row records, KEEPING ONLY
 * rows whose `account_name` id matches the queried account. Applies the
 * sign flip for Credit Card accounts so positive=money-in everywhere on
 * the page.
 */
function parseAndFilterReport(report, acct) {
  const flipSign = acct.type === 'Credit Card';
  const cols = report.Columns?.Column || [];
  const colIdx = (matcher) => cols.findIndex(matcher);
  const idx = {
    date:        colIdx(c => c.ColType === 'tx_date'        || c.ColTitle === 'Date'),
    type:        colIdx(c => c.ColType === 'txn_type'       || c.ColTitle === 'Transaction Type'),
    docNum:      colIdx(c => c.ColType === 'doc_num'        || c.ColTitle === 'Num'),
    txnId:       colIdx(c => c.ColType === 'txn_id'         || c.ColTitle === 'Transaction ID'),
    name:        colIdx(c => c.ColType === 'name'           || c.ColTitle === 'Name'),
    memo:        colIdx(c => c.ColType === 'memo'           || c.ColTitle === 'Memo/Description'),
    splitAcc:    colIdx(c => c.ColType === 'split_acc'      || c.ColTitle === 'Split'),
    accountName: colIdx(c => c.ColType === 'account_name'   || c.ColTitle === 'Account'),
    amount:      colIdx(c => c.ColType === 'subt_nat_amount' || c.ColTitle === 'Amount'),
  };

  const out = [];
  function walk(rows) {
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
      if (r.type === 'Data' && Array.isArray(r.ColData)) {
        const c = r.ColData;
        // The account_name column carries both `value` (display) and `id`.
        // Match on id — that's the canonical reference and survives renames.
        const rowAccountId = c[idx.accountName]?.id;
        if (rowAccountId && String(rowAccountId) !== String(acct.id)) {
          continue; // belongs to a different account, drop it
        }
        const rawAmount = parseFloat(c[idx.amount]?.value || '0') || 0;
        // QB sometimes leaves txn_id off and instead carries the id alongside
        // the txn_type cell as `c[idx.type]?.id`. Fall back to that so tagging
        // works regardless of which shape the report comes back in.
        const txnIdVal =
          (idx.txnId >= 0 && c[idx.txnId]?.value) ||
          c[idx.type]?.id ||
          '';
        out.push({
          date: c[idx.date]?.value || '',
          type: c[idx.type]?.value || '',
          docNum: c[idx.docNum]?.value || '',
          txnId: String(txnIdVal || ''),
          name: c[idx.name]?.value || '',
          memo: c[idx.memo]?.value || '',
          splitAccount: c[idx.splitAcc]?.value || '',
          amount: flipSign ? -rawAmount : rawAmount,
          accountId: acct.id,
          accountName: acct.name,
          accountType: acct.type,
        });
      } else if (r.type === 'Section' && r.Rows) {
        walk(r.Rows.Row);
      }
    }
  }
  walk(report.Rows?.Row);
  return out;
}

// QB display txn_type → Query-API entity name. Display strings vary slightly
// by locale and QB version; rows whose type isn't in this map are left with
// whatever splitAccount the report carried (fallback path on the frontend).
const TXN_TYPE_TO_ENTITY = {
  'Expense': 'Purchase',
  'Check': 'Purchase',
  'Credit Card Expense': 'Purchase',
  'Cash Expense': 'Purchase',
  'Bill': 'Bill',
  'Bill Payment (Check)': 'BillPaymentCheck',
  'Bill Payment (Credit Card)': 'BillPaymentCreditCard',
  'Bill Payment': 'BillPaymentCheck',
  'Deposit': 'Deposit',
  'Journal Entry': 'JournalEntry',
  'Transfer': 'Transfer',
  'Sales Receipt': 'SalesReceipt',
  'Invoice': 'Invoice',
  'Refund': 'RefundReceipt',
  'Refund Receipt': 'RefundReceipt',
  'Vendor Credit': 'VendorCredit',
};

/**
 * Pull category names + ids off a fetched QB entity's Line array, excluding
 * any line whose AccountRef matches the account this txn was listed under.
 * Returns parallel arrays so callers can match by id (reliable) or name.
 *
 * `accountIds[i]` is null for entries that came from an Item ref (not an
 * AccountRef) — items would need an extra lookup to resolve to their
 * income/expense account.
 */
function categoriesFromEntity(entity, ourAccountId) {
  const seenKeys = new Set();
  const names = [];
  const accountIds = [];
  const push = (name, id) => {
    if (!name && !id) return;
    const key = id ? `id:${id}` : `name:${name}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    names.push(name || '');
    accountIds.push(id ? String(id) : null);
  };

  // Transfers don't have Lines — they have From/ToAccountRef pair.
  if (entity?.FromAccountRef && entity?.ToAccountRef) {
    const other = String(entity.FromAccountRef.value) === String(ourAccountId)
      ? entity.ToAccountRef
      : entity.FromAccountRef;
    if (other?.name || other?.value) push(other.name, other.value);
    return { names, accountIds };
  }

  const lines = Array.isArray(entity?.Line) ? entity.Line : [];
  for (const line of lines) {
    if (line.DetailType === 'SubTotalLineDetail') continue;

    // Account-based blocks expose the offset account directly.
    const acctRef =
      line.AccountBasedExpenseLineDetail?.AccountRef ||
      line.DepositLineDetail?.AccountRef ||
      line.JournalEntryLineDetail?.AccountRef ||
      null;
    if (acctRef?.value && String(acctRef.value) !== String(ourAccountId)) {
      push(acctRef.name, acctRef.value);
    }

    // Item-based blocks (ItemBasedExpenseLineDetail on Purchase/Bill, and
    // SalesItemLineDetail on SalesReceipt/Invoice/RefundReceipt) reference an
    // Item rather than an account. Showing the Item name reads correctly in a
    // register view; resolving to the item's ExpenseAccountRef/IncomeAccountRef
    // would need another batch query.
    const itemName =
      line.ItemBasedExpenseLineDetail?.ItemRef?.name ||
      line.SalesItemLineDetail?.ItemRef?.name;
    if (itemName) push(itemName, null);
  }
  return { names, accountIds };
}

/**
 * Mutates `transactions` in place: sets `t.categories = [...]` based on each
 * txn's actual Line items fetched from the QB Query API, batched per entity
 * type. Rows whose type doesn't map to an entity are left untouched.
 */
async function enrichWithCategories(transactions /* [{type,txnId,accountId,...}] */, accounts) {
  // Group ids by mapped entity type.
  const byEntity = new Map();
  for (const t of transactions) {
    const entity = TXN_TYPE_TO_ENTITY[t.type];
    if (!entity || !t.txnId) continue;
    if (!byEntity.has(entity)) byEntity.set(entity, new Set());
    byEntity.get(entity).add(String(t.txnId));
  }
  if (byEntity.size === 0) return;

  // Run one or more SELECT … WHERE Id IN (…) per entity type. QB's documented
  // query length cap is ~4000 chars; chunk to 75 ids to stay well under.
  const fetched = new Map(); // `${entity}::${id}` → entity record
  for (const [entity, idSet] of byEntity) {
    const ids = [...idSet];
    for (let i = 0; i < ids.length; i += 75) {
      const chunk = ids.slice(i, i + 75);
      const inList = chunk.map(id => `'${id.replace(/'/g, "\\'")}'`).join(',');
      const sql = `SELECT * FROM ${entity} WHERE Id IN (${inList}) MAXRESULTS 1000`;
      try {
        const data = await runQuery(sql);
        const rows = data?.QueryResponse?.[entity] || [];
        for (const r of rows) fetched.set(`${entity}::${r.Id}`, r);
      } catch (e) {
        // Soft-fail per chunk so one bad entity type doesn't blank the rest.
        console.error(`[quickbooks] enrichment query failed for ${entity}:`, e.message);
      }
    }
  }

  let enriched = 0;
  let unmatched = 0;
  const unmappedTypes = new Set();
  for (const t of transactions) {
    const entity = TXN_TYPE_TO_ENTITY[t.type];
    if (!entity) { unmappedTypes.add(t.type); continue; }
    const rec = fetched.get(`${entity}::${t.txnId}`);
    if (!rec) { unmatched++; continue; }
    const { names, accountIds } = categoriesFromEntity(rec, t.accountId);
    if (names.length) {
      t.categories = names;
      t.categoryAccountIds = accountIds;
      enriched++;
    }
  }
  console.log(
    `[quickbooks] enrichWithCategories: ${enriched}/${transactions.length} rows enriched, `
    + `${unmatched} ids missing from query, `
    + `unmapped types: ${unmappedTypes.size ? [...unmappedTypes].join(', ') : 'none'}`
  );
}

/**
 * Net owner-equity cashflow against the tracked bank/CC accounts over
 * [from, to]. Two-step:
 *
 *   1. Find equity / liability accounts in the chart of accounts that match
 *      common owner-draw / owner-contribution naming patterns or have a QB
 *      subtype that explicitly represents one (OwnersEquity,
 *      PartnerDistributions, PartnerContributions). Bookkeeping-only equity
 *      (Retained Earnings, Opening Balance Equity, Treasury / Preferred
 *      Stock) is skipped.
 *
 *   2. Walk each tracked bank/CC account's TransactionList report and sum
 *      `subt_nat_amount` from rows whose `split_acc` matches one of the
 *      account names from step 1. Querying TransactionList with the equity
 *      account as the filter doesn't work — QB only returns transactions
 *      where the equity account is the *primary* account on the entry,
 *      which excludes the typical owner-draw shape (Expense / Bill paid
 *      from a bank, with equity on a category line).
 *
 * Returned shape:
 *   { net, currency, accounts: [{ name, amount }, ...] }
 *
 * `net` is **bank-side**: positive = money flowed INTO the business
 * (owner net contributed), negative = money flowed OUT (owner net drew).
 *
 * Limitation: rows whose `split_acc` is "-Split-" (multi-line transactions)
 * are not counted, since we don't know what fraction landed on the equity
 * line without a per-entity Line lookup. Most owner-draw transactions are
 * single-line, so this is rarely material.
 */
async function fetchOwnerDrawsNet(from, to) {
  console.log(`[quickbooks] owner draws: starting for ${from}..${to}`);
  try {
    return await _fetchOwnerDrawsNetInner(from, to);
  } catch (e) {
    console.error(`[quickbooks] owner draws: aborted with ${e.message}`);
    return { net: 0, currency: 'USD', accounts: [], error: e.message };
  }
}

async function _fetchOwnerDrawsNetInner(from, to) {
  // Pull every active equity / liability account; users put owner draws under
  // 'Equity' most of the time but sometimes under 'Other Current Liability'
  // (e.g. "Loan to Owner") or 'Long Term Liability', so we don't pre-filter
  // tightly here — name pattern match below decides what counts.
  const accountData = await runQuery(
    "SELECT Id, Name, AccountType, AccountSubType FROM Account "
    + "WHERE Active = true "
    + "AND AccountType IN ('Equity', 'Other Current Liability', 'Long Term Liability') "
    + "MAXRESULTS 500"
  );
  const candidates = (accountData.QueryResponse?.Account || []).filter(a => {
    const name = (a.Name || '').toLowerCase();
    const sub = a.AccountSubType || '';
    // Skip bookkeeping-only equity that doesn't represent real owner cashflow.
    if (/retained earnings|opening balance|treasury|preferred stock/.test(name)) return false;
    if (sub === 'RetainedEarnings' || sub === 'OpeningBalanceEquity'
        || sub === 'TreasuryStock' || sub === 'PreferredStock') return false;
    // Match common owner-draw / contribution / member-equity name patterns.
    // Case-insensitive, no word-boundary so "Draws"/"Drawings" all match.
    return /owner|draw|withdraw|distribut|contribut|invest|member.?equity|partner.?(equity|capital)/i.test(name)
      || sub === 'OwnersEquity'
      || sub === 'PartnerDistributions'
      || sub === 'PartnerContributions';
  });

  console.log(
    `[quickbooks] owner draws: ${candidates.length} candidate account(s) — `
    + (candidates.map(a => `"${a.Name}" (${a.AccountType}/${a.AccountSubType || '-'})`).join(', ') || 'none matched')
  );

  if (candidates.length === 0) {
    return { net: 0, currency: 'USD', accounts: [] };
  }

  const ownerDrawIds = new Set(candidates.map(a => String(a.Id)));
  const ownerDrawNames = new Set(candidates.map(a => a.Name));
  const idToName = new Map(candidates.map(a => [String(a.Id), a.Name]));
  const totalsByName = new Map(candidates.map(a => [a.Name, 0]));

  // QB's TransactionList report doesn't actually return the `split_acc`
  // column (idxSplit comes back -1 regardless of what we request), so we
  // can't match owner-draw transactions on the report itself. Instead, run
  // the same fetchTransactionList that powers the Transactions panel — it
  // enriches each row with category account ids via per-entity Line lookups.
  // We then match those line-level ids against the owner-draw equity ids.
  const bankAccounts = await listAccounts();
  if (bankAccounts.length === 0) {
    return { net: 0, currency: 'USD', accounts: [...totalsByName.entries()].map(([name, amount]) => ({ name, amount })) };
  }

  const txData = await fetchTransactionList({ accounts: bankAccounts, from, to });
  const currency = txData.currency || 'USD';
  let totalMatched = 0;

  for (const t of txData.transactions || []) {
    const ids = Array.isArray(t.categoryAccountIds) ? t.categoryAccountIds : [];
    const names = Array.isArray(t.categories) ? t.categories : [];
    let hitName = null;
    // Prefer id match — robust against name-format differences.
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] && ownerDrawIds.has(String(ids[i]))) {
        hitName = idToName.get(String(ids[i])) || names[i] || '';
        break;
      }
    }
    // Fall back to category-name match (covers item-based lines whose
    // categoryAccountIds entry is null).
    if (!hitName) {
      for (const n of names) {
        if (ownerDrawNames.has(n)) { hitName = n; break; }
      }
    }
    if (!hitName) continue;
    totalsByName.set(hitName, (totalsByName.get(hitName) || 0) + t.amount);
    totalMatched++;
  }

  const accounts = [...totalsByName.entries()].map(([name, amount]) => ({ name, amount }));
  const net = accounts.reduce((s, r) => s + (r.amount || 0), 0);
  console.log(
    `[quickbooks] owner draws: net ${net.toFixed(2)} from ${totalMatched} txn(s) — `
    + accounts.map(a => `${a.name}=${a.amount.toFixed(2)}`).join(', ')
  );
  return { net, currency, accounts };
}

module.exports = {
  fetchProfitAndLoss,
  listAccounts,
  fetchTransactionList,
  fetchOwnerDrawsNet,
};
