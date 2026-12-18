/* =============================================================================
   PATCH: OG Plus Drug Assist — partner ref slugs + ad campaigns
   =============================================================================
   Run against the 'ogplus' tenant DB only (the drugs / drugs_api_keys tables
   only exist there — src/routes/drugs.js hard-guards the whole router to that
   one slug). Idempotent — safe to re-run.

   Context: two new admin modules behind src/routes/drugs.js —
   1. Per-partner widget API keys can now carry an optional ref_slug (e.g.
      'goodrx'), distinct from the key itself, used to tag a partner's
      outbound "Open medication plan" links so the Drug Assist site knows
      which partner referred the click.
   2. A new drugs_ad_campaigns table drives the cobrand banner slots on
      superapp-backend's drug/diagnosis pages: a campaign with ref_slug = NULL
      is a house/default ad (cycled when no partner match); a campaign with a
      ref_slug set is shown only to visitors referred by that exact partner.
      Deliberately NOT foreign-keyed to drugs_api_keys — the two are managed
      as independent lists, joined only by matching this free-text slug.
   ========================================================================== */

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.drugs_api_keys')
      AND name = 'ref_slug'
)
    ALTER TABLE dbo.drugs_api_keys ADD ref_slug NVARCHAR(60) NULL;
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
