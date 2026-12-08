-- 08.12.2026: tie a purchase back to where the buyer came from, and know which page
-- variant they saw.
--
-- Until now master_sales_events had views and buy-button clicks per source, but a paid
-- subscription could not be linked to any of them, so "what worked" stopped one step
-- before the money.
--
-- 1. Two new events:
--    purchase   : logged by thank-you-master.html (Cardcom redirects there after payment,
--                 in the same browser, so the same anonymous visitor id is available).
--                 Accepted only if that visitor clicked a buy button in the last 2 days,
--                 so typing the thank-you URL cannot fake a sale. One per visitor per day.
--    video_play : a testimonial video was started on /master (variant = which video).
-- 2. New column variant: which version of the page was shown (default / ad / offer / ...)
--    or, for video_play, which video.
-- 3. log_master_sales_event gets an optional 6th argument p_variant. The 5-argument
--    version is dropped so existing callers (the portal) resolve to the new one.
-- 4. admin_master_sales_stats: purchases per source, counted from purchase events.
--
-- Idempotent. Applied via the Management API query endpoint.

ALTER TABLE public.master_sales_events DROP CONSTRAINT IF EXISTS master_sales_events_event_check;
ALTER TABLE public.master_sales_events
    ADD CONSTRAINT master_sales_events_event_check
    CHECK (event IN ('view', 'checkout_click', 'purchase', 'video_play'));
ALTER TABLE public.master_sales_events ADD COLUMN IF NOT EXISTS variant text;

