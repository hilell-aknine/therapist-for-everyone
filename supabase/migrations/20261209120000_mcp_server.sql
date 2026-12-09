-- ============================================================================
-- MCP server for the portal (built 2026-12-09)
--
-- Database side of /api/mcp: the remote MCP server that lets Hillel's assistant
-- bots read portal data through a fixed list of named tools. There is no raw SQL
-- tool. The Vercel function may call only the mcp_* functions below, and each of
-- them returns a fixed set of columns: no passwords, no auth tokens, no prices or
-- any other payment detail.
--
--   mcp_audit_log        every tool call: time, token id, tool, arguments, row count
--   email_suppressions   addresses that must never get a campaign email again
--   master_interest      "this person is interested in the Master" notes
--   backup_runs          one row per run of the daily backup (written by the script)
--
-- p_test_only: the server passes true when the caller used the TEST token. Every
-- function then sees ONLY test accounts (email ends in .test or @example.com), and
-- with false it sees everyone EXCEPT them. Tests can never touch a real learner.
--
-- Everything here is service-role only: RLS on with no policies, and EXECUTE
-- revoked from anon / authenticated.
--
-- One existing function changes: learner_email_excluded() also returns true for
-- an address listed in email_suppressions. Nothing else about it changes.
--
-- Idempotent. This repo is PUBLIC: no keys here.
-- Rollback: sql/rollback/20261209120000_mcp_server.rollback.sql
-- ============================================================================

