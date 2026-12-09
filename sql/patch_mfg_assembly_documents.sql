/* =============================================================================
   PATCH: documents attached to a Manufacturing assembly (e.g. test reports,
   QC certs, delivery challans, PDFs/photos)
   =============================================================================
   Run against a tenant that already has 10_module_manufacturing.sql applied.
   Idempotent — safe to re-run. Purely additive: a new child table, same
   pattern as mfg_assembly_purchase_links. No existing table/column changes.
   ========================================================================== */

IF OBJECT_ID('dbo.mfg_assembly_documents', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.mfg_assembly_documents (
        id              NVARCHAR(64)   NOT NULL PRIMARY KEY,
        assembly_id     NVARCHAR(64)   NOT NULL,
        -- Already-uploaded file's Azure Blob URL + original name/mimetype/size,
        -- exactly what POST /api/:slug/upload already returns — this table
        -- just records that it belongs to this assembly.
        file_url        NVARCHAR(1024) NOT NULL,
        file_name       NVARCHAR(255)  NOT NULL,
        file_type       NVARCHAR(100)  NULL,
        file_size       INT            NULL,
        created_by      NVARCHAR(64)   NULL,
        created_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_mfg_assembly_documents_assembly' AND object_id = OBJECT_ID('dbo.mfg_assembly_documents')
)
    CREATE INDEX IX_mfg_assembly_documents_assembly ON dbo.mfg_assembly_documents(assembly_id);
GO
