/* ============================================================================
   READ-ONLY report. Changes nothing (SELECT only). Not run by Claude.

   Lists leads whose status is a prospect-stage status (Negotiation, Proposal
   or Won). The API no longer accepts these on a lead, so a senior can decide
   what to do with the existing ones. Matching ignores case and spaces.
   Run it on each tenant database.
   ============================================================================ */

-- 1) How many, per status
SELECT LTRIM(RTRIM(status)) AS status, COUNT(*) AS lead_count
FROM dbo.leads
WHERE LOWER(LTRIM(RTRIM(status))) IN ('negotiation', 'proposal', 'won')
GROUP BY LTRIM(RTRIM(status))
ORDER BY lead_count DESC;

-- 2) The leads themselves
SELECT id, name, company, email, phone, status, estimated_value,
       assigned_to, converted_to_prospect_id, converted_at,
       created_at, updated_at
FROM dbo.leads
WHERE LOWER(LTRIM(RTRIM(status))) IN ('negotiation', 'proposal', 'won')
ORDER BY status, updated_at DESC;