-- ─── tables ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.mcp_audit_log (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  token_id    text NOT NULL,            -- label + short fingerprint, never the token
  tool        text NOT NULL,
  arguments   jsonb NOT NULL DEFAULT '{}'::jsonb,
  row_count   int,
  ok          boolean,                  -- NULL = started and never finished
  error       text,
  duration_ms int
);
CREATE INDEX IF NOT EXISTS mcp_audit_log_token_time_idx ON public.mcp_audit_log (token_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.email_suppressions (
  email       text PRIMARY KEY CHECK (email = lower(email)),
  reason      text NOT NULL,
  source      text NOT NULL DEFAULT 'mcp',
  added_by    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.master_interest (
  id          bigserial PRIMARY KEY,
  email       text NOT NULL CHECK (email = lower(email)),
  user_id     uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  note        text NOT NULL,
  source      text NOT NULL DEFAULT 'mcp',
  added_by    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS master_interest_email_idx ON public.master_interest (email, created_at DESC);

CREATE TABLE IF NOT EXISTS public.backup_runs (
  id            bigserial PRIMARY KEY,
  ran_at        timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL CHECK (status IN ('OK','PARTIAL','FAIL')),
  tables        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- { "table": rows } (-1 = failed)
  tables_ok     int,
  tables_total  int,
  total_rows    bigint,
  zip_name      text,
  details       text
);
CREATE INDEX IF NOT EXISTS backup_runs_ran_at_idx ON public.backup_runs (ran_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mcp_audit_log','email_suppressions','master_interest','backup_runs'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
END $$;
REVOKE ALL ON SEQUENCE public.mcp_audit_log_id_seq   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.master_interest_id_seq FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.backup_runs_id_seq     FROM PUBLIC, anon, authenticated;

-- ─── campaign emails: an address-level block ─────────────────────────────────
-- Same body as the live function, plus the last OR. A suppressed address stays
-- blocked even if the person signs up again later with it.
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
      OR EXISTS (SELECT 1 FROM public.email_suppressions s
                   JOIN public.profiles p2 ON lower(p2.email) = s.email
                  WHERE p2.id = p_user)
$$;

-- Every address that must not get a campaign email, for senders that do not go
-- through the learner_emails queue (scripts/monthly_journey_email.py).
CREATE OR REPLACE FUNCTION public.email_blocked_addresses()
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.email FROM public.email_suppressions s
  UNION
  SELECT lower(p.email) FROM public.learner_email_optouts o
    JOIN public.profiles p ON p.id = o.user_id
   WHERE p.email IS NOT NULL
$$;

-- ─── audit + rate limit ──────────────────────────────────────────────────────
-- Called before a tool runs. Writes the audit row and enforces the per-token limit
-- in one step, under a per-token lock, so parallel calls cannot slip past it.
CREATE OR REPLACE FUNCTION public.mcp_call_begin(p_token_id text, p_tool text, p_args jsonb, p_limit int DEFAULT 60)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  n        int;
  v_oldest timestamptz;
  v_id     bigint;
BEGIN
  IF p_token_id IS NULL OR p_token_id = '' THEN RAISE EXCEPTION 'token id required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mcp:' || p_token_id, 0));

  SELECT count(*), min(created_at) INTO n, v_oldest
    FROM mcp_audit_log
   WHERE token_id = p_token_id
     AND created_at > now() - interval '60 seconds'
     AND error IS DISTINCT FROM 'rate_limited';

  IF n >= p_limit THEN
    INSERT INTO mcp_audit_log (token_id, tool, arguments, row_count, ok, error)
    VALUES (left(p_token_id, 80), left(p_tool, 80), COALESCE(p_args, '{}'::jsonb), 0, false, 'rate_limited');
    RETURN jsonb_build_object(
      'allowed', false,
      'retry_after', GREATEST(1, ceil(extract(epoch FROM (v_oldest + interval '60 seconds' - now())))::int));
  END IF;

  INSERT INTO mcp_audit_log (token_id, tool, arguments)
  VALUES (left(p_token_id, 80), left(p_tool, 80), COALESCE(p_args, '{}'::jsonb))
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('allowed', true, 'audit_id', v_id);
END $$;

CREATE OR REPLACE FUNCTION public.mcp_call_end(p_audit_id bigint, p_row_count int, p_ok boolean, p_error text DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE mcp_audit_log
     SET row_count   = p_row_count,
         ok          = p_ok,
         error       = left(p_error, 200),
         duration_ms = (extract(epoch FROM (clock_timestamp() - created_at)) * 1000)::int
   WHERE id = p_audit_id AND ok IS NULL;
$$;

-- ─── the student list every read tool is built on ────────────────────────────
-- lessons_completed = distinct completed lessons of the free practitioner course.
-- last_login        = the latest of: sign-in, portal visit, lesson activity
--                     (falls back to the signup date for someone never seen again).
CREATE OR REPLACE FUNCTION public.mcp_students(p_test_only boolean)
RETURNS TABLE (user_id uuid, full_name text, email text, phone text, role text,
               signup_at timestamptz, last_login timestamptz, lessons_completed int,
               master_lessons_completed int, email_opted_out boolean, signup_source text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.full_name, p.email, p.phone, p.role, p.created_at,
         COALESCE(GREATEST(u.last_sign_in_at, v.last_at, c.last_at), p.created_at),
         COALESCE(c.done, 0)::int,
         COALESCE(c.master_done, 0)::int,
         (EXISTS (SELECT 1 FROM learner_email_optouts o WHERE o.user_id = p.id)
          OR EXISTS (SELECT 1 FROM email_suppressions s WHERE s.email = lower(p.email))),
         p.utm_source
    FROM profiles p
    LEFT JOIN auth.users u ON u.id = p.id
    LEFT JOIN (SELECT pv.user_id, max(pv.last_at) AS last_at
                 FROM portal_visits pv GROUP BY pv.user_id) v ON v.user_id = p.id
    LEFT JOIN (SELECT cp.user_id,
                      count(DISTINCT cp.video_id) FILTER (WHERE cp.completed
                            AND cp.course_type = 'nlp-practitioner'
                            AND cp.video_id NOT LIKE 'last_watched%') AS done,
                      count(DISTINCT cp.video_id) FILTER (WHERE cp.completed
                            AND cp.course_type = 'nlp-master'
                            AND cp.video_id NOT LIKE 'last_watched%') AS master_done,
                      max(cp.updated_at) AS last_at
                 FROM course_progress cp GROUP BY cp.user_id) c ON c.user_id = p.id
   WHERE p.role IN ('student_lead','student','paid_customer')
     AND (COALESCE(p.email, '') ~* '(@example\.com|\.test)$') = COALESCE(p_test_only, false)
$$;

-- ─── read tools ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mcp_find_student(p_email text, p_phone text, p_name text, p_test_only boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email text := NULLIF(lower(btrim(COALESCE(p_email, ''))), '');
  v_phone text := right(regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g'), 9);
  v_name  text := NULLIF(btrim(COALESCE(p_name, '')), '');
  r jsonb;
BEGIN
  IF length(v_phone) < 7 THEN v_phone := NULL; END IF;
  IF v_name IS NOT NULL AND length(v_name) < 2 THEN v_name := NULL; END IF;
  IF v_email IS NULL AND v_phone IS NULL AND v_name IS NULL THEN
    RAISE EXCEPTION 'need_email_phone_or_name';
  END IF;
  IF v_name IS NOT NULL THEN
    v_name := replace(replace(replace(v_name, '\', '\\'), '%', '\%'), '_', '\_');
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.signup_date DESC), '[]'::jsonb) INTO r
    FROM (
      SELECT s.full_name AS name, s.email, s.phone, s.signup_at AS signup_date, s.last_login,
             s.lessons_completed, s.master_lessons_completed,
             s.email_opted_out AS email_opt_out,
             (s.role = 'paid_customer') AS master_buyer
        FROM mcp_students(p_test_only) s
       WHERE (v_email IS NULL OR lower(s.email) = v_email)
         AND (v_phone IS NULL OR right(regexp_replace(COALESCE(s.phone, ''), '\D', '', 'g'), 9) = v_phone)
         AND (v_name  IS NULL OR s.full_name ILIKE '%' || v_name || '%')
       ORDER BY s.signup_at DESC
       LIMIT 10
    ) x;
  RETURN r;
END $$;

-- Counts only, never names. p_group_by: 'lessons' | 'last_login' | 'both'.
CREATE OR REPLACE FUNCTION public.mcp_lesson_progress_summary(p_group_by text, p_test_only boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_by text := COALESCE(p_group_by, 'both');
  r jsonb;
BEGIN
  IF v_by NOT IN ('lessons','last_login','both') THEN RAISE EXCEPTION 'bad_group_by'; END IF;

  WITH s AS (
    SELECT st.lessons_completed AS lessons,
           CASE WHEN st.last_login >= now() - interval '14 days' THEN '0-14 days'
                WHEN st.last_login >= now() - interval '45 days' THEN '15-45 days'
                ELSE '45+ days' END AS win
      FROM mcp_students(p_test_only) st
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'total_students', (SELECT count(*) FROM s),
    'by_lessons_completed', CASE WHEN v_by IN ('lessons','both') THEN
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('lessons_completed', a.lessons, 'students', a.n) ORDER BY a.lessons), '[]'::jsonb)
           FROM (SELECT lessons, count(*) AS n FROM s GROUP BY lessons) a) END,
    'by_last_login', CASE WHEN v_by IN ('last_login','both') THEN
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('window', w.win, 'students', COALESCE(b.n, 0)) ORDER BY w.ord), '[]'::jsonb)
           FROM (VALUES ('0-14 days', 1), ('15-45 days', 2), ('45+ days', 3)) w(win, ord)
           LEFT JOIN (SELECT win, count(*) AS n FROM s GROUP BY win) b ON b.win = w.win) END,
    'by_lessons_and_last_login', CASE WHEN v_by = 'both' THEN
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('lessons_completed', c.lessons, 'window', c.win, 'students', c.n)
                                   ORDER BY c.lessons, c.win), '[]'::jsonb)
           FROM (SELECT lessons, win, count(*) AS n FROM s GROUP BY lessons, win) c) END
  )) INTO r;
  RETURN r;
