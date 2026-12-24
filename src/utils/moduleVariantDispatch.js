const path = require('path');

/**
 * Per-company bespoke module forking — see ogtrack-sql-schema/core/
 * patch_24_company_module_overrides.sql and src/aida/jobs/jobKinds/
 * forkModule.js for the full feature. Every module is shared, global code
 * today (one router mounted once for every tenant); this is the one seam
 * that lets ONE company run a bespoke copy of a module instead, without
 * touching that module's shared base router at all.
 *
 * Wrap a module's mount in src/server.js with this instead of passing the
 * base router directly:
 *   app.use('/api/:slug/inventory', resolveTenant, requireModule('inventory'),
 *     moduleVariant('inventory', inventoryRoutes))
 *
 * For every company with no override set (the overwhelming majority), this
 * is a zero-behavior-change passthrough straight to defaultRouter.
 *
 * require() of the variant file is cached per Node process — fine here: a
 * merged bespoke-module PR only takes effect after the next deploy restarts
 * the whole process anyway, exactly like any other code change.
 */
function moduleVariant(moduleKey, defaultRouter) {
  return (req, res, next) => {
    let overrides;
    try {
      overrides = JSON.parse(req.company?.module_overrides || '{}');
    } catch {
      overrides = {};
    }
    const override = overrides[moduleKey];
    if (!override || !override.routeFile) return defaultRouter(req, res, next);

    let variantRouter;
    try {
      // path.basename strips any directory traversal out of a value that,
      // however it got here, must never be allowed to require() an
      // arbitrary file elsewhere on disk.
      variantRouter = require(path.join(__dirname, '..', 'routes', 'variants', path.basename(override.routeFile)));
    } catch (e) {
      console.error(`[moduleVariant] failed to load override "${override.routeFile}" for module "${moduleKey}": ${e.message}`);
      return defaultRouter(req, res, next);
    }
    return variantRouter(req, res, next);
  };
}

// Every module key wired through moduleVariant() in src/server.js, and the
// single backend route file that implements its base/shared code — the
// source of truth for src/aida/jobs/jobKinds/forkModule.js (which file to
// copy) and src/aida/tools/moduleForking.js (which keys are even forkable).
// Deliberately excludes the multi-module-key composite mounts (acc, hr,
// sitara) — see server.js's own comments on those routes for why "fork one
// sub-feature of a combined router" isn't supported yet.
const FORKABLE_MODULES = {
  projects: { routeFile: 'src/routes/projects.js' },
  bugs: { routeFile: 'src/routes/bugs.js' },
  sprints: { routeFile: 'src/routes/sprints.js' },
  stories: { routeFile: 'src/routes/stories.js' },
  test_cases: { routeFile: 'src/routes/testCases.js' },
  sub_tickets: { routeFile: 'src/routes/sub_tickets.js' },
  attendance: { routeFile: 'src/routes/attendance.js' },
  conversations: { routeFile: 'src/routes/messaging.js' },
  zoho: { routeFile: 'src/routes/zoho.js' },
  crm: { routeFile: 'src/routes/crm.js' },
  inventory: { routeFile: 'src/routes/inventory.js' },
  manufacturing: { routeFile: 'src/routes/manufacturing.js' },
  sales: { routeFile: 'src/routes/sales.js' },
  to_do_list: { routeFile: 'src/routes/to_do_list.js' },
  token: { routeFile: 'src/routes/token.js' },
  notes: { routeFile: 'src/routes/notes.js' },
  birthday: { routeFile: 'src/routes/birthday.js' },
  drugs: { routeFile: 'src/routes/drugs.js' },
};

module.exports = { moduleVariant, FORKABLE_MODULES };
