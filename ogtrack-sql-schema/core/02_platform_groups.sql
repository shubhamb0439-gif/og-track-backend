/* =============================================================================
   OGCORE DATABASE — Groups: a tier between the platform (AIDA / super admin,
   sees every company) and individual companies (tenants).

   A group is a reseller/parent-org (e.g. "OGP", "10Q" in the architecture
   diagram) that owns a set of companies and has its own scoped admin(s), who
   can create and manage only their own group's companies — mirroring what a
   super admin can already do for every company, just narrowed to one group.

   - dbo.groups              — one row per group (branding mirrors companies').
   - dbo.companies.group_id  — which group a company belongs to. NULL = not
                               yet assigned to a group (every company today,
                               until the backfill script runs) — a company
                               with no group is only visible/manageable by a
                               super admin, same as before this patch existed.
   - dbo.platform_admins.role / group_id — role is 'super_admin' (today's
     behavior: full cross-group access, unchanged) or 'group_admin' (scoped
     to exactly one group via group_id). Existing rows default to
     'super_admin' so no current master admin loses any access.

   Safe to re-run: each step checks first. Run once against OGCore itself
   (NOT a tenant database).
   ============================================================================= */

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'groups' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.groups (
        id                  UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID() PRIMARY KEY,
        name                NVARCHAR(200)    NOT NULL,
        slug                NVARCHAR(100)    NOT NULL,
        logo_url            NVARCHAR(500)    NULL,
        primary_color       NVARCHAR(20)     NULL DEFAULT '#C0392B',
        secondary_color     NVARCHAR(20)     NULL,
        accent_color        NVARCHAR(20)     NULL,
        status              NVARCHAR(20)     NOT NULL DEFAULT 'active',
        created_at          DATETIME2        NOT NULL DEFAULT SYSUTCDATETIME(),
        updated_at          DATETIME2        NULL
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_groups_slug' AND object_id = OBJECT_ID('dbo.groups'))
    CREATE UNIQUE INDEX UX_groups_slug ON dbo.groups(slug);
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.companies') AND name = 'group_id')
    ALTER TABLE dbo.companies ADD group_id UNIQUEIDENTIFIER NULL REFERENCES dbo.groups(id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.platform_admins') AND name = 'role')
    ALTER TABLE dbo.platform_admins ADD role NVARCHAR(20) NOT NULL DEFAULT 'super_admin'
        CONSTRAINT CK_platform_admins_role CHECK (role IN ('super_admin', 'group_admin'));
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.platform_admins') AND name = 'group_id')
    ALTER TABLE dbo.platform_admins ADD group_id UNIQUEIDENTIFIER NULL REFERENCES dbo.groups(id);
GO
