/* =============================================================================
   TENANT DATABASE — Part 19: MCP CONNECTOR ("Bring-Your-Own-Claude")
   Provisioned when a company has the 'mcp_connector' module enabled.

   Backs src/routes/mcpOauth.js (the OAuth 2.1 + PKCE authorization-server
   surface at /api/:slug/oauth) and src/routes/mcpServer.js (the MCP
   Streamable HTTP resource server at /api/:slug/mcp). Lets a user connect
   their own Claude to OG Track, authenticated as themselves via the
   company's existing login (password or Microsoft SSO), scoped to exactly
   what their existing role already allows — see src/aida/toolRegistry.js,
   which this module reuses as-is rather than defining a second permission
   system.

   Tokens stored in PLAINTEXT, matching the existing ai_oauth_connections /
   calendar-connector precedent elsewhere in this codebase — not inventing a
   new security posture for just this feature. Idempotent — safe to re-run.
   ========================================================================== */

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'mcp_oauth_clients' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.mcp_oauth_clients (
        id              INT IDENTITY(1,1) PRIMARY KEY,
        client_id       NVARCHAR(100)  NOT NULL,
        client_name     NVARCHAR(200)  NULL,
        redirect_uris   NVARCHAR(MAX)  NOT NULL,  -- JSON array of strings
        created_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mcp_oauth_clients_client_id' AND object_id = OBJECT_ID('dbo.mcp_oauth_clients'))
    CREATE UNIQUE INDEX IX_mcp_oauth_clients_client_id ON dbo.mcp_oauth_clients(client_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'mcp_oauth_authorization_codes' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.mcp_oauth_authorization_codes (
        id                      INT IDENTITY(1,1) PRIMARY KEY,
        code                    NVARCHAR(128)  NOT NULL,
        client_id               NVARCHAR(100)  NOT NULL,
        user_id                 NVARCHAR(64)   NOT NULL,
        role                    NVARCHAR(50)   NOT NULL,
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

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mcp_oauth_codes_code' AND object_id = OBJECT_ID('dbo.mcp_oauth_authorization_codes'))
    CREATE UNIQUE INDEX IX_mcp_oauth_codes_code ON dbo.mcp_oauth_authorization_codes(code);
GO

IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'mcp_oauth_connections' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    CREATE TABLE dbo.mcp_oauth_connections (
        id              INT IDENTITY(1,1) PRIMARY KEY,
        client_id       NVARCHAR(100)  NOT NULL,
        user_id         NVARCHAR(64)   NOT NULL,
        refresh_token   NVARCHAR(128)  NOT NULL,
        scope           NVARCHAR(200)  NULL,
        last_used_at    DATETIME2      NULL,
        revoked_at      DATETIME2      NULL,
        created_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME(),
        updated_at      DATETIME2      NULL
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mcp_oauth_connections_refresh_token' AND object_id = OBJECT_ID('dbo.mcp_oauth_connections'))
    CREATE UNIQUE INDEX IX_mcp_oauth_connections_refresh_token ON dbo.mcp_oauth_connections(refresh_token);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mcp_oauth_connections_client_user' AND object_id = OBJECT_ID('dbo.mcp_oauth_connections'))
    CREATE UNIQUE INDEX IX_mcp_oauth_connections_client_user ON dbo.mcp_oauth_connections(client_id, user_id);
GO
