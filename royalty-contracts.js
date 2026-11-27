/**
 * Royalty contracts — signed designer agreements.
 *
 * The contract object is the immutable legal artifact created when a designer
 * claims a job: their typed name + the snapshot of the terms template at that
 * moment. Once signed, terms_json is never edited — changing contract-terms.js
 * later only affects new signings.
 *
 * Lifecycle:
 *   1. signAndClaim() — designer accepts terms on the jobs page; this both
 *      claims the job AND creates the contract atomically (one transaction).
 *   2. linkProduct() — when a product is later created from the job, the
 *      contract gets product_id filled in and term_start_at is stamped with
 *      the product's first-listed date. The royalty schedule clock starts
 *      ticking from that timestamp.
 *   3. royalties.js calls rateForContractAtTime() per shipped item to value
 *      the sale at the correct schedule tier.
 *   4. Termination / buyout — out of band for v1; admin updates `status`
 *      directly. Non-active contracts contribute 0 royalty.
 */

const db = require('./db');
const designJobs = require('./design-jobs');
const contractTerms = require('./contract-terms');

// Walk a schedule (array of { rate_pct, duration_months }) given how many
// months have elapsed since term_start_at. Returns the matching tier object.
// duration_months = null marks a perpetual tier that catches anything past the
// last bounded tier; if no perpetual tier exists, callers get 0% after the
// final bounded tier expires.
function tierForElapsedMonths(schedule, elapsedMonths) {
  if (!Array.isArray(schedule) || !schedule.length) {
    return { rate_pct: 0, duration_months: null };
  }
  let cumulative = 0;
  for (const tier of schedule) {
    if (tier.duration_months == null) return tier;
    cumulative += Number(tier.duration_months) || 0;
    if (elapsedMonths < cumulative) return tier;
  }
  return { rate_pct: 0, duration_months: null };
}

// Calendar-month difference between two epoch-ms timestamps. Matches how a
// person reads "18 months from the listing date": Jan 15 → Jul 15 next year
// is 18 months; Jul 14 is 17. Computed in UTC so DST doesn't shift the day.
function monthsBetween(startMs, endMs) {
  if (!startMs || !endMs || endMs < startMs) return 0;
  const s = new Date(startMs);
  const e = new Date(endMs);
  let months = (e.getUTCFullYear() - s.getUTCFullYear()) * 12 +
               (e.getUTCMonth() - s.getUTCMonth());
  if (e.getUTCDate() < s.getUTCDate()) months -= 1;
  return Math.max(0, months);
}

// Resolve the royalty rate (as a percentage) that applies to a given contract
// at a given timestamp. Returns 0 when:
//   - the contract is not active (terminated / bought out)
//   - the term hasn't started yet (product not listed)
//   - the timestamp is before the term start (sales pre-listing don't count)
function rateForContractAtTime(contract, atMs) {
  if (!contract) return 0;
  if (contract.status !== 'active') return 0;
  if (!contract.term_start_at) return 0;
  if (atMs < contract.term_start_at) return 0;
  let terms;
  try { terms = JSON.parse(contract.terms_json); } catch { return 0; }
  const months = monthsBetween(contract.term_start_at, atMs);
  const tier = tierForElapsedMonths(terms.schedule || [], months);
  return Number(tier.rate_pct) || 0;
}

function getById(id) {
  return db.getDb().prepare('SELECT * FROM royalty_contracts WHERE id = ?').get(id);
}

function getActiveByProductId(productId) {
  if (!productId) return null;
  return db.getDb().prepare(`
    SELECT * FROM royalty_contracts
    WHERE product_id = ? AND status = 'active'
    ORDER BY signed_at DESC LIMIT 1
  `).get(productId);
}

// Bulk lookup for the royalties calculator — avoids N+1 queries when valuing
// a long list of order items. Returns Map<product_id, contract>.
function getActiveContractsForProducts(productIds) {
  const map = new Map();
  if (!Array.isArray(productIds) || !productIds.length) return map;
  const conn = db.getDb();
  const placeholders = productIds.map(() => '?').join(',');
  const rows = conn.prepare(`
    SELECT * FROM royalty_contracts
    WHERE status = 'active' AND product_id IN (${placeholders})
  `).all(...productIds);
  for (const r of rows) {
    if (!map.has(r.product_id)) map.set(r.product_id, r);
  }
  return map;
}

function listForDesigner(designerUserId) {
  return db.getDb().prepare(`
    SELECT * FROM royalty_contracts
    WHERE designer_user_id = ?
    ORDER BY signed_at DESC
  `).all(designerUserId);
}

function getByJobId(jobId) {
  return db.getDb().prepare(`
    SELECT * FROM royalty_contracts WHERE job_id = ?
    ORDER BY signed_at DESC LIMIT 1
  `).get(jobId);
}

