/* ============================================================================
   PATCH: group assemblies into batches (dbo.mfg_assemblies.batch_id / batch_name)

   "Create assemblies for several BOMs at once" makes one normal assembly per
   BOM and ties them together with a shared batch_id, so every existing
   per-assembly feature (stock, units, serials, sales, traceability, customer
   PO fulfilment, on hold, edit, reverse) keeps working unchanged.

   - batch_id   NVARCHAR(64)  NULL — same value on every assembly of one batch
   - batch_name NVARCHAR(200) NULL — the name typed for the batch
   - IX_mfg_assemblies_batch on batch_id — fast "all assemblies in this batch"

   Both columns are NULL-able: existing assemblies simply have no batch, and
   no existing data is changed. Same pattern as patch_26 (batch_id on
   inv_stock_issues / inv_stock_returns).

   Safe to re-run: each step checks first. Run on each tenant database that
   has the manufacturing module.
   ============================================================================ */

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'batch_id')
    ALTER TABLE dbo.mfg_assemblies ADD batch_id NVARCHAR(64) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'batch_name')
    ALTER TABLE dbo.mfg_assemblies ADD batch_name NVARCHAR(200) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'IX_mfg_assemblies_batch')
    CREATE INDEX IX_mfg_assemblies_batch ON dbo.mfg_assemblies(batch_id);
GO