END $$;

CREATE OR REPLACE FUNCTION public.mcp_list_new_signups(p_since timestamptz, p_limit int, p_test_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH m AS (
    SELECT s.full_name AS name, s.email, s.phone, s.signup_at AS signup_date, s.last_login,
           s.lessons_completed, s.signup_source
      FROM mcp_students(p_test_only) s
     WHERE s.signup_at >= p_since
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM m),
    'rows', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.signup_date DESC)
                        FROM (SELECT * FROM m ORDER BY signup_date DESC
                               LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500)) x), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION public.mcp_list_inactive_students(p_days int, p_min_lessons int, p_limit int, p_test_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH m AS (
    SELECT s.full_name AS name, s.email, s.phone, s.last_login,
           floor(extract(epoch FROM (now() - s.last_login)) / 86400)::int AS days_inactive,
           s.lessons_completed, s.email_opted_out AS email_opt_out
      FROM mcp_students(p_test_only) s
     WHERE s.last_login < now() - make_interval(days => GREATEST(COALESCE(p_days, 14), 1))
       AND s.lessons_completed >= GREATEST(COALESCE(p_min_lessons, 0), 0)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM m),
    'rows', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.last_login DESC)
                        FROM (SELECT * FROM m ORDER BY last_login DESC
                               LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500)) x), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION public.mcp_list_email_optouts(p_test_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH a AS (
    SELECT lower(p.email) AS email, o.source, NULL::text AS reason, o.created_at
      FROM learner_email_optouts o JOIN profiles p ON p.id = o.user_id
     WHERE p.email IS NOT NULL
    UNION ALL
    SELECT s.email, s.source, s.reason, s.created_at FROM email_suppressions s
  ), g AS (
    SELECT a.email,
           min(a.created_at) AS opted_out_at,
           string_agg(DISTINCT a.source, ', ') AS source,
           max(a.reason) AS reason
      FROM a
     WHERE (a.email ~* '(@example\.com|\.test)$') = COALESCE(p_test_only, false)
     GROUP BY a.email
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'email', g.email,
           'name', (SELECT p.full_name FROM profiles p WHERE lower(p.email) = g.email LIMIT 1),
           'opted_out_at', g.opted_out_at, 'source', g.source, 'reason', g.reason)
         ORDER BY g.opted_out_at DESC), '[]'::jsonb)
    FROM g
