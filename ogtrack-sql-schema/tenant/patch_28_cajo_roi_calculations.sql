/* =============================================================================
   PATCH: Cajo ROI calculator — one row per save / print / email
   =============================================================================
   Idempotent — safe to re-run. Run on the CAJO tenant database only (the
   calculator's routes, src/routes/roi.js, are limited to ROI_TENANT_SLUG).

   Same columns as the old standalone app's create-table.sql so its data
   could be copied straight across. Settings / inputs / results are kept as
   JSON text: the page restores them as a whole and nothing queries inside.
   ========================================================================== */

IF OBJECT_ID('dbo.CajoRoiCalculations', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.CajoRoiCalculations (
    Id                INT IDENTITY(1,1) PRIMARY KEY,
    RecordRef         NVARCHAR(60)  NOT NULL,          -- e.g. CAJO-ROI-20261209-162658-2166
    Action            NVARCHAR(10)  NOT NULL,          -- save | email | print
    ServerTimeUtc     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
    ClientTimestamp   NVARCHAR(40)  NULL,              -- ISO from the laptop
    ClientTimeDisplay NVARCHAR(80)  NULL,              -- as printed on the PDF
    ClientTimeZone    NVARCHAR(60)  NULL,
    Lang              NVARCHAR(5)   NOT NULL,          -- en | fi | th
    PreparedBy        NVARCHAR(80)  NOT NULL,
    CustomerName      NVARCHAR(100) NOT NULL,
    Company           NVARCHAR(120) NOT NULL,
    Email             NVARCHAR(160) NOT NULL,
    Mobile            NVARCHAR(30)  NOT NULL,
    ProjectRef        NVARCHAR(120) NOT NULL,
    SettingsJson      NVARCHAR(MAX) NULL,
    InputsJson        NVARCHAR(MAX) NULL,
    ResultsJson       NVARCHAR(MAX) NULL,
    MailStatus        NVARCHAR(20)  NOT NULL,          -- saved | sent | failed
    MailError         NVARCHAR(400) NULL
  );
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_CajoRoi_RecordRef' AND object_id = OBJECT_ID('dbo.CajoRoiCalculations'))
  CREATE INDEX IX_CajoRoi_RecordRef ON dbo.CajoRoiCalculations(RecordRef);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_CajoRoi_Email' AND object_id = OBJECT_ID('dbo.CajoRoiCalculations'))
  CREATE INDEX IX_CajoRoi_Email ON dbo.CajoRoiCalculations(Email);
GO
