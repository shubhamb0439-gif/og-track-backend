const rateLimit = require('express-rate-limit');

// AIDA roadmap item 21 — stops scripted brute-forcing of login/refresh
// endpoints (there was no throttling at all before this). Keyed on the real
// client IP, which requires `app.set('trust proxy', 1)` in server.js (already
// set) — without it every request would appear to come from Azure's proxy
// and share one counter. 10 attempts / 10 minutes is loose enough that a
// real person mistyping a password a few times is never affected.
//
// Skip genuine loopback callers (127.0.0.1/::1): the MCP connector's
// /oauth/authorize/submit loops back into this same route over HTTP
// (src/routes/mcpOauth.js), so every MCP login attempt — from every user,
// every tenant — would otherwise land in this exact same counter and share
// one 10-per-10-minutes global budget, locking everyone out of MCP login
// after a handful of attempts anywhere. An external caller can never
// present as a loopback address through Azure's proxy, so this doesn't
// weaken protection against real brute-forcing; the MCP route applies its
// own correctly-keyed limiter instead (see mcpOauth.js).
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip);

const loginRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: isLoopback,
  message: { error: 'Too many login attempts. Please try again in a few minutes.' },
});

module.exports = { loginRateLimit };