DROP FUNCTION IF EXISTS public.log_master_sales_event(text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.log_master_sales_event(
    p_event text, p_source text, p_visitor text, p_utm text DEFAULT NULL, p_referrer text DEFAULT NULL,
    p_variant text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid    uuid := auth.uid();
    v_source text := left(coalesce(p_source, ''), 40);
    v_vis    text := left(coalesce(p_visitor, ''), 40);
    v_utm    text := nullif(left(regexp_replace(coalesce(p_utm, ''), '[^a-zA-Z0-9_.-]', '', 'g'), 40), '');
    v_ref    text := nullif(left(regexp_replace(coalesce(p_referrer, ''), '[^a-zA-Z0-9.-]', '', 'g'), 80), '');
    v_var    text := nullif(left(coalesce(p_variant, ''), 30), '');
BEGIN
    IF p_event NOT IN ('view', 'checkout_click', 'purchase', 'video_play') THEN RETURN; END IF;
    IF v_source !~ '^[a-z0-9_]{1,40}$' THEN v_source := 'other'; END IF;
    IF v_vis !~ '^[A-Za-z0-9-]{8,40}$' THEN RETURN; END IF;
    IF v_var IS NOT NULL AND v_var !~ '^[a-z0-9_]{1,30}$' THEN v_var := 'other'; END IF;

    -- Rate limit per browser: at most 20 events in 10 minutes, and a repeat view
    -- from the same browser within 30 seconds (reload, back/forward) counts once.
    IF (SELECT count(*) FROM master_sales_events
         WHERE visitor_id = v_vis AND created_at > now() - interval '10 minutes') >= 20 THEN
        RETURN;
    END IF;
    IF p_event = 'view' AND EXISTS (
        SELECT 1 FROM master_sales_events
         WHERE visitor_id = v_vis AND event = 'view' AND created_at > now() - interval '30 seconds') THEN
        RETURN;
    END IF;
    -- A purchase counts only after a buy click from the same browser, once a day.
    IF p_event = 'purchase' THEN
        IF NOT EXISTS (SELECT 1 FROM master_sales_events
                        WHERE visitor_id = v_vis AND event = 'checkout_click'
                          AND created_at > now() - interval '2 days') THEN
            RETURN;
        END IF;
        IF EXISTS (SELECT 1 FROM master_sales_events
                    WHERE visitor_id = v_vis AND event = 'purchase'
                      AND created_at > now() - interval '1 day') THEN
            RETURN;
        END IF;
    END IF;
    -- One play per video per browser per hour.
    IF p_event = 'video_play' AND EXISTS (
        SELECT 1 FROM master_sales_events
         WHERE visitor_id = v_vis AND event = 'video_play' AND variant IS NOT DISTINCT FROM v_var
           AND created_at > now() - interval '1 hour') THEN
        RETURN;
    END IF;
    -- Global ceiling against a flood that rotates visitor ids.
    IF (SELECT count(*) FROM master_sales_events WHERE created_at > now() - interval '1 minute') >= 300 THEN
        RETURN;
    END IF;

    INSERT INTO master_sales_events (event, source, is_member, user_id, visitor_id, utm_source, referrer, variant)
    VALUES (p_event, v_source, v_uid IS NOT NULL, v_uid, v_vis, v_utm, v_ref, v_var);
END;
$$;

REVOKE ALL ON FUNCTION public.log_master_sales_event(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.log_master_sales_event(text, text, text, text, text, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_master_sales_stats()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_out jsonb;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin') THEN
        RAISE EXCEPTION 'admin only' USING ERRCODE = '42501';
    END IF;

    WITH win(days) AS (VALUES (7), (30)),
    ev AS (
        SELECT e.*, coalesce(e.user_id::text, e.visitor_id) AS who
        FROM master_sales_events e
        WHERE e.created_at > now() - interval '30 days'
          -- the QA test student and admins are not real traffic
          AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = e.user_id
                          AND (p.role = 'admin' OR p.email ILIKE '%@beit-hametaplim.test'))
    ),
    totals AS (
        SELECT w.days,
            count(*) FILTER (WHERE ev.event = 'view')                                  AS views,
            count(DISTINCT ev.who) FILTER (WHERE ev.event = 'view')                    AS viewers,
            count(DISTINCT ev.who) FILTER (WHERE ev.event = 'view' AND ev.is_member)   AS member_viewers,
            count(DISTINCT ev.who) FILTER (WHERE ev.event = 'view' AND NOT ev.is_member) AS guest_viewers,
            count(*) FILTER (WHERE ev.event = 'checkout_click')                        AS clicks,
            count(DISTINCT ev.who) FILTER (WHERE ev.event = 'checkout_click')          AS clickers,
            count(DISTINCT ev.who) FILTER (WHERE ev.event = 'purchase')                AS tracked_purchases
        FROM win w
        LEFT JOIN ev ON ev.created_at > now() - make_interval(days => w.days)
        GROUP BY w.days
    ),
    buys AS (
        SELECT w.days, count(s.id) AS purchases
        FROM win w
        LEFT JOIN subscriptions s ON s.plan = 'master_course'
             AND s.created_at > now() - make_interval(days => w.days)
        GROUP BY w.days
    ),
    by_source AS (
        SELECT ev.source,
            count(*) FILTER (WHERE ev.event = 'view' AND ev.created_at > now() - interval '7 days') AS views_7,
            count(*) FILTER (WHERE ev.event = 'view')                                               AS views_30,
            count(*) FILTER (WHERE ev.event = 'checkout_click')                                     AS clicks_30,
            count(*) FILTER (WHERE ev.event = 'purchase')                                           AS purchases_30
        FROM ev GROUP BY ev.source
    )
    SELECT jsonb_build_object(
        'windows', (SELECT jsonb_agg(jsonb_build_object(
                        'days', t.days, 'views', t.views, 'viewers', t.viewers,
                        'member_viewers', t.member_viewers, 'guest_viewers', t.guest_viewers,
                        'clicks', t.clicks, 'clickers', t.clickers, 'purchases', b.purchases,
                        'tracked_purchases', t.tracked_purchases)
                        ORDER BY t.days)
                    FROM totals t JOIN buys b USING (days)),
        'sources', coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.views_30 DESC) FROM by_source s), '[]'::jsonb),
        'first_event_at', (SELECT min(created_at) FROM master_sales_events)
    ) INTO v_out;
    RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_master_sales_stats() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_master_sales_stats() TO authenticated;

NOTIFY pgrst, 'reload schema';
