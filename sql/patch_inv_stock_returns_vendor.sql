/* =============================================================================
   PATCH: Inward (inv_stock_returns) — add Vendor support alongside Customer
   =============================================================================
   Run against a tenant that already has patch_25_inv_stock_returns.sql applied.
   Idempotent — safe to re-run. Does not change or delete any existing data.

   Context: today inv_stock_returns only tracks WHO sent stock back via
   customer_id/customer_name. Stock can also come back from a VENDOR (e.g. a
   defective unit sent back for replacement), which this table has no column
   for. Adding vendor_id/vendor_name as a second, independent pair — NOT a
   replacement for the customer columns — so a single Inward row can name
   either a customer, a vendor, or both.

   vendor_name is a snapshot (not just a join), same reasoning as the existing
   customer_name column: history stays readable even if the vendor is later
   renamed/deleted.
   ========================================================================== */

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.inv_stock_returns') AND name = 'vendor_id'
)
    ALTER TABLE dbo.inv_stock_returns ADD vendor_id NVARCHAR(64) NULL;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.inv_stock_returns') AND name = 'vendor_name'
)
    ALTER TABLE dbo.inv_stock_returns ADD vendor_name NVARCHAR(200) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_inv_stock_returns_vendor')
    CREATE INDEX IX_inv_stock_returns_vendor ON dbo.inv_stock_returns(vendor_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_inv_stock_returns_vendor')
    ALTER TABLE dbo.inv_stock_returns ADD CONSTRAINT FK_inv_stock_returns_vendor
        FOREIGN KEY (vendor_id) REFERENCES dbo.inv_vendors(id);
GO
