/* ============================================================================
   PATCH: add dbo.inv_item_duplicate_dismissals

   Remembers item pairs a user marked as "not duplicates", so the duplicate
   suggestions (GET /inventory/items/duplicate-suggestions) stop showing them.
   One row per pair; the pair is always stored with the smaller item id in
   item_a_id, so (A,B) and (B,A) are the same row.

   New table only — no existing table or data is changed. No foreign keys to
   dbo.inv_items, so deleting or merging an item is never blocked by a
   dismissal (the API ignores dismissals whose items no longer exist).

   Safe to re-run: each step checks first. Run on each tenant database that
   has the inventory module.
   ============================================================================ */

IF OBJECT_ID('dbo.inv_item_duplicate_dismissals') IS NULL
BEGIN
    CREATE TABLE dbo.inv_item_duplicate_dismissals (
        id            NVARCHAR(64)  NOT NULL PRIMARY KEY,
        item_a_id     NVARCHAR(64)  NOT NULL,
        item_b_id     NVARCHAR(64)  NOT NULL,
        dismissed_by  NVARCHAR(64)  NULL,
        created_at    DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE object_id = OBJECT_ID('dbo.inv_item_duplicate_dismissals') AND name = 'UX_inv_item_dup_dismissals_pair')
    CREATE UNIQUE INDEX UX_inv_item_dup_dismissals_pair ON dbo.inv_item_duplicate_dismissals(item_a_id, item_b_id);
GO
