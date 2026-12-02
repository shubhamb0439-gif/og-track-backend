/* =============================================================================
   DATA REPAIR: unlink every FAILED Razorpay payment that's currently matched
   to a real Sitara order.
   =============================================================================
   Run against sitara_drapes. Safe to re-run — only touches rows that are
   still status='failed' AND order_id IS NOT NULL, so running it twice is a
   no-op the second time.

   Why: matchRazorpayPaymentToOrder (src/routes/sitara.js) never excluded
   failed payments from being matched — confirmed live 2026-12-02 that 45
   real failed payments were linked to real orders, purely because the
   customer+amount fallback has no time constraint (a failed attempt from
   weeks earlier can share the same customer+amount as a later real order).
   Worse, once a failed payment claimed an order, it blocked that order's
   REAL captured payment from ever matching (the "already linked" check
   doesn't care which payment got there first). Now fixed in code (a failed
   payment is never matched going forward) — this clears out the 45 already-
   wrong links so the scheduler can correctly re-match each affected order to
   its real captured payment (if one exists) on its next run.

   This ONLY clears the link — it does not touch the order itself, the
   payment's own amount/status, or any other data.
   ========================================================================== */

UPDATE dbo.sitara_razorpay_payments
SET order_id = NULL
WHERE status = 'failed' AND order_id IS NOT NULL;

-- Verify afterward (should return 0 rows):
-- SELECT * FROM dbo.sitara_razorpay_payments WHERE status = 'failed' AND order_id IS NOT NULL;