$$;

-- Master buyers. Deliberately no price, no contract, no notes.
CREATE OR REPLACE FUNCTION public.mcp_list_master_buyers(p_test_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH b AS (
    SELECT s.full_name AS name, s.email, s.phone,
           sub.status AS access_status,
           COALESCE(sub.start_date, sub.created_at) AS purchased_at,
           sub.end_date AS access_ends_at,
           s.master_lessons_completed, s.last_login
      FROM subscriptions sub
      JOIN mcp_students(p_test_only) s ON s.user_id = sub.user_id
     WHERE sub.plan = 'master_course'
    UNION ALL
    SELECT s.full_name, s.email, s.phone, 'active_no_purchase_record', NULL, NULL,
           s.master_lessons_completed, s.last_login
      FROM mcp_students(p_test_only) s
     WHERE s.role = 'paid_customer'
       AND NOT EXISTS (SELECT 1 FROM subscriptions sub
                        WHERE sub.user_id = s.user_id AND sub.plan = 'master_course')
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.purchased_at DESC NULLS LAST), '[]'::jsonb) FROM b
$$;

-- Separate products (practice / workshops). Optional filters: one email, one product.
CREATE OR REPLACE FUNCTION public.mcp_product_access(p_email text, p_product text, p_test_only boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'name', s.full_name, 'email', s.email, 'product', pa.product, 'source', pa.source,
           'granted_at', pa.granted_at, 'expires_at', pa.expires_at,
           'active', (pa.revoked_at IS NULL AND (pa.expires_at IS NULL OR pa.expires_at > now())))
         ORDER BY pa.granted_at DESC), '[]'::jsonb)
    FROM product_access pa
    JOIN mcp_students(p_test_only) s ON s.user_id = pa.user_id
   WHERE (NULLIF(btrim(COALESCE(p_email, '')), '') IS NULL OR lower(s.email) = lower(btrim(p_email)))
     AND (NULLIF(btrim(COALESCE(p_product, '')), '') IS NULL OR pa.product = btrim(p_product))
$$;

CREATE OR REPLACE FUNCTION public.mcp_backup_status()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH last AS (SELECT * FROM backup_runs ORDER BY ran_at DESC LIMIT 1),
       good AS (SELECT * FROM backup_runs WHERE status = 'OK' ORDER BY ran_at DESC LIMIT 1)
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM last) THEN
           jsonb_build_object('recorded', false,
             'message', 'No backup run has been recorded yet. The daily backup reports here from its next run.')
         ELSE jsonb_build_object(
           'recorded', true,
           'schedule', 'daily at 07:00 Israel time',
           'last_run_at', (SELECT ran_at FROM last),
           'last_run_status', (SELECT status FROM last),
           'last_run_details', (SELECT details FROM last),
           'last_success_at', (SELECT ran_at FROM good),
           'hours_since_last_success', (SELECT round((extract(epoch FROM (now() - ran_at)) / 3600)::numeric, 1) FROM good),
           'tables_ok', (SELECT tables_ok FROM last),
           'tables_total', (SELECT tables_total FROM last),
           'total_rows', (SELECT total_rows FROM last),
           'tables', (SELECT COALESCE(jsonb_agg(jsonb_build_object('table', t.key, 'rows', t.value) ORDER BY t.key), '[]'::jsonb)
                        FROM last, jsonb_each(last.tables) t))
         END
