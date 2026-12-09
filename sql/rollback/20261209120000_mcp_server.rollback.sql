-- Rollback for supabase/migrations/20261209120000_mcp_server.sql
-- Restores learner_email_excluded() to its 2026-12-01 body and removes the MCP objects.
-- The four tables are dropped WITH their rows (audit log, suppressed addresses,
-- master interest notes, backup run history): export them first if they matter.

CREATE OR REPLACE FUNCTION public.learner_email_excluded(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT NOT EXISTS (
           SELECT 1 FROM public.profiles p
            WHERE p.id = p_user
              AND p.role IN ('student_lead','student')
              AND p.email IS NOT NULL
              AND p.email !~* '(@example\.com|\.test)$'
              AND COALESCE(p.whatsapp_opt_out, false) = false)
      OR EXISTS (SELECT 1 FROM public.learner_email_optouts o WHERE o.user_id = p_user)
$$;
REVOKE ALL ON FUNCTION public.learner_email_excluded(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.learner_email_excluded(uuid) TO service_role;

DROP FUNCTION IF EXISTS public.mcp_add_master_interest(text, text, text, boolean);
DROP FUNCTION IF EXISTS public.mcp_add_email_optout(text, text, text, boolean);
DROP FUNCTION IF EXISTS public.mcp_backup_status();
DROP FUNCTION IF EXISTS public.mcp_product_access(text, text, boolean);
DROP FUNCTION IF EXISTS public.mcp_list_master_buyers(boolean);
DROP FUNCTION IF EXISTS public.mcp_list_email_optouts(boolean);
DROP FUNCTION IF EXISTS public.mcp_list_inactive_students(int, int, int, boolean);
DROP FUNCTION IF EXISTS public.mcp_list_new_signups(timestamptz, int, boolean);
DROP FUNCTION IF EXISTS public.mcp_lesson_progress_summary(text, boolean);
DROP FUNCTION IF EXISTS public.mcp_find_student(text, text, text, boolean);
DROP FUNCTION IF EXISTS public.mcp_students(boolean);
DROP FUNCTION IF EXISTS public.mcp_call_end(bigint, int, boolean, text);
DROP FUNCTION IF EXISTS public.mcp_call_begin(text, text, jsonb, int);
DROP FUNCTION IF EXISTS public.email_blocked_addresses();

DROP TABLE IF EXISTS public.backup_runs;
DROP TABLE IF EXISTS public.master_interest;
DROP TABLE IF EXISTS public.email_suppressions;
DROP TABLE IF EXISTS public.mcp_audit_log;

NOTIFY pgrst, 'reload schema';
