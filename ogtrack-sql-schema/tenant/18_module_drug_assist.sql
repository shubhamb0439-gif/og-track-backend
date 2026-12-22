/* =============================================================================
   TENANT DATABASE — Part 18: DRUG ASSIST
   Provisioned when a company has the 'drug_assist' module enabled.

   Backs the public drug-lookup API (src/routes/drugs.js, mounted at
   /api/:slug/drugs) used by the Drug Assist Chrome/Edge extension and the
   one-line widget script embedded on partner sites — plus this module's own
   admin screens for managing partner API keys and ad campaigns.

   `drugs` is a read-mostly replica of drug data imported from elsewhere (a
   separate product's own database) — nothing in this app writes to it;
   `drugs_api_keys` and `drugs_ad_campaigns` are fully managed through this
   app's own admin endpoints.

   Idempotent — safe to re-run against a company that already has some or all
   of this (e.g. OG Plus Services, whose `drugs`/`drugs_api_keys` tables
   predate this module file and already have live data in them).
   ========================================================================== */

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'drugs' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.drugs (
        id                     INT IDENTITY(1,1) PRIMARY KEY,
        drug                   NVARCHAR(500)  NOT NULL,
        description            NVARCHAR(MAX)  NULL,
        created_date           DATETIME2      NULL DEFAULT SYSUTCDATETIME(),
        modified_date          DATETIME2      NULL,
        status                 BIT            NULL DEFAULT 1,
        created_by             INT            NULL,
        modified_by            INT            NULL,
        discount_percent       DECIMAL(5,2)   NULL,
        slug                   NVARCHAR(200)  NULL,
        direct_answer          NVARCHAR(MAX)  NULL,
        published_date         DATETIME2      NULL,
        verified_on            DATETIME2      NULL,
        verified_by            INT            NULL,
        next_verification_due  DATETIME2      NULL,
        verification_status    INT            NULL
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'drugs_api_keys' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.drugs_api_keys (
        id          INT IDENTITY(1,1) PRIMARY KEY,
        label       NVARCHAR(200)  NOT NULL,
        api_key     NVARCHAR(100)  NOT NULL,
        ref_slug    NVARCHAR(60)   NULL,   -- tags this key's outbound links for the ad module below
        enabled     BIT            NOT NULL DEFAULT 1,
        created_at  DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

-- Added after drugs_api_keys first shipped without it (OG Plus's existing
-- table predates ref_slug) — safe no-op when the column already exists.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.drugs_api_keys')
      AND name = 'ref_slug'
)
    ALTER TABLE dbo.drugs_api_keys ADD ref_slug NVARCHAR(60) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'drugs_api_keys_api_key_unique' AND object_id = OBJECT_ID('dbo.drugs_api_keys'))
    CREATE UNIQUE INDEX drugs_api_keys_api_key_unique ON dbo.drugs_api_keys(api_key);
GO

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'drugs_ad_campaigns' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.drugs_ad_campaigns (
        id              INT IDENTITY(1,1) PRIMARY KEY,
        ref_slug        NVARCHAR(60)   NULL,   -- NULL = house/default ad
        company_name    NVARCHAR(200)  NOT NULL,
        image_url       NVARCHAR(1000) NOT NULL,
        link_url        NVARCHAR(1000) NOT NULL,
        kicker_text     NVARCHAR(200)  NULL,
        title_text      NVARCHAR(300)  NULL,
        page_scope      NVARCHAR(20)   NOT NULL DEFAULT 'both',  -- 'drug' | 'diagnosis' | 'both'
        weight          INT            NOT NULL DEFAULT 1,
        enabled         BIT            NOT NULL DEFAULT 1,
        created_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME(),
        updated_at      DATETIME2      NULL,
        CONSTRAINT CK_drugs_ad_campaigns_page_scope CHECK (page_scope IN ('drug', 'diagnosis', 'both'))
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_drugs_ad_campaigns_ref_slug' AND object_id = OBJECT_ID('dbo.drugs_ad_campaigns'))
    CREATE INDEX IX_drugs_ad_campaigns_ref_slug ON dbo.drugs_ad_campaigns(ref_slug);
GO
