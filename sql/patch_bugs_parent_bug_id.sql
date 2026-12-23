/* ============================================================================
   PATCH: sub-bugs — link a bug to a parent bug (dbo.bugs.parent_bug_id)

   A sub-bug is a normal bug (own title, status, assignee, attachments, audit
   trail) that points at the bug it was found in, e.g. a new problem found
   while retesting a fix. Only one level: a sub-bug can't have sub-bugs
   (enforced by the app).

   - parent_bug_id NVARCHAR(64) NULL — the parent bug's id (e.g. 'PRJ-009');
                                      NULL for every normal / top-level bug
   - IX_bugs_parent_bug_id           — fast "sub-bugs of these bugs" lookups
                                      and counts for the bug list

   No foreign key: the app checks that the parent exists when linking and
   blocks deleting a parent that still has sub-bugs, and SQL Server doesn't
   allow ON DELETE SET NULL / CASCADE on a table that references itself, so a
   key would add nothing the app doesn't already enforce.

   NULL-able and nothing is back-filled: every existing bug stays a normal
   top-level bug. No existing data is changed.

   Safe to re-run: each step checks first. Run on each tenant database that
   uses bugs (the same databases as patch_bug_attachments.sql).
   ============================================================================ */

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.bugs') AND name = 'parent_bug_id')
    ALTER TABLE dbo.bugs ADD parent_bug_id NVARCHAR(64) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID('dbo.bugs') AND name = 'IX_bugs_parent_bug_id')
    CREATE INDEX IX_bugs_parent_bug_id ON dbo.bugs(parent_bug_id);
GO