/**
 * Atomically: claim the job for the designer AND create a signed contract row
 * with a snapshot of the current template. If the claim fails (job already
 * taken, designer already holds another claim), the contract is not created.
 *
 * Throws Error with .code:
 *   - 'invalid_signature'   — signed_name is empty or too short
 *   - 'already_signed'      — a contract already exists for (designer, job)
 *   - 'already_claimed_by_user' / 'not_open' — bubbled up from design-jobs.claim
 */
function signAndClaim({ jobId, designerUserId, signedName }) {
  if (!jobId) throw new Error('jobId is required');
  if (!designerUserId) throw new Error('designerUserId is required');

  const trimmedName = String(signedName || '').trim();
  // Lower bound is intentionally loose — we don't validate first/last format,
  // just that the user typed something resembling a name. The legal weight is
  // on the checkbox + acknowledgment, not on regex parsing.
  if (trimmedName.length < 2) {
    const e = new Error('Type your full legal name to sign.');
    e.code = 'invalid_signature';
    throw e;
  }

  // Guard against duplicate contracts for the same (designer, job) pair —
  // the job-claim atomic guard normally prevents this, but if a contract row
  // ever lands without the matching claim (or vice versa via admin tooling)
  // we still don't want to stack signed contracts.
  const conn = db.getDb();
  const existing = conn.prepare(`
    SELECT id FROM royalty_contracts
    WHERE designer_user_id = ? AND job_id = ?
  `).get(designerUserId, jobId);
  if (existing) {
    const e = new Error('A contract for this job has already been signed.');
    e.code = 'already_signed';
    throw e;
  }

  const template = contractTerms.getCurrentTemplate();
  const termsJson = JSON.stringify(template);
  const now = Date.now();

  const tx = conn.transaction(() => {
    // designJobs.claim throws on conflict — the throw rolls back the whole tx
    // so a failed claim leaves no contract row.
    const claimedJob = designJobs.claim(jobId, designerUserId);

    const info = conn.prepare(`
      INSERT INTO royalty_contracts (
        designer_user_id, job_id, product_id,
        template_version, terms_json,
        signed_name, signed_at, term_start_at, status,
        created_at, updated_at
      ) VALUES (
        @designer_user_id, @job_id, NULL,
        @template_version, @terms_json,
        @signed_name, @signed_at, NULL, 'active',
        @now, @now
      )
    `).run({
      designer_user_id: designerUserId,
      job_id: jobId,
      template_version: template.version,
      terms_json: termsJson,
      signed_name: trimmedName,
      signed_at: now,
      now,
    });

    return { contractId: info.lastInsertRowid, job: claimedJob };
  });

  const { contractId, job } = tx();
  return { contract: getById(contractId), job };
}

/**
 * Link a product to a contract and stamp the term-start timestamp. Called when
 * the listing flow creates a product from a previously-claimed job: the
 * royalty schedule clock starts ticking from listedAt (the moment the product
 * goes live for sale).
 *
 * Idempotent on product_id — calling it again with the same product_id is a
 * no-op apart from refreshing updated_at. Changing product_id mid-stream is
 * not supported (the function rejects).
 */
function linkProduct(contractId, productId, listedAtMs) {
  const conn = db.getDb();
  const row = getById(contractId);
  if (!row) throw new Error('contract not found');
  if (row.product_id && row.product_id !== productId) {
    throw new Error('contract is already linked to a different product');
  }
  const now = Date.now();
  conn.prepare(`
    UPDATE royalty_contracts
    SET product_id = ?, term_start_at = COALESCE(term_start_at, ?), updated_at = ?
    WHERE id = ?
  `).run(productId, listedAtMs || now, now, contractId);
  return getById(contractId);
}

function setStatus(contractId, status, reason) {
  if (!['active', 'terminated', 'bought_out'].includes(status)) {
    throw new Error(`invalid status: ${status}`);
  }
  const conn = db.getDb();
  const now = Date.now();
  const isClosing = status !== 'active';
  conn.prepare(`
    UPDATE royalty_contracts
    SET status = ?,
        terminated_at = CASE WHEN ? THEN ? ELSE NULL END,
        termination_reason = CASE WHEN ? THEN ? ELSE NULL END,
        updated_at = ?
    WHERE id = ?
  `).run(status, isClosing ? 1 : 0, now, isClosing ? 1 : 0, reason || null, now, contractId);
  return getById(contractId);
}

module.exports = {
  signAndClaim,
  linkProduct,
  setStatus,
  getById,
  getByJobId,
  getActiveByProductId,
  getActiveContractsForProducts,
  listForDesigner,
  rateForContractAtTime,
  monthsBetween,
  tierForElapsedMonths,
};
