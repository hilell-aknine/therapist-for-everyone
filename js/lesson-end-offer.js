// ============================================================================
// LessonEndOffer — the small card under the video when a practitioner lesson is done
// ============================================================================
// Hillel, 12.12.2026: "at the end of every lesson something should appear, so we learn
// what works". Decided with him the same day:
//   * Three card types. Out of every 3 cards a learner sees, 2 are "money" cards that
//     alternate (master sales page / invite a friend with the personal referral link)
//     and 1 is a "portal update" card about a live feature the learner may not know.
//   * Paid customers (paid_customer role, or a bought product) get NO card and are not
//     part of the experiment at all (no control rows either). Admins always see a card.
//   * ~10% of learners are a holdout: they never see the card. At the exact moment the
//     card would have rendered, a control row is logged instead, so the two groups are
//     measured at the same point and with the same exclusions.
//
// The card is NOT a modal. It sits under the video, the player bar (הבא / הקודם) stays
// usable, one tap on X closes it. It waits until the video is no longer playing and no
// other popup/modal is on screen, so it never stacks on top of one.
//
// Tracking goes through the existing popup_events path (PopupManager.track):
//   popup_id 'lesson_end_offer'          shown / clicked / dismissed
//   popup_id 'lesson_end_offer_control'  shown = "holdout moment, card withheld"
//   lesson_identifier = the lesson's video id
//   variant = "t=<master|referral|update>;u=<feature>;s=<early|mid|late>;p=<pos>;h=<0|1>[;x=1]"
// p = the learner's position = distinct completed practitioner lessons (iron rule 5).
// No migration is needed: popup_events.variant is free text and already admin-readable.
// ============================================================================
(function () {
    'use strict';

    var POPUP_ID = 'lesson_end_offer';
    var CONTROL_ID = 'lesson_end_offer_control';
    var HOLDOUT_PCT = 10;
    var MEMO_KEY = 'leo_memo_v1';          // per user: { lessonId: variantString }
    var LAST_UPDATE_KEY = 'leo_last_update_v1';
    var MAX_WAIT_MS = 25 * 60 * 1000;      // completion fires at 80% of playback
    var POLL_MS = 700;

    // ---------- pure helpers (also used by tests) ----------
    function fnv1a(str) {
        var h = 0x811c9dc5;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
        }
        return h >>> 0;
    }
    function isHoldout(uid) {
        if (!uid) return false;
        return fnv1a(String(uid).toLowerCase() + '|leo-holdout') % 100 < HOLDOUT_PCT;
    }
    function stageOf(pos) {
        if (pos <= 10) return 'early';
        if (pos <= 30) return 'mid';
        return 'late';
    }
    // Slot in the 3-card cycle. Position grows by exactly one with every fresh
    // completion, so two consecutive cards can never be of the same type.
    function slotFor(uid, pos) {
        var k = pos + (fnv1a(String(uid).toLowerCase() + '|leo-rot') % 3);
        var slot = k % 3;
        return { k: k, type: slot === 0 ? 'update' : (slot === 1 ? 'master' : 'referral') };
    }
    // Update features, ordered: never used first, then the rest. Index rotates with the
    // cycle number so the same feature does not come twice in a row.
    function pickUpdate(k, features, lastUpdate) {
        var avail = features.filter(function (f) { return f.available; });
        if (!avail.length) return null;
        var fresh = avail.filter(function (f) { return !f.used; });
        var rest = avail.filter(function (f) { return f.used; });
        // Two or more never-used features: rotate among those only. Fewer: rotate over
        // all of them (the unused one first), so it still never repeats back to back.
        var list = fresh.length >= 2 ? fresh : fresh.concat(rest);
        var i = Math.floor(k / 3) % list.length;
        if (list.length > 1 && list[i].id === lastUpdate) i = (i + 1) % list.length;
        return list[i].id;
    }
    function encodeVariant(o) {
        return 't=' + o.type + ';u=' + (o.sub || '') + ';s=' + o.stage + ';p=' + o.pos + ';h=' + (o.holdout ? 1 : 0) + (o.swapped ? ';x=1' : '');
    }
    function decodeVariant(s) {
        var out = {};
        String(s || '').split(';').forEach(function (kv) {
            var i = kv.indexOf('=');
            if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
        });
        return out;
    }

    // ---------- small storage helpers ----------
    function loadMemo(uid) {
        try { return (JSON.parse(localStorage.getItem(MEMO_KEY)) || {})[uid] || {}; } catch (e) { return {}; }
    }
    function saveMemo(uid, lessonId, v) {
        try {
            var all = JSON.parse(localStorage.getItem(MEMO_KEY)) || {};
            all[uid] = all[uid] || {};
            all[uid][lessonId] = v;
            localStorage.setItem(MEMO_KEY, JSON.stringify(all));
        } catch (e) { /* storage full or blocked: the choice is still deterministic */ }
    }

    // ---------- tracking ----------
    var testLog = [];
    function track(ctx, popupId, eventType, variant) {
        if (ctx.noNetwork) { testLog.push({ popup_id: popupId, event_type: eventType, variant: variant, lesson: ctx.lessonId }); return; }
        try {
            if (window.PopupManager && window.PopupManager.track) {
                window.PopupManager.track(popupId, eventType, { variant: variant, lesson: ctx.lessonId });
            }
        } catch (e) { /* telemetry never breaks the page */ }
    }

    // ---------- copy (Ram speaks on money cards; plain portal voice on updates) ----------
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function cardContent(choice, ctx) {
        var t = choice.type, u = choice.sub;
        if (t === 'master') return {
            who: 'רם אלוס', icon: 'fa-solid fa-feather-pointed',
            title: 'רוצה להמשיך איתי צעד אחד הלאה?',
            text: 'מה שלמדת כאן הוא הבסיס. בהכשרה המלאה יש 10 מפגשים מוקלטים, 6 חוברות עבודה, ואפשרות למבחן הסמכה ותעודה. אפשר לשלם בעד 4 תשלומים.',
            actions: [{ id: 'open', label: 'לכל הפרטים על ההכשרה', primary: true }]
        };
        if (t === 'referral') return {
            who: 'רם אלוס', icon: 'fa-solid fa-heart',
            title: 'יש מישהו שהיה נהנה מזה?',
            text: 'הקורס הזה פתוח בחינם. אפשר לשלוח לחבר או לחברה את הקישור האישי שלך, וכשהם נרשמים זה נרשם על שמך בתוכנית השותפים.',
            actions: [{ id: 'wa', label: 'לשלוח בוואטסאפ', primary: true, icon: 'fa-brands fa-whatsapp' },
                      { id: 'copy', label: 'להעתיק קישור', icon: 'fa-regular fa-copy' }]
        };
        var U = {
            sim: { icon: 'fa-solid fa-comments', title: 'לשיעור הזה יש תרגול מול מטופל',
                   text: 'במעבדת האימון מחכה לך שיחה קצרה עם מטופל מדומה על מה שלמדת עכשיו. כ-5 דקות, ומשוב בסוף.',
                   label: 'להתחיל לתרגל' },
            ai:  { icon: 'fa-solid fa-robot', title: 'נשארה לך שאלה על השיעור?',
                   text: 'מתחת לסרטון יש עוזר אישי שמכיר את השיעור הזה. אפשר לשאול אותו כל דבר שלא היה ברור.',
                   label: 'לשאול את העוזר' },
            game:{ icon: 'fa-solid fa-gamepad', title: 'יש גם משחק תרגול',
                   text: 'תרגילים קצרים על השיעורים, עם נקודות ורמות. מתאים לחזרה של כמה דקות.',
                   label: 'לפתוח את המשחק' },
            buddy:{ icon: 'fa-solid fa-user-group', title: 'ללמוד יחד עם עוד מישהו מהקורס?',
                   text: 'אפשר להתחבר ללומד או ללומדת שנמצאים בערך באותו מקום בקורס. מספר הטלפון נחשף רק אם שניכם מסכימים.',
                   label: 'לפרטים' },
            feed:{ icon: 'fa-solid fa-bolt', title: 'אין זמן לשיעור שלם?',
                   text: 'יש קטעים של שתי דקות מתוך השיעורים, לימים שבהם יש רק רגע.',
                   label: 'לקטעים הקצרים' }
        }[u];
        return { who: 'חדש בפורטל', icon: U.icon, title: U.title, text: U.text,
                 actions: [{ id: 'open', label: U.label, primary: true }] };
    }

    // ---------- rendering ----------
    var current = null;   // { el, ctx, choice, variant, shownLogged, done }

    function removeCard() {
        if (current && current.el && current.el.parentNode) current.el.parentNode.removeChild(current.el);
        if (current && current.io) { try { current.io.disconnect(); } catch (e) {} }
        current = null;
    }

    function render(ctx, choice, variant) {
        removeCard();
        var host = ctx.host;
        if (!host) return;
        var c = cardContent(choice, ctx);
        var el = document.createElement('section');
        el.className = 'leo-card leo-card--' + choice.type;
        el.setAttribute('aria-label', c.title);
        el.setAttribute('data-variant', variant);
        el.innerHTML =
            '<button type="button" class="leo-card__x" aria-label="סגירה"><i class="fa-solid fa-xmark"></i></button>' +
            '<div class="leo-card__icon" aria-hidden="true"><i class="' + esc(c.icon) + '"></i></div>' +
            '<div class="leo-card__body">' +
              '<div class="leo-card__who">' + esc(c.who) + '</div>' +
              '<h3 class="leo-card__t">' + esc(c.title) + '</h3>' +
              '<p class="leo-card__p">' + esc(c.text) + '</p>' +
              '<div class="leo-card__actions">' + c.actions.map(function (a) {
                  return '<button type="button" class="leo-card__btn' + (a.primary ? ' is-primary' : '') + '" data-act="' + a.id + '">' +
                      (a.icon ? '<i class="' + esc(a.icon) + '" aria-hidden="true"></i>' : '') + '<span>' + esc(a.label) + '</span></button>';
              }).join('') + '</div>' +
              '<div class="leo-card__note" role="status" aria-live="polite"></div>' +
            '</div>';
        host.parentNode.insertBefore(el, host.nextSibling);
        var state = current = { el: el, ctx: ctx, choice: choice, variant: variant, shownLogged: false, done: false };

        function logShown() {
            if (state.shownLogged) return;
            state.shownLogged = true;
            track(ctx, POPUP_ID, 'shown', variant);
        }
        // "shown" means the learner could see it: logged when half of it is on screen.
        if ('IntersectionObserver' in window) {
            state.io = new IntersectionObserver(function (entries) {
                entries.forEach(function (en) { if (en.isIntersecting) { logShown(); state.io.disconnect(); } });
            }, { threshold: 0.5 });
            state.io.observe(el);
        } else { logShown(); }

        el.querySelector('.leo-card__x').addEventListener('click', function () {
            if (!state.done) { logShown(); state.done = true; track(ctx, POPUP_ID, 'dismissed', variant); }
            el.classList.add('is-out');
            setTimeout(function () { if (current === state) removeCard(); }, 220);
        });
        Array.prototype.forEach.call(el.querySelectorAll('[data-act]'), function (b) {
            b.addEventListener('click', function () { act(state, b.getAttribute('data-act')); });
        });
        requestAnimationFrame(function () { el.classList.add('is-in'); });
    }

    function act(state, action) {
        var ctx = state.ctx, choice = state.choice;
        if (!state.done) { state.done = true; track(ctx, POPUP_ID, 'clicked', state.variant); }
        var note = state.el.querySelector('.leo-card__note');
        if (choice.type === 'master') {
            var src = 'lesson_end_master_' + (choice.stage || 'x');
            if (typeof ctx.openMaster === 'function') ctx.openMaster(src);
            else window.open('/master?from=' + src, '_blank', 'noopener');
            return;
        }
        if (choice.type === 'referral') {
            var link = ctx.referralLink || (location.origin + '/');
            if (action === 'wa') {
                var msg = 'היי, אני לומד/ת עכשיו קורס חינמי של רם אלוס בבית המטפלים, וחשבתי שזה יכול לעניין אותך: ' + link;
                var w = window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
                if (w) { try { w.opener = null; } catch (e) {} }
            } else {
                var ok = function () { if (note) note.textContent = 'הקישור הועתק. אפשר להדביק אותו בכל מקום.'; };
                try {
                    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(ok, function () { if (note) note.textContent = link; });
                    else if (note) note.textContent = link;
                } catch (e) { if (note) note.textContent = link; }
            }
            return;
        }
        // Remember that this learner opened the feature, so later update cards lead with others.
        try { localStorage.setItem('leo_used_' + choice.sub, '1'); } catch (e) {}
        if (typeof ctx.openUpdate === 'function') ctx.openUpdate(choice.sub);
    }

    // ---------- decision ----------
    function decide(ctx) {
        var memo = loadMemo(ctx.uid);
        var stored = memo[ctx.lessonId];
        if (stored) {
            var d = decodeVariant(stored);
            return { type: d.t, sub: d.u || '', stage: d.s, pos: +d.p, holdout: d.h === '1', swapped: d.x === '1', variant: stored };
        }
        var pos = ctx.position, stage = stageOf(pos);
        var holdout = !ctx.isAdmin && isHoldout(ctx.uid);
        var s = slotFor(ctx.uid, pos);
        var type = s.type, sub = '', swapped = false;
        if (ctx.forceType) type = ctx.forceType;
        // The same Master pitch must not come twice in one moment: when a Master popup
        // (training_cta / engaged_master_offer / master_welcome_pitch) was shown at this
        // completion, the Master card becomes an update card. Flagged with x=1.
        if (type === 'master' && ctx.masterPopupNow) { type = 'update'; swapped = true; }
        if (type === 'update') {
            var last = null;
            try { last = localStorage.getItem(LAST_UPDATE_KEY + ':' + ctx.uid); } catch (e) {}
            sub = ctx.forceSub || pickUpdate(s.k, ctx.features || [], last);
            if (!sub) { type = 'referral'; swapped = true; }   // nothing live to tell about
        }
        var out = { type: type, sub: sub, stage: stage, pos: pos, holdout: holdout, swapped: swapped };
        out.variant = encodeVariant(out);
        return out;
    }

    // ---------- entry point, called by the page on a FRESH practitioner completion ----------
    // ctx: { uid, isAdmin, isPaid, roleKnown, lessonId, position, host, features[],
    //        isPlaying(), stillHere(), busy(), masterPopupNow(), referralLink,
    //        openMaster(src), openUpdate(sub), noNetwork, forceType, forceSub, forceHoldout }
    var pendingTimer = null;
    function complete(ctx) {
        try {
            if (!ctx || !ctx.uid || !ctx.lessonId || !ctx.host) return;
            if (!ctx.roleKnown) return;                 // fail closed: unknown role, no card
            if (ctx.isPaid && !ctx.isAdmin) return;     // buyers are outside the experiment
            if (!(ctx.position >= 1)) return;
            if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
            var started = Date.now();
            var tick = function () {
                pendingTimer = null;
                try {
                    if (ctx.stillHere && !ctx.stillHere()) return;     // learner moved on: no card, no control row
                    var busy = (ctx.isPlaying && ctx.isPlaying()) || (ctx.busy && ctx.busy());
                    if (busy) {
                        if (Date.now() - started < MAX_WAIT_MS) pendingTimer = setTimeout(tick, POLL_MS);
                        return;
                    }
                    var masterNow = !!(ctx.masterPopupNow && ctx.masterPopupNow(started));
                    var choice = decide({
                        uid: ctx.uid, isAdmin: ctx.isAdmin, lessonId: ctx.lessonId, position: ctx.position,
                        features: typeof ctx.features === 'function' ? ctx.features() : ctx.features,
                        masterPopupNow: masterNow, forceType: ctx.forceType, forceSub: ctx.forceSub
                    });
                    if (ctx.forceHoldout != null) { choice.holdout = !!ctx.forceHoldout; choice.variant = encodeVariant(choice); }
                    var memo = loadMemo(ctx.uid);
                    var already = !!memo[ctx.lessonId];
                    saveMemo(ctx.uid, ctx.lessonId, choice.variant);
                    if (choice.type === 'update') {
                        try { localStorage.setItem(LAST_UPDATE_KEY + ':' + ctx.uid, choice.sub); } catch (e) {}
                    }
                    if (choice.holdout) {
                        if (!already) track(ctx, CONTROL_ID, 'shown', choice.variant);
                        return;
                    }
                    if (choice.type === 'referral' && !ctx.referralLink) return;
                    render(ctx, choice, choice.variant);
                } catch (e) { /* never break the lesson page */ }
            };
            // 2.5 s: lets this completion's own popups (milestone, quiz, training_cta,
            // share toast at 2 s) claim the screen first, so the card waits behind them.
            pendingTimer = setTimeout(tick, ctx.firstDelayMs != null ? ctx.firstDelayMs : 2500);
        } catch (e) { /* silent */ }
    }

    // Leaving the lesson removes the card (and cancels a card still waiting).
    function leave() {
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
        removeCard();
    }

    window.LessonEndOffer = {
        complete: complete,
        leave: leave,
        // exposed for the admin report and the tests
        _: { fnv1a: fnv1a, isHoldout: isHoldout, stageOf: stageOf, slotFor: slotFor, pickUpdate: pickUpdate,
             encodeVariant: encodeVariant, decodeVariant: decodeVariant, decide: decide, testLog: testLog,
             POPUP_ID: POPUP_ID, CONTROL_ID: CONTROL_ID, HOLDOUT_PCT: HOLDOUT_PCT }
    };
})();
