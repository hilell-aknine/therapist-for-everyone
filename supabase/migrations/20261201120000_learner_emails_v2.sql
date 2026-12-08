-- ============================================================================
-- Learner emails v2 (built 2026-12-01)
--
-- Three SERVICE emails written in Ram's voice (copy: content-private/email-bank,
-- ids n1 / s1 / w1). Sent from the verified domain through Resend, Gmail fallback.
--
--   'welcome'     (n1) → once, 20 min - 3 days after signup, only signups after
--                        welcome_since (stamped when the switch is first turned on)
--   'not_started' (s1) → once, account ≥ 7 days old, 0 completed lessons, ANY signup
--                        date. This deliberately includes the existing never-started
--                        backlog; the daily cap spreads it out.
--   'inactive'    (w1) → once, ≥ 1 completed lesson and last activity 15-45 days ago
--
-- Each user gets each kind at most once (UNIQUE user_id+kind, unchanged).
-- At most ONE email per person per Israel day. When a person qualifies for two kinds
-- at once: welcome > not_started > inactive.
-- Excluded: opted out, paid (master) customers, admins, no / test email.
--
-- Still ships OFF: this migration does not touch learner_email_settings.enabled.
-- This repo is PUBLIC. No keys here.
-- ============================================================================

-- ─── kinds ───────────────────────────────────────────────────────────────────
ALTER TABLE public.learner_emails DROP CONSTRAINT IF EXISTS learner_emails_kind_check;
ALTER TABLE public.learner_emails ADD CONSTRAINT learner_emails_kind_check
  CHECK (kind IN ('welcome','not_started','inactive'));

-- ─── settings: inactive window 15-45 days ────────────────────────────────────
ALTER TABLE public.learner_email_settings ALTER COLUMN inactive_min_days SET DEFAULT 15;
ALTER TABLE public.learner_email_settings ALTER COLUMN inactive_max_days SET DEFAULT 45;
ALTER TABLE public.learner_email_settings ADD COLUMN IF NOT EXISTS not_started_min_days int NOT NULL DEFAULT 7;
UPDATE public.learner_email_settings SET inactive_min_days = 15, inactive_max_days = 45 WHERE id;

-- ─── helpers ─────────────────────────────────────────────────────────────────
-- Distinct completed lessons (course_progress is unique on user_id+video_id, but the
-- 'last_watched%' bookkeeping rows are not lessons).
CREATE OR REPLACE FUNCTION public.learner_lessons_done(p_user uuid)
RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(DISTINCT c.video_id)::int
    FROM public.course_progress c
   WHERE c.user_id = p_user AND c.completed AND c.video_id NOT LIKE 'last_watched%'
$$;

CREATE OR REPLACE FUNCTION public.learner_last_activity(p_user uuid)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(
    (SELECT max(c.updated_at) FROM public.course_progress c WHERE c.user_id = p_user),
    (SELECT max(v.last_at)    FROM public.portal_visits  v WHERE v.user_id = p_user))
$$;

-- Excluded from every learner email. v2: paid customers (master buyers) and admins
-- are out; only free learners ('student_lead','student') are mailed.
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

-- Is this person already "busy" today: a pending row in the queue, or an email sent
-- today (Israel day)? Keeps it to one email per person per day.
CREATE OR REPLACE FUNCTION public.learner_email_busy(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.learner_emails e
     WHERE e.user_id = p_user
       AND (e.status = 'pending'
            OR (e.status = 'sent'
                AND (e.sent_at AT TIME ZONE 'Asia/Jerusalem')::date = (now() AT TIME ZONE 'Asia/Jerusalem')::date)))
$$;

-- ─── enqueue ─────────────────────────────────────────────────────────────────
-- Runs the kinds in priority order; each later kind skips people who are already
-- queued or mailed today, so a person never gets two in one day.
CREATE OR REPLACE FUNCTION public.learner_emails_enqueue()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.learner_email_settings;
  n_welcome int := 0;
  n_not_started int := 0;
  n_inactive int := 0;
BEGIN
  SELECT * INTO s FROM public.learner_email_settings WHERE id;
  IF NOT s.enabled OR s.welcome_since IS NULL THEN
    RETURN jsonb_build_object('enqueued', 0, 'reason', 'disabled');
  END IF;

  -- 1. welcome (n1)
  INSERT INTO public.learner_emails (user_id, kind)
  SELECT p.id, 'welcome'
    FROM public.profiles p
   WHERE p.created_at >= s.welcome_since
     AND p.created_at <= now() - interval '20 minutes'
     AND p.created_at >= now() - interval '3 days'
     AND NOT public.learner_email_excluded(p.id)
     AND NOT public.learner_email_busy(p.id)
  ON CONFLICT (user_id, kind) DO NOTHING;
  GET DIAGNOSTICS n_welcome = ROW_COUNT;

  -- 2. not_started (s1): ≥ 7 days, zero completed lessons, any signup date
  INSERT INTO public.learner_emails (user_id, kind)
  SELECT p.id, 'not_started'
    FROM public.profiles p
   WHERE p.role IN ('student_lead','student')
     AND p.created_at <= now() - make_interval(days => s.not_started_min_days)
     AND public.learner_lessons_done(p.id) = 0
     AND NOT public.learner_email_excluded(p.id)
     AND NOT public.learner_email_busy(p.id)
  ON CONFLICT (user_id, kind) DO NOTHING;
  GET DIAGNOSTICS n_not_started = ROW_COUNT;

  -- 3. inactive (w1): ≥ 1 completed lesson, last activity 15-45 days ago
  INSERT INTO public.learner_emails (user_id, kind)
  SELECT a.id, 'inactive'
    FROM (
      SELECT p.id, public.learner_last_activity(p.id) AS last_act
        FROM public.profiles p
       WHERE p.role IN ('student_lead','student')
         AND public.learner_lessons_done(p.id) >= 1
    ) a
   WHERE a.last_act <= now() - make_interval(days => s.inactive_min_days)
     AND a.last_act >= now() - make_interval(days => s.inactive_max_days)
     AND NOT public.learner_email_excluded(a.id)
     AND NOT public.learner_email_busy(a.id)
  ON CONFLICT (user_id, kind) DO NOTHING;
  GET DIAGNOSTICS n_inactive = ROW_COUNT;

  RETURN jsonb_build_object('welcome', n_welcome, 'not_started', n_not_started, 'inactive', n_inactive);
