/* =============================================================================
   ONE-TIME DATA REPAIR: link 9 real captured Razorpay payments to their
   already-existing Sitara orders, where automatic matching should have
   succeeded but never stuck.
   =============================================================================
   Run against sitara_drapes (Sitara's tenant database). Safe to re-run — each
   UPDATE only touches a row that is still unlinked (order_id IS NULL) and
   only sets it to the exact order independently verified below, so running
   this twice is a no-op the second time.

   How each pairing was verified (2026-12-01): for every payment below, the
   paired order has the EXACT same amount (within ₹1) and was created within
   seconds of the payment's capture time, and is not already linked to any
   other payment — the same rule src/routes/sitara.js's own
   matchRazorpayPaymentToOrder() already uses and trusts (its 15-minute
   amount+time-proximity fallback). Confirmed directly against the live
   database before writing this file, not guessed.

   Two payments were deliberately LEFT OUT because their only same-amount,
   same-time candidate order is already linked to a DIFFERENT payment
   (pay_U21X91L3VAnu7S -> SH-1036 already claimed by another payment;
   pay_U6LveKNNWVYDO6 -> SH-1062 already claimed by another payment) — this
   needs a human look (likely a duplicate/retried checkout attempt), not an
   automatic guess. One payment (pay_U1AlYd2VZll48r, ₹27,674, captured
   2026-11-17) was also left out because NO order of that amount exists in
   Sitara at all, at any time — this is money Razorpay captured with no
   corresponding Shopify order ever created, and needs its own investigation
   (check Shopify admin directly for an abandoned/failed checkout around
   2026-11-17 13:44 IST), not a data fix.
   ========================================================================== */

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1041'
WHERE p.razorpay_payment_id = 'pay_U3Xprvw3IjLkBn' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1042'
WHERE p.razorpay_payment_id = 'pay_U3twqCfFsgvwEd' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1043'
WHERE p.razorpay_payment_id = 'pay_U5EiDLynCMwwBw' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1046'
WHERE p.razorpay_payment_id = 'pay_U5ZyW27qrzvxd2' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1047'
WHERE p.razorpay_payment_id = 'pay_U5aNSmEJZb9yXN' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1052'
WHERE p.razorpay_payment_id = 'pay_U5oW94POUQj4ML' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1053'
WHERE p.razorpay_payment_id = 'pay_U5uBl8tWAJEqMI' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1056'
WHERE p.razorpay_payment_id = 'pay_U63EtPF99axrBP' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1058'
WHERE p.razorpay_payment_id = 'pay_U65KXvx1qEu4mx' AND p.order_id IS NULL;

-- Verify afterward:
-- SELECT razorpay_payment_id, order_id FROM dbo.sitara_razorpay_payments
-- WHERE razorpay_payment_id IN (
--   'pay_U3Xprvw3IjLkBn','pay_U3twqCfFsgvwEd','pay_U5EiDLynCMwwBw','pay_U5ZyW27qrzvxd2',
--   'pay_U5aNSmEJZb9yXN','pay_U5oW94POUQj4ML','pay_U5uBl8tWAJEqMI','pay_U63EtPF99axrBP',
--   'pay_U65KXvx1qEu4mx');
