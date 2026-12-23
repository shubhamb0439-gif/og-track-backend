const config = require('../config');

// Shared MSAL client for masteradmin's own single-tenant Entra app
// (config.microsoftSso) — extracted out of routes/masteradmin.js so
// routes/mcpMasterAdminOauth.js's /sso-start can build an auth-code URL
// against the same app registration without duplicating the client.
// Deliberately separate from tenantSsoClient.js's own client (a different,
// multi-tenant Entra app for tenant-user SSO). Lazily built and cached, same
// convention as tenantSsoClient.js.
let _client = null;
function getMasterAdminSsoMsalClient() {
  if (!config.microsoftSso.enabled) return null;
  if (!_client) {
    const { ConfidentialClientApplication } = require('@azure/msal-node');
    _client = new ConfidentialClientApplication({
      auth: {
        clientId: config.microsoftSso.clientId,
        authority: `https://login.microsoftonline.com/${config.microsoftSso.tenantId}`,
        clientSecret: config.microsoftSso.clientSecret,
      },
    });
  }
  return _client;
}

module.exports = { getMasterAdminSsoMsalClient };