END $$;

-- ─── batch for the sender ────────────────────────────────────────────────────
-- Return type changes (questionnaire fields for the copy), so drop + recreate.
-- Order across the queue: welcome (time-sensitive), then inactive (its 15-45 day
-- window is time-sensitive), then the not_started backlog, oldest first.
-- At most one row per person per call, and nobody who already got an email today.
-- `still_relevant` = false → the sender marks the row skipped:
--   excluded / opted out since; not_started who completed a lesson meanwhile;
--   inactive who came back, or whose quiet spell passed the max window while queued.
DROP FUNCTION IF EXISTS public.learner_emails_batch(int);
CREATE FUNCTION public.learner_emails_batch(p_limit int)
RETURNS TABLE (id uuid, user_id uuid, kind text, attempts int, email text,
               full_name text, gender text, why_nlp text, digital_challenge text,
               study_time text, lessons_done int, still_relevant boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.learner_email_settings;
  sent_today int;
  room int;
BEGIN
  SELECT * INTO s FROM public.learner_email_settings WHERE learner_email_settings.id;
  SELECT count(*) INTO sent_today FROM public.learner_emails e
   WHERE e.status = 'sent'
     AND (e.sent_at AT TIME ZONE 'Asia/Jerusalem')::date = (now() AT TIME ZONE 'Asia/Jerusalem')::date;
  room := GREATEST(0, LEAST(p_limit, s.daily_cap - sent_today));
  IF room = 0 THEN RETURN; END IF;

  RETURN QUERY
  WITH cand AS (
    SELECT DISTINCT ON (e.user_id) e.*,
           CASE e.kind WHEN 'welcome' THEN 1 WHEN 'inactive' THEN 2 ELSE 3 END AS prio
      FROM public.learner_emails e
     WHERE e.status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM public.learner_emails t
                        WHERE t.user_id = e.user_id AND t.status = 'sent'
                          AND (t.sent_at AT TIME ZONE 'Asia/Jerusalem')::date = (now() AT TIME ZONE 'Asia/Jerusalem')::date)
     ORDER BY e.user_id,
              CASE e.kind WHEN 'welcome' THEN 1 WHEN 'not_started' THEN 2 ELSE 3 END,
              e.created_at
  )
  SELECT c.id, c.user_id, c.kind, c.attempts, p.email, p.full_name,
         q.gender, q.why_nlp, q.digital_challenge, q.study_time,
         public.learner_lessons_done(c.user_id),
         CASE
           WHEN public.learner_email_excluded(c.user_id) THEN false
           WHEN c.kind = 'not_started' THEN public.learner_lessons_done(c.user_id) = 0
           WHEN c.kind = 'inactive' THEN
             public.learner_last_activity(c.user_id) BETWEEN now() - make_interval(days => s.inactive_max_days)
                                                         AND now() - make_interval(days => s.inactive_min_days)
           ELSE true
         END
    FROM cand c
    JOIN public.profiles p ON p.id = c.user_id
    LEFT JOIN LATERAL (
      SELECT pq.gender, pq.why_nlp, pq.digital_challenge, pq.study_time
        FROM public.portal_questionnaires pq
       WHERE pq.user_id = c.user_id
       ORDER BY pq.created_at DESC NULLS LAST LIMIT 1) q ON true
   ORDER BY c.prio, c.created_at
   LIMIT room;
END $$;

REVOKE ALL ON FUNCTION public.learner_lessons_done(uuid)    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.learner_last_activity(uuid)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.learner_email_busy(uuid)      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.learner_email_excluded(uuid)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.learner_emails_enqueue()      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.learner_emails_batch(int)     FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.learner_lessons_done(uuid)   TO service_role;
GRANT EXECUTE ON FUNCTION public.learner_last_activity(uuid)  TO service_role;
GRANT EXECUTE ON FUNCTION public.learner_email_busy(uuid)     TO service_role;
GRANT EXECUTE ON FUNCTION public.learner_email_excluded(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.learner_emails_enqueue()     TO service_role;
GRANT EXECUTE ON FUNCTION public.learner_emails_batch(int)    TO service_role;
