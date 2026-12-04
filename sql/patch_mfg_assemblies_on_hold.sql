/* =============================================================================
   PATCH: allow Manufacturing assemblies to be saved "on hold" (awaiting stock)
   =============================================================================
   Run against a tenant that already has 10_module_manufacturing.sql applied.
   Idempotent — safe to re-run. Does not change or delete any existing data;
   every existing assembly row stays exactly as it is (status stays
   'completed'/'reversed', new columns stay NULL for them).
   ========================================================================== */

-- dbo.mfg_assemblies.status currently only allows 'completed'/'reversed'
-- (CK_mfg_assemblies_status). Drop and re-create it to also allow 'on_hold' —
-- an assembly created when component stock was short, saved without
-- consuming any stock, to be built later once stock arrives.
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'CK_mfg_assemblies_status' AND parent_object_id = OBJECT_ID('dbo.mfg_assemblies')
)
    ALTER TABLE dbo.mfg_assemblies DROP CONSTRAINT CK_mfg_assemblies_status;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'CK_mfg_assemblies_status' AND parent_object_id = OBJECT_ID('dbo.mfg_assemblies')
)
    ALTER TABLE dbo.mfg_assemblies ADD CONSTRAINT CK_mfg_assemblies_status CHECK (status IN ('completed','reversed','on_hold'));
GO

-- pending_details: everything a human typed in when the on-hold assembly was
-- first requested (finished-unit serial numbers, per-component serials for
-- serial-tracked parts) — stored as JSON so POST /assemblies/:id/build can
-- later replay the EXACT same build logic POST /assemblies already uses,
-- without asking anyone to re-enter it. Stays NULL for every ordinary
-- 'completed' assembly, which never needs this.
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'pending_details'
)
    ALTER TABLE dbo.mfg_assemblies ADD pending_details NVARCHAR(MAX) NULL;
GO

-- built_at: when an on-hold assembly actually finished building (stock
-- consumed, units created). Separate from created_at, which for an on-hold
-- assembly means "when it was first requested while stock was short" — a
-- different moment, worth keeping distinct for traceability (how long an
-- assembly sat waiting for stock). Stays NULL for every ordinary 'completed'
-- assembly (built immediately, created_at already says when).
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'built_at'
)
    ALTER TABLE dbo.mfg_assemblies ADD built_at DATETIME2 NULL;
GO
