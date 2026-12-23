/* =============================================================================
   PATCH: masteradmin_mcp_oauth_* — the MCP connector ("Bring-Your-Own-Claude"),
   master-admin/group-admin variant.

   Run against OGCore itself (NOT a tenant database) — same convention as
   patch_14_ai_oauth_connections.sql. Idempotent.

   Mirrors the tenant module's own tables (ogtrack-sql-schema/tenant/
   19_module_mcp_connector.sql) exactly, column for column — named distinctly
   (masteradmin_mcp_oauth_*) only to keep "which database is this in" obvious
   at a glance in code that touches both; there is no risk of a real
   collision since these live in a completely separate physical database
   from any tenant's own mcp_oauth_* tables.

   Backs src/routes/mcpMasterAdminOauth.js (/api/masteradmin/oauth) and
   src/routes/mcpMasterAdminServer.js (/api/masteradmin/mcp) — lets an OG
   Plus Group admin (or an unrestricted super admin) connect their own
   Claude authenticated as themselves via the existing master-admin login
   (password or Microsoft SSO), scoped to exactly the companies their own
   admin account already sees (src/aida/tools/masteradminCrossTenant.js),
   reusing src/aida/toolRegistry.js as-is rather than defining a second
   permission system.

   user_id here holds a platform_admins.id (a UNIQUEIDENTIFIER rendered as a
   36-char GUID string) — NVARCHAR(64) is sized the same as the tenant
   table's user_id for consistency, with headroom to spare.

   Tokens stored in PLAINTEXT, matching the existing ai_oauth_connections /
   tenant mcp_oauth_connections precedent — not inventing a new security
   posture for just this feature.
   ============================================================================= */

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'masteradmin_mcp_oauth_clients' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.masteradmin_mcp_oauth_clients (
        id              INT IDENTITY(1,1) PRIMARY KEY,
        client_id       NVARCHAR(100)  NOT NULL,
        client_name     NVARCHAR(200)  NULL,
        redirect_uris   NVARCHAR(MAX)  NOT NULL,  -- JSON array of strings
        created_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_masteradmin_mcp_oauth_clients_client_id' AND object_id = OBJECT_ID('dbo.masteradmin_mcp_oauth_clients'))
    CREATE UNIQUE INDEX IX_masteradmin_mcp_oauth_clients_client_id ON dbo.masteradmin_mcp_oauth_clients(client_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'masteradmin_mcp_oauth_authorization_codes' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.masteradmin_mcp_oauth_authorization_codes (
        id                      INT IDENTITY(1,1) PRIMARY KEY,
        code                    NVARCHAR(128)  NOT NULL,
        client_id               NVARCHAR(100)  NOT NULL,
        user_id                 NVARCHAR(64)   NOT NULL,  -- platform_admins.id
        role                    NVARCHAR(50)   NOT NULL,  -- always 'masteradmin' — kept for shape parity with the tenant table
        redirect_uri            NVARCHAR(1000) NOT NULL,
        code_challenge          NVARCHAR(200)  NOT NULL,
        code_challenge_method   NVARCHAR(20)   NOT NULL DEFAULT 'S256',
        scope                   NVARCHAR(200)  NULL,
        expires_at              DATETIME2      NOT NULL,
        consumed_at             DATETIME2      NULL,
        created_at              DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_masteradmin_mcp_oauth_codes_code' AND object_id = OBJECT_ID('dbo.masteradmin_mcp_oauth_authorization_codes'))
    CREATE UNIQUE INDEX IX_masteradmin_mcp_oauth_codes_code ON dbo.masteradmin_mcp_oauth_authorization_codes(code);
GO

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'masteradmin_mcp_oauth_connections' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.masteradmin_mcp_oauth_connections (
        id              INT IDENTITY(1,1) PRIMARY KEY,
        client_id       NVARCHAR(100)  NOT NULL,
        user_id         NVARCHAR(64)   NOT NULL,  -- platform_admins.id
        refresh_token   NVARCHAR(128)  NOT NULL,
        scope           NVARCHAR(200)  NULL,
        last_used_at    DATETIME2      NULL,
        revoked_at      DATETIME2      NULL,
        created_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME(),
        updated_at      DATETIME2      NULL
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_masteradmin_mcp_oauth_connections_refresh_token' AND object_id = OBJECT_ID('dbo.masteradmin_mcp_oauth_connections'))
    CREATE UNIQUE INDEX IX_masteradmin_mcp_oauth_connections_refresh_token ON dbo.masteradmin_mcp_oauth_connections(refresh_token);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_masteradmin_mcp_oauth_connections_client_user' AND object_id = OBJECT_ID('dbo.masteradmin_mcp_oauth_connections'))
    CREATE UNIQUE INDEX IX_masteradmin_mcp_oauth_connections_client_user ON dbo.masteradmin_mcp_oauth_connections(client_id, user_id);
GO
