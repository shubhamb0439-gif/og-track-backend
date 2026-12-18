/* =============================================================================
   PATCH: Stories — add missing assignee_id, assignee_name, story_points columns
   =============================================================================
   Run against an existing tenant DB that already has 02_module_projects.sql
   applied. Idempotent — safe to re-run.

   Context: src/routes/stories.js's POST /api/:slug/stories and PATCH
   /api/:slug/stories/:id both read/write assignee_id, assignee_name, and
   story_points, but dbo.stories never had those columns — only id, story_id,
   project_id, sprint_id, title, description, status, created_at, updated_at,
   extra_json. Every story save failed with "Invalid column name 'assignee_id'"
   (caught and returned as a 500), so a story added inside a sprint silently
   never saved and never showed up anywhere.
   ========================================================================== */

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.stories')
      AND name = 'assignee_id'
)
    ALTER TABLE dbo.stories ADD assignee_id NVARCHAR(64) NULL;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.stories')
      AND name = 'assignee_name'
)
    ALTER TABLE dbo.stories ADD assignee_name NVARCHAR(200) NULL;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.stories')
      AND name = 'story_points'
)
    ALTER TABLE dbo.stories ADD story_points INT NULL;
GO
