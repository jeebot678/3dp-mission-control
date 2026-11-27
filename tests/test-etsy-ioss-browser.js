const assert = require('assert');
const scanner = require('../etsy-ioss-browser');

const ORDER_ID = '1234567890';
const VALID_IOSS = `IM${'1'.repeat(10)}`;
const VALID_NOTICE = `You must share Etsy’s IOSS number, ${VALID_IOSS}, with your courier for this order (use it only for this purpose).`;

assert.equal(scanner.normalizeOrderId(ORDER_ID), ORDER_ID);
assert.equal(scanner.normalizeOrderId(' 123 '), '123');
assert.equal(scanner.normalizeOrderId('etsy-123'), null);
assert.equal(
  scanner.buildEtsyOrderUrl(ORDER_ID),
  `https://www.etsy.com/your/orders/sold?order_id=${ORDER_ID}`,
);

assert.equal(scanner.normalizeIossNumber(VALID_IOSS.toLowerCase()), VALID_IOSS);
assert.equal(scanner.normalizeIossNumber('IM1 1 1 1 1 1 1 1 1 1'), VALID_IOSS);
assert.equal(scanner.normalizeIossNumber(`IM${'1'.repeat(9)}`), null);
assert.equal(scanner.normalizeIossNumber(`IM${'1'.repeat(11)}`), null);

assert.equal(scanner.parseEtsyIossNotice(VALID_NOTICE), VALID_IOSS);
assert.equal(
  scanner.parseEtsyIossNotice(`You must share Etsy's IOSS number, ${VALID_IOSS}, with your courier for this order.`),
  VALID_IOSS,
);
assert.equal(scanner.parseEtsyIossNotice(`IOSS number: ${VALID_IOSS}`), null);
assert.equal(scanner.parseEtsyIossNotice(`Please write Etsy's UK VAT number ${VALID_IOSS} on the package.`), null);
assert.equal(scanner.parseEtsyIossNotice(`You must share Etsy’s IOSS number with your courier for this order.`), null);
assert.equal(
  scanner.parseEtsyIossNotice(`You must share Etsy’s IOSS number, ${VALID_IOSS} and IM${'2'.repeat(10)}, with your courier for this order.`),
  null,
);

function validSnapshot(overrides = {}) {
  return {
    url: scanner.buildEtsyOrderUrl(ORDER_ID),
    signedIn: true,
    signInDetected: false,
    challengeDetected: false,
    embeddedOrders: [{
      orderId: ORDER_ID,
      euroVatSignalKnown: true,
      shouldShowEuroVatNotice: true,
    }],
    rows: [{ orderIds: [ORDER_ID], iossNoticeTexts: [VALID_NOTICE] }],
    ...overrides,
  };
}

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot(), ORDER_ID), {
  status: 'present',
  iossNumber: VALID_IOSS,
});

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  // Etsy may preload hidden account UI; the positive signed-in shell wins.
  signInDetected: true,
}), ORDER_ID), { status: 'present', iossNumber: VALID_IOSS });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  embeddedOrders: [{
    orderId: ORDER_ID,
    euroVatSignalKnown: true,
    shouldShowEuroVatNotice: false,
  }],
  rows: [{ orderIds: [ORDER_ID], iossNoticeTexts: [] }],
}), ORDER_ID), { status: 'not_present' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  signedIn: false,
  signInDetected: true,
}), ORDER_ID), { status: 'auth_required', reason: 'signed_out' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  challengeDetected: true,
}), ORDER_ID), { status: 'auth_required', reason: 'challenge' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  embeddedOrders: [{
    orderId: '999',
    euroVatSignalKnown: true,
    shouldShowEuroVatNotice: true,
  }],
}), ORDER_ID), { status: 'error', reason: 'embedded_order_mismatch' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  rows: [
    { orderIds: [ORDER_ID], iossNoticeTexts: [VALID_NOTICE] },
    { orderIds: [ORDER_ID], iossNoticeTexts: [VALID_NOTICE] },
  ],
}), ORDER_ID), { status: 'error', reason: 'order_row_mismatch' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  embeddedOrders: [{
    orderId: ORDER_ID,
    euroVatSignalKnown: true,
    shouldShowEuroVatNotice: true,
  }],
  rows: [{ orderIds: [ORDER_ID], iossNoticeTexts: [] }],
}), ORDER_ID), { status: 'error', reason: 'ioss_notice_missing_or_ambiguous' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  embeddedOrders: [{
    orderId: ORDER_ID,
    euroVatSignalKnown: false,
    shouldShowEuroVatNotice: false,
  }],
  rows: [{ orderIds: [ORDER_ID], iossNoticeTexts: [] }],
}), ORDER_ID), { status: 'error', reason: 'euro_vat_signal_missing' });

assert.deepEqual(scanner.interpretEtsyOrderSnapshot(validSnapshot({
  embeddedOrders: [{
    orderId: ORDER_ID,
    euroVatSignalKnown: true,
    shouldShowEuroVatNotice: false,
  }],
}), ORDER_ID), { status: 'error', reason: 'unexpected_ioss_notice' });

console.log('etsy-ioss-browser tests passed');
