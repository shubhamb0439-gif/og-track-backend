/* =============================================================================
   PATCH: link on-hold Manufacturing assemblies to the vendor Purchase Orders
   raised to cover their missing components
   =============================================================================
   Run against a tenant that already has 10_module_manufacturing.sql,
   09_module_inventory.sql, and patch_mfg_assemblies_on_hold.sql applied.
   Idempotent — safe to re-run. Does not change or delete any existing data.
   ========================================================================== */

-- New table: one row per "this Purchase Order is meant to cover (some of) this
-- on-hold assembly's shortage of this component". Deliberately NO foreign keys
-- (matching the user's own instruction, for consistency with similar link
-- columns elsewhere — e.g. mfg_assemblies.customer_po_number, which is also a
-- plain unenforced reference) — a link row is pure tracking metadata, never
-- something stock math or FK integrity depends on.
IF OBJECT_ID('dbo.mfg_assembly_purchase_links', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.mfg_assembly_purchase_links (
        id                  NVARCHAR(64)   NOT NULL PRIMARY KEY,
        assembly_id         NVARCHAR(64)   NOT NULL,
        purchase_id         NVARCHAR(64)   NOT NULL,
        -- Which component (BOM line) this PO is meant to cover. Nullable: a
        -- human may link a PO to an on-hold assembly in general before
        -- deciding (or without needing to record) which specific shortage
        -- line it's for.
        component_item_id   NVARCHAR(64)   NULL,
        -- How many of that component this PO is meant to cover for this
        -- assembly. Nullable for the same reason as component_item_id above —
        -- a rough "this PO is for that assembly" link doesn't require a
        -- number up front.
        quantity            DECIMAL(14,2)  NULL,
        created_by          NVARCHAR(64)   NULL,
        created_at          DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mfg_apl_assembly' AND object_id = OBJECT_ID('dbo.mfg_assembly_purchase_links'))
    CREATE INDEX IX_mfg_apl_assembly ON dbo.mfg_assembly_purchase_links(assembly_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_mfg_apl_purchase' AND object_id = OBJECT_ID('dbo.mfg_assembly_purchase_links'))
    CREATE INDEX IX_mfg_apl_purchase ON dbo.mfg_assembly_purchase_links(purchase_id);
GO

-- Prevents linking the exact same (assembly, purchase, component) combination
-- twice by accident — e.g. two clicks of the same "link this PO" button.
-- component_item_id can be NULL, and SQL Server treats multiple NULLs in a
-- unique index as distinct (not equal), so this does NOT stop linking the
-- same PO to the same assembly more than once when component_item_id is left
-- blank on each — only an exact (assembly, purchase, component) repeat is
-- blocked.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_mfg_apl_assembly_purchase_component' AND object_id = OBJECT_ID('dbo.mfg_assembly_purchase_links'))
    CREATE UNIQUE INDEX UX_mfg_apl_assembly_purchase_component ON dbo.mfg_assembly_purchase_links(assembly_id, purchase_id, component_item_id);
GO
