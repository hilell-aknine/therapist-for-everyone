-- ============================================================================
-- Learner emails: one-off "ללמוד עם חבר" broadcast (built 2026-12-05)
--
-- New kind 'buddy', signed by Hillel from the Beit HaMetaplim team (Hillel's
-- decision 05.12.2026). One email per learner, ever (UNIQUE user_id+kind).
-- The copy has four variants, chosen when the row is queued:
--   'a'  = 3+ lessons, active in the last 45 days   → join the buddy screen
--   'b'  = 3+ lessons, quiet for 45+ days            → come back, not alone this time
--   'c1' = 1-2 lessons                               → K lessons left until it opens
--   'c0' = no lesson yet                             → start lesson 1, opens after 3
-- Sent in that order (a, b, c1, c0), inside the existing daily cap and the existing
-- one-email-per-person-per-day rule.
--
-- Its own switch: buddy_enabled. Turning it on does NOT turn on welcome /
-- not_started / inactive (those stay behind `enabled`). Ships OFF, queues nothing:
-- the queue is filled only by an explicit `select learner_emails_buddy_enqueue();`.
-- This repo is PUBLIC. No keys here.
-- ============================================================================

ALTER TABLE public.learner_emails DROP CONSTRAINT IF EXISTS learner_emails_kind_check;
ALTER TABLE public.learner_emails ADD CONSTRAINT learner_emails_kind_check
  CHECK (kind IN ('welcome','not_started','inactive','buddy'));

ALTER TABLE public.learner_emails ADD COLUMN IF NOT EXISTS variant text;
ALTER TABLE public.learner_email_settings ADD COLUMN IF NOT EXISTS buddy_enabled boolean NOT NULL DEFAULT false;

-- ─── enqueue (manual, once) ──────────────────────────────────────────────────
-- Everyone who can receive learner email, except people already in the buddy pool.
CREATE OR REPLACE FUNCTION public.learner_emails_buddy_enqueue()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r jsonb;
BEGIN
  WITH ppl AS (
    SELECT p.id,
           public.learner_lessons_done(p.id)  AS n,
           public.learner_last_activity(p.id) AS last_at
      FROM public.profiles p
     WHERE p.role IN ('student_lead','student')
       AND NOT public.learner_email_excluded(p.id)
       AND NOT EXISTS (SELECT 1 FROM public.study_buddy_prefs b
                        WHERE b.user_id = p.id AND b.opted_in)
  ), ins AS (
    INSERT INTO public.learner_emails (user_id, kind, variant)
    SELECT id, 'buddy',
           CASE WHEN n >= 3 AND last_at >= now() - interval '45 days' THEN 'a'
                WHEN n >= 3 THEN 'b'
                WHEN n >= 1 THEN 'c1'
                ELSE 'c0' END
      FROM ppl
    ON CONFLICT (user_id, kind) DO NOTHING
    RETURNING variant
  )
  SELECT coalesce(jsonb_object_agg(variant, cnt), '{}'::jsonb) INTO r
    FROM (SELECT variant, count(*) cnt FROM ins GROUP BY variant) x;
  RETURN r;
END $$;

-- ─── batch: + variant, + optional kind filter ────────────────────────────────
-- p_kinds NULL = every kind (the normal run). The sender passes {buddy} when only
-- buddy_enabled is on, so the other kinds never go out by accident.
DROP FUNCTION IF EXISTS public.learner_emails_batch(int);
DROP FUNCTION IF EXISTS public.learner_emails_batch(int, text[]);
CREATE FUNCTION public.learner_emails_batch(p_limit int, p_kinds text[] DEFAULT NULL)
RETURNS TABLE (id uuid, user_id uuid, kind text, attempts int, email text,
               full_name text, gender text, why_nlp text, digital_challenge text,
               study_time text, lessons_done int, still_relevant boolean, variant text)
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
           CASE e.kind WHEN 'welcome' THEN 1 WHEN 'inactive' THEN 2
                       WHEN 'not_started' THEN 3 ELSE 4 END AS prio,
           CASE e.variant WHEN 'a' THEN 1 WHEN 'b' THEN 2 WHEN 'c1' THEN 3 ELSE 4 END AS vrank
      FROM public.learner_emails e
     WHERE e.status = 'pending'
       AND (p_kinds IS NULL OR e.kind = ANY (p_kinds))
       AND NOT EXISTS (SELECT 1 FROM public.learner_emails t
                        WHERE t.user_id = e.user_id AND t.status = 'sent'
                          AND (t.sent_at AT TIME ZONE 'Asia/Jerusalem')::date = (now() AT TIME ZONE 'Asia/Jerusalem')::date)
     ORDER BY e.user_id,
              CASE e.kind WHEN 'welcome' THEN 1 WHEN 'not_started' THEN 2
                          WHEN 'inactive' THEN 3 ELSE 4 END,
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
           -- joined the buddy pool on their own while queued → nothing to invite to
           WHEN c.kind = 'buddy' THEN NOT EXISTS (SELECT 1 FROM public.study_buddy_prefs b
                                                   WHERE b.user_id = c.user_id AND b.opted_in)
           ELSE true
         END,
         c.variant
    FROM cand c
    JOIN public.profiles p ON p.id = c.user_id
    LEFT JOIN LATERAL (
      SELECT pq.gender, pq.why_nlp, pq.digital_challenge, pq.study_time
        FROM public.portal_questionnaires pq
       WHERE pq.user_id = c.user_id
       ORDER BY pq.created_at DESC NULLS LAST LIMIT 1) q ON true
   ORDER BY c.prio, c.vrank, c.created_at
   LIMIT room;
END $$;

REVOKE ALL ON FUNCTION public.learner_emails_buddy_enqueue()       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.learner_emails_batch(int, text[])    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.learner_emails_buddy_enqueue()    TO service_role;
GRANT EXECUTE ON FUNCTION public.learner_emails_batch(int, text[]) TO service_role;
