/* ============================================================================
   PATCH: files attached to a bug (screenshots, PDFs, logs, ...)
          new table dbo.bug_attachments

   One row per uploaded file. The file itself lives in a PRIVATE Azure Blob
   container (no public link); blob_name is its path inside that container,
   e.g. "<company slug>/bugs/<bug id>/<random id>-screenshot.png". Files are
   only ever served through the authenticated
   GET /bugs/:id/attachments/:attId/download endpoint.

   Why not reuse dbo.mfg_assembly_documents: it is tied to assemblies
   (assembly_id), stores a PUBLIC file_url from the shared tenant-uploads
   container rather than a private blob name, and has no uploader name —
   reusing it would mean changing an existing table.

   - id            NVARCHAR(64)  — attachment id
   - bug_id        NVARCHAR(64)  — the bug (dbo.bugs.id)
   - file_name     NVARCHAR(300) — original file name, as uploaded
   - content_type  NVARCHAR(150) — e.g. image/png
   - size_bytes    BIGINT        — file size
   - blob_name     NVARCHAR(500) — path inside the private container
   - uploaded_by   NVARCHAR(200) — uploader's name (bugs store people by name)
   - created_at    DATETIME2     — when it was uploaded
   - IX_bug_attachments_bug on bug_id — fast "files for these bugs"

   New table only — no existing table or data is changed. Safe to re-run:
   each step checks first. Run on each tenant database that uses bugs.
   ============================================================================ */

IF OBJECT_ID('dbo.bug_attachments', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.bug_attachments (
        id            NVARCHAR(64)   NOT NULL PRIMARY KEY,
        bug_id        NVARCHAR(64)   NOT NULL,
        file_name     NVARCHAR(300)  NOT NULL,
        content_type  NVARCHAR(150)  NULL,
        size_bytes    BIGINT         NOT NULL,
        blob_name     NVARCHAR(500)  NOT NULL,
        uploaded_by   NVARCHAR(200)  NULL,
        created_at    DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = 'IX_bug_attachments_bug' AND object_id = OBJECT_ID('dbo.bug_attachments'))
    CREATE INDEX IX_bug_attachments_bug ON dbo.bug_attachments(bug_id);
GO
