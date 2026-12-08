/* ============================================================================
   PATCH: add dbo.mfg_assemblies.assembly_date

   The frontend sends "assemblyDate" (e.g. "2026-12-07") when creating an
   assembly, but the table has no column to store it, so the date is dropped
   and the list falls back to created_at (today).

   Adds a plain DATE column (no time, no timezone). It is NULL-able so every
   existing row stays valid; the API will show the created_at date for old
   rows that have no assembly_date. No data is changed or deleted.

   Safe to re-run: each step checks first. Run on each tenant database that
   has the manufacturing module.
   ============================================================================ */

IF NOT EXISTS (SELECT 1 FROM sys.columns
               WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'assembly_date')
    ALTER TABLE dbo.mfg_assemblies ADD assembly_date DATE NULL;
GO

-- Supports the list sort (newest assembly date first).
IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE object_id = OBJECT_ID('dbo.mfg_assemblies') AND name = 'IX_mfg_assemblies_assembly_date')
    CREATE INDEX IX_mfg_assemblies_assembly_date ON dbo.mfg_assemblies(assembly_date, created_at);
GO
