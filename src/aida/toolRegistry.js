/**
 * Central tool registry. This is the "extend by registering, not by editing
 * the engine" seam: a new module's tool file calls registerTools([...]) and
 * those tools are immediately visible to AIDA for every tenant that has the
 * matching module(s) enabled — nothing else in src/aida/ changes.
 *
 * A tool looks like:
 *   {
 *     name: 'attendance_get_late_employees',   // unique, snake_case, stable (shown to the LLM)
 *     description: '...',                       // what it does + when to use it (shown to the LLM)
 *     requiredModules: ['attendance'] | null,    // null/[] = always available (e.g. HR employees list)
 *     inputSchema: { type: 'object', properties: {...}, required: [...] }, // JSON Schema
 *     handler: async (context, args) => {...}    // does the work via apiClient, returns plain JSON
 *   }
 */

const { MASTERADMIN_SENTINEL_MODULE, UNIVERSAL_SENTINEL_MODULE } = require('./contextBuilder');

const tools = new Map();

/**
 * `defaults.category`/`defaults.subcategory` (from registerTools' second
 * arg) are the FILE-LEVEL grouping for the browse/Flows node-palette UI
 * (AIDA roadmap follow-up, 2026-10-28 — the flat ~100-tool list was
 * confusing). A tool that sets its own `category`/`subcategory` directly on
 * its own object wins over the file-level default (the `...tool` spread
 * runs last) — used where one file's tools span more than one real
 * domain (e.g. masteradmin.js, or devops.js's generate_document).
 */
