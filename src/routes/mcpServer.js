const express = require('express');
const { McpServer, fromJsonSchema } = require('@modelcontextprotocol/server');
const { NodeStreamableHTTPServerTransport } = require('@modelcontextprotocol/node');
const toolRegistry = require('../aida/toolRegistry');
const { registerAllTools } = require('../aida/tools');
const { buildMcpTenantContext } = require('../utils/mcp/context');

// Idempotent (guarded internally) — safe to call here regardless of whether
// routes/aida.js has already done so elsewhere in the require graph. Fills
// toolRegistry with every src/aida/tools/*.js tool before this router ever
// serves a request.
registerAllTools();

const router = express.Router();

/**
 * Mounted at /api/:slug/mcp, behind resolveTenant + requireModule
 * ('mcp_connector') + requireAuth (server.js) — all UNMODIFIED. By the time
 * a request reaches here, req.auth/{userId,role} and req.company are
 * already exactly what every other authenticated route gets.
 *
 * Stateless per request (sessionIdGenerator: undefined, a fresh McpServer +
 * transport each call) — deliberate: every tool call is independently
 * authenticated by its own bearer token, so there's no cross-call MCP
 * session state worth keeping, and no server-side session store to manage.
 */
router.post('/', express.json(), async (req, res) => {
  try {
    const context = buildMcpTenantContext(req);
    const server = new McpServer({ name: 'ogtrack', version: '1.0.0' });

    for (const tool of toolRegistry.listAvailableTools(context)) {
      let inputSchema;
      try {
        inputSchema = fromJsonSchema(tool.inputSchema || { type: 'object', properties: {} });
      } catch (e) {
        // A tool whose JSON Schema doesn't translate cleanly shouldn't take
        // down the whole tools/list for this request — just omit it and log,
        // same "degrade, don't crash" posture as toolRegistry.executeTool's
        // own per-call try/catch.
        console.error(`[mcp] skipping tool "${tool.name}" — inputSchema conversion failed: ${e.message}`);
        continue;
      }
      server.registerTool(tool.name, {
        description: tool.description,
        inputSchema,
      }, async (args) => {
        const result = await toolRegistry.executeTool(tool.name, args, context);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      });
    }

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp] request failed:', e);
    if (!res.headersSent) res.status(500).json({ error: e.message || 'MCP request failed' });
  }
});

module.exports = router;