$$;

-- ─── write tools (the only two) ──────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mcp_add_email_optout(p_email text, p_reason text, p_token_id text, p_test_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email  text := lower(btrim(COALESCE(p_email, '')));
  v_reason text := left(btrim(COALESCE(p_reason, '')), 300);
  v_new    int;
  v_users  int := 0;
  u        record;
BEGIN
  IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR length(v_email) > 254 THEN RAISE EXCEPTION 'bad_email'; END IF;
  IF v_reason = '' THEN RAISE EXCEPTION 'reason_required'; END IF;
  IF COALESCE(p_test_only, false) AND v_email !~* '(@example\.com|\.test)$' THEN
    RAISE EXCEPTION 'test_token_test_addresses_only';
  END IF;

  INSERT INTO email_suppressions (email, reason, source, added_by)
  VALUES (v_email, v_reason, 'mcp', left(p_token_id, 80))
  ON CONFLICT (email) DO NOTHING;
  GET DIAGNOSTICS v_new = ROW_COUNT;

  FOR u IN SELECT p.id FROM profiles p WHERE lower(p.email) = v_email LOOP
    v_users := v_users + 1;
    INSERT INTO learner_email_optouts (user_id, source) VALUES (u.id, 'mcp')
    ON CONFLICT (user_id) DO NOTHING;
    IF v_new = 1 THEN
      INSERT INTO marketing_consents (user_id, granted, source, wording)
      VALUES (u.id, false, 'mcp_optout', left('הסרה מדיוור: ' || v_reason, 500));
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'email', v_email,
    'status', CASE WHEN v_new = 1 THEN 'added' ELSE 'already_opted_out' END,
    'has_portal_account', v_users > 0,
    'campaign_emails_blocked', true);
END $$;

CREATE OR REPLACE FUNCTION public.mcp_add_master_interest(p_email text, p_note text, p_token_id text, p_test_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email text := lower(btrim(COALESCE(p_email, '')));
  v_note  text := left(btrim(COALESCE(p_note, '')), 1000);
  v_user  uuid;
  v_id    bigint;
BEGIN
  IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR length(v_email) > 254 THEN RAISE EXCEPTION 'bad_email'; END IF;
  IF v_note = '' THEN RAISE EXCEPTION 'note_required'; END IF;
  IF COALESCE(p_test_only, false) AND v_email !~* '(@example\.com|\.test)$' THEN
    RAISE EXCEPTION 'test_token_test_addresses_only';
  END IF;

  SELECT p.id INTO v_user FROM profiles p WHERE lower(p.email) = v_email ORDER BY p.created_at LIMIT 1;
  INSERT INTO master_interest (email, user_id, note, source, added_by)
  VALUES (v_email, v_user, v_note, 'mcp', left(p_token_id, 80))
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'email', v_email, 'status', 'added', 'interest_id', v_id,
    'has_portal_account', v_user IS NOT NULL,
    'notes_for_this_email', (SELECT count(*) FROM master_interest mi WHERE mi.email = v_email));
END $$;

-- ─── permissions: service role only ──────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'learner_email_excluded(uuid)',
    'email_blocked_addresses()',
    'mcp_call_begin(text, text, jsonb, int)',
    'mcp_call_end(bigint, int, boolean, text)',
    'mcp_students(boolean)',
    'mcp_find_student(text, text, text, boolean)',
    'mcp_lesson_progress_summary(text, boolean)',
    'mcp_list_new_signups(timestamptz, int, boolean)',
    'mcp_list_inactive_students(int, int, int, boolean)',
    'mcp_list_email_optouts(boolean)',
    'mcp_list_master_buyers(boolean)',
    'mcp_product_access(text, text, boolean)',
    'mcp_backup_status()',
    'mcp_add_email_optout(text, text, text, boolean)',
    'mcp_add_master_interest(text, text, text, boolean)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