function registerTool(tool, defaults = {}) {
  if (!tool || !tool.name) throw new Error('Tool must have a name');
  if (tools.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered`);
  tools.set(tool.name, {
    requiredModules: [],
    inputSchema: { type: 'object', properties: {} },
    // "Custom Actions" (not a generic "Other") because in practice the only
    // caller that ever omits `category` entirely is a new src/aida/tools/
    // actions/*.js file registered without one — see that folder's README.
    category: defaults.category || 'Custom Actions',
    subcategory: defaults.subcategory || null,
    ...tool,
  });
}

function registerTools(list, defaults = {}) {
  list.forEach((tool) => registerTool(tool, defaults));
}

/**
 * A tool is available if:
 * - it declares the '__universal__' sentinel — always available, tenant or masteradmin (pure
 *   formatting/presentation tools with no data access of their own, e.g. render_chart), or
 * - it's a master-admin tool (requires the '__masteradmin__' sentinel) AND this is a master-admin context, or
 * - it's a tenant tool (anything else) AND this is a tenant context, AND it either has no module
 *   requirement or the tenant has ANY one of the listed modules enabled.
 * This keeps master-admin-only tools from leaking into a tenant chat (and vice versa) even though
 * both live in the same registry — a module-less tenant tool like hr_get_employees would otherwise
 * look "always available" and wrongly show up for master admin, where there's no tenant to call.
 */
function isAvailable(tool, context) {
  // A context can narrow itself to an explicit, exact set of tool names —
  // e.g. a WhatsApp number scoped to just one company's read-only query
  // tools (see routes/whatsapp.js) — overriding every other rule below,
  // INCLUDING a module-less tenant tool that would otherwise look "always
  // available" regardless of enabledModules (see hr.js's own comment on
  // requiredModules: []). Checked first and returns unconditionally.
  if (context.toolWhitelist) return context.toolWhitelist.includes(tool.name);
  // A tool can be hidden specifically from the MCP connector (the old
  // job-queue coding-agent tools — see devops.js/moduleForking.js) while
  // staying visible to AIDA's own in-house master-admin chat, which never
  // sets context.viaMcp. See src/utils/mcp/context.js.
  if (tool.hiddenFromMcp && context.viaMcp) return false;
  const required = tool.requiredModules || [];
  if (required.includes(UNIVERSAL_SENTINEL_MODULE)) return true;
  const isMasterAdminTool = required.includes(MASTERADMIN_SENTINEL_MODULE);
  if (context.kind === 'masteradmin') {
    if (!isMasterAdminTool) return false;
    // requiredAdminRole further narrows a masteradmin-gated tool to a
    // specific adminRole (e.g. 'super_admin') — e.g. devops.js's coding-agent
    // tools, which must stay out of reach for group_admin until a properly
    // scoped per-company flow exists for them. Absent = every masteradmin
    // role sees it, same as before this field existed.
    if (tool.requiredAdminRole && context.adminRole !== tool.requiredAdminRole) return false;
    return true;
  }
  if (isMasterAdminTool) return false;
  if (required.length === 0) return true;
  return required.some((m) => (context.enabledModules || []).includes(m));
}

/** Tools visible to this context — scoped by enabled_modules, exactly like the rest of OG Track. */
function listAvailableTools(context) {
  return [...tools.values()].filter((t) => isAvailable(t, context));
}

/** Anthropic tool-use schema for every tool this context can see. */
function toAnthropicTools(context) {
  return listAvailableTools(context).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));
}

/** OpenAI function-calling schema for every tool this context can see (same JSON Schema, different wrapper). */
function toOpenAITools(context) {
  return listAvailableTools(context).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

/**
 * Gemini function-calling schema — a single tools[0].functionDeclarations
 * array (not one tools entry per function, unlike Anthropic/OpenAI), per
 * Google's documented request shape. Returns undefined (not []) when there
 * are no tools, since Gemini's API expects the `tools` field to be omitted
 * entirely rather than an empty array.
 */
function toGeminiTools(context) {
  const available = listAvailableTools(context);
  if (!available.length) return undefined;
  return [{
    functionDeclarations: available.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    })),
  }];
}

// Some underlying OG Track endpoints return an entire table with no limit
// (e.g. inventory items for a company with 900+ rows is ~400KB of JSON,
// ~100k tokens — found by testing against real Cajo data, and it blew past
// the account's whole per-request rate limit on its own, unrelated to
// conversation history or which provider is configured). This is a generic
// safety net so no CURRENT or FUTURE tool can do this — it caps whichever
// array field is largest rather than needing every tool file to remember to
// paginate itself.
const MAX_RESULT_CHARS = 15_000;

function truncateResult(result) {
  if (!result || typeof result !== 'object') return result;
  if (JSON.stringify(result).length <= MAX_RESULT_CHARS) return result;

  let largestKey = null;
  let largestLen = -1;
  for (const [key, value] of Object.entries(result)) {
    if (Array.isArray(value) && value.length > largestLen) {
      largestKey = key;
      largestLen = value.length;
    }
  }
  if (!largestKey) {
    // No array field to trim (a single huge object/string) — rare, but
    // don't ship an unbounded payload regardless of shape.
    return { _truncated: true, _note: 'Result was too large to return in full.' };
  }

  const original = result[largestKey];
  let keep = original.length;
  let candidate = original;
  while (keep > 1) {
    keep = Math.max(1, Math.floor(keep / 2));
    candidate = original.slice(0, keep);
    if (JSON.stringify({ ...result, [largestKey]: candidate }).length <= MAX_RESULT_CHARS) break;
  }
  return {
    ...result,
    [largestKey]: candidate,
    _truncated: true,
    _note: `Showing ${candidate.length} of ${original.length} total "${largestKey}" — the full result was too large to return. Ask a more specific/filtered question (by status, date range, id, etc.) to see the rest.`,
  };
}

async function executeTool(name, args, context) {
  const tool = tools.get(name);
  if (!tool) return { error: `Unknown tool "${name}".` };
  if (!isAvailable(tool, context)) {
    return { error: `This company does not have the module required for "${name}" enabled.` };
  }
  try {
    const result = await tool.handler(context, args || {});
    return truncateResult(result);
  } catch (e) {
    return { error: e.message || 'Tool execution failed.' };
  }
}

function _reset() {
  tools.clear();
} // test-only escape hatch

module.exports = { registerTool, registerTools, listAvailableTools, toAnthropicTools, toOpenAITools, toGeminiTools, executeTool, _reset };
