/* =============================================================================
   PATCH: documents attached to a single Manufacturing assembly UNIT (e.g. one
   serialized device's own test report/QC cert), not just the whole batch.
   =============================================================================
   Run against a tenant that already has sql/patch_mfg_assembly_documents.sql
   applied. Idempotent — safe to re-run. Purely additive: one new nullable
   column + FK + index on the existing mfg_assembly_documents table. No
   existing row's meaning changes — a NULL assembly_unit_id is exactly
   today's batch-level document, unchanged.
   ========================================================================== */

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.mfg_assembly_documents') AND name = 'assembly_unit_id'
)
    ALTER TABLE dbo.mfg_assembly_documents ADD assembly_unit_id NVARCHAR(64) NULL;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_mfg_ad_unit'
)
    ALTER TABLE dbo.mfg_assembly_documents
        ADD CONSTRAINT FK_mfg_ad_unit FOREIGN KEY (assembly_unit_id) REFERENCES dbo.mfg_assembly_units(id);
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_mfg_assembly_documents_unit' AND object_id = OBJECT_ID('dbo.mfg_assembly_documents')
)
    CREATE INDEX IX_mfg_assembly_documents_unit ON dbo.mfg_assembly_documents(assembly_unit_id);
GO
