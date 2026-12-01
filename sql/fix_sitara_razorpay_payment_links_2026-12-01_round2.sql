/* =============================================================================
   ROUND 2 data repair: re-link 3 payments whose match was SILENTLY WIPED by a
   real bug in matchRazorpayPaymentToOrder (now fixed in src/routes/sitara.js
   — every "is this order already linked?" check was including the payment's
   OWN prior link as "taken by someone else", so a correctly-matched payment
   lost its link again the very next time it got re-synced). SH-1057 and
   SH-1058 are exactly this: they showed the correct Razorpay ID in an
   earlier export, then went blank again on a later one, with no human action
   in between. SH-1063 is a brand-new, never-yet-linked case found the same
   way as the first round (exact amount, captured seconds before the order
   was created, not linked to anything else).

   Run against sitara_drapes. Safe to re-run — each UPDATE only touches a row
   that is still unlinked (order_id IS NULL).
   ========================================================================== */

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1057'
WHERE p.razorpay_payment_id = 'pay_U63mONk0EAd2jq' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1058'
WHERE p.razorpay_payment_id = 'pay_U65KXvx1qEu4mx' AND p.order_id IS NULL;

UPDATE p SET p.order_id = o.id
FROM dbo.sitara_razorpay_payments p
JOIN dbo.sitara_orders o ON o.order_number = 'SH-1063'
WHERE p.razorpay_payment_id = 'pay_U6O9qOflfcR1RR' AND p.order_id IS NULL;

-- Verify afterward:
-- SELECT razorpay_payment_id, order_id FROM dbo.sitara_razorpay_payments
-- WHERE razorpay_payment_id IN ('pay_U63mONk0EAd2jq','pay_U65KXvx1qEu4mx','pay_U6O9qOflfcR1RR');
