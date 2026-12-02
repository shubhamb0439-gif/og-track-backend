/* =============================================================================
   PATCH: add payment method + international-card flag to Razorpay payments
   =============================================================================
   Run against sitara_drapes. Idempotent — safe to re-run. Does not touch
   existing data (both columns default NULL, backfilled by a one-time sync
   script, not retroactively guessed here).
   ========================================================================== */

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.sitara_razorpay_payments') AND name = 'method'
)
    ALTER TABLE dbo.sitara_razorpay_payments ADD method NVARCHAR(32) NULL;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.sitara_razorpay_payments') AND name = 'is_international'
)
    ALTER TABLE dbo.sitara_razorpay_payments ADD is_international BIT NULL;
GO
