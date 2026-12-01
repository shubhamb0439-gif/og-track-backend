/* =============================================================================
   PATCH: Inward Outward — add Invoice Number to inv_stock_returns (Inward) and
   inv_stock_issues (Outward)
   =============================================================================
   Run against a tenant that already has patch_24_inv_stock_issues_customer.sql
   and patch_25_inv_stock_returns.sql applied. Idempotent — safe to re-run.
   Does not change or delete any existing data. No foreign keys, per request.

   Context: inv_stock_lots already has its own invoice_number column
   (09_module_inventory.sql / patch_16) for a vendor's PO-receipt invoice.
   This is a SEPARATE, independent invoice_number on the Inward/Outward
   transaction rows themselves — the invoice tied to a customer return or a
   manual customer issue, not a vendor purchase — so a stock lot created from
   an Inward return can carry its own invoice_number value distinct from
   whatever invoice (if any) originally brought that item into stock.
   ========================================================================== */

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.inv_stock_returns') AND name = 'invoice_number'
)
    ALTER TABLE dbo.inv_stock_returns ADD invoice_number NVARCHAR(100) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_inv_stock_returns_invoice_number')
    CREATE INDEX IX_inv_stock_returns_invoice_number ON dbo.inv_stock_returns(invoice_number);
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.inv_stock_issues') AND name = 'invoice_number'
)
    ALTER TABLE dbo.inv_stock_issues ADD invoice_number NVARCHAR(100) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_inv_stock_issues_invoice_number')
    CREATE INDEX IX_inv_stock_issues_invoice_number ON dbo.inv_stock_issues(invoice_number);
GO
