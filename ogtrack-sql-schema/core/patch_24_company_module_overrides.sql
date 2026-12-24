/* =============================================================================
   PATCH: companies — add module_overrides (bespoke per-company module
   forking — master/group admin coding-agent feature).

   Every company's module code is shared by every other company today
   (src/server.js mounts one router per module key, globally, for all
   tenants). This column lets one specific company run a bespoke COPY of a
   module's code instead of the shared base module, without touching the
   base module at all — the copy is a brand-new file (see
   src/aida/jobs/jobKinds/forkModule.js), and src/utils/moduleVariantDispatch.js
   checks this column per-request to decide which router actually serves it.

   JSON shape (parsed the same way enabled_modules already is):
     { "inventory": { "routeFile": "inventory__cajo.js", "schemaFile": "24_module_inventory__cajo.sql" } }
   Keyed by the BASE module key being overridden; absent/null/'{}' = every
   module on this company still runs its normal shared base code (the
   overwhelming majority of companies, unchanged).
   =============================================================================
   Run against OGCore itself. Idempotent.
   ============================================================================= */

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.companies') AND name = 'module_overrides')
    ALTER TABLE dbo.companies ADD module_overrides NVARCHAR(MAX) NULL;
GO
