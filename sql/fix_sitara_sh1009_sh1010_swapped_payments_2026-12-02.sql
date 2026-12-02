/* =============================================================================
   DATA REPAIR: un-swap two cross-linked Razorpay payments (SH-1009 / SH-1010)
   =============================================================================
   Run against sitara_drapes. Confirmed directly against Razorpay's own
   dashboard (payment detail pages, not guessed): pay_Tw1BD7cbyoeSNA is really
   Arpita Gavshinde's payment (her email/phone are on the payment itself),
   and pay_Tw1Fzp9fFWxxCh is really Sharmila Sinha's — but the database had
   them linked to each other's orders instead, due to an unreliable exact
   phone-string match (now fixed in code — src/routes/sitara.js's
   matchRazorpayPaymentToOrder now compares normalized last-10-digit phone
   numbers instead of an exact string match).

   Safe to re-run — each UPDATE is scoped to the exact current (wrong) value,
   so a second run finds nothing left to change.
   ========================================================================== */

-- pay_Tw1BD7cbyoeSNA: really Arpita's (SH-1009), currently wrongly on SH-1010
UPDATE dbo.sitara_razorpay_payments
SET order_id = (SELECT id FROM dbo.sitara_orders WHERE order_number = 'SH-1009')
WHERE razorpay_payment_id = 'pay_Tw1BD7cbyoeSNA'
  AND order_id = (SELECT id FROM dbo.sitara_orders WHERE order_number = 'SH-1010');

-- pay_Tw1Fzp9fFWxxCh: really Sharmila's (SH-1010), currently wrongly on SH-1009
UPDATE dbo.sitara_razorpay_payments
SET order_id = (SELECT id FROM dbo.sitara_orders WHERE order_number = 'SH-1010')
WHERE razorpay_payment_id = 'pay_Tw1Fzp9fFWxxCh'
  AND order_id = (SELECT id FROM dbo.sitara_orders WHERE order_number = 'SH-1009');

-- Verify afterward:
-- SELECT razorpay_payment_id, order_id FROM dbo.sitara_razorpay_payments
-- WHERE razorpay_payment_id IN ('pay_Tw1BD7cbyoeSNA', 'pay_Tw1Fzp9fFWxxCh');
