// admin-lesson-offers.js — report for the lesson-end card (js/lesson-end-offer.js, 12.12.2026)
// ============================================================================
// Per card type (master / referral / update) x stage (early 1-10, mid 11-30, late 31-51):
// moments shown, click rate, dismiss rate, and "continued within 7 days" (another
// practitioner lesson completed within 7 days of the card), next to the holdout group
// measured at the same moment (popup_id 'lesson_end_offer_control').
//
// Real counts: every query is paginated (iron rule 4: course_progress is far over 1000
// rows and an unpaginated aggregate silently samples 1000). One moment = one learner +
// one lesson (the first 'shown' / control row); repeats are ignored. Admin rows are
// excluded (admins see the card for testing). Paid buyers never get a card or a control
// row, so they are not in either group.
// ============================================================================

const LEO_POPUP_ID = 'lesson_end_offer';
const LEO_CONTROL_ID = 'lesson_end_offer_control';
const LEO_TYPES = [['master', 'דף המאסטר'], ['referral', 'הזמנת חבר'], ['update', 'עדכון מהפורטל']];
const LEO_STAGES = [['early', 'שיעורים 1-10'], ['mid', 'שיעורים 11-30'], ['late', 'שיעורים 31-51']];
const LEO_SUBS = { sim: 'מעבדת האימון', ai: 'העוזר האישי', game: 'משחק התרגול', buddy: 'חברותא', feed: 'שתי דקות' };
const LEO_DAY = 24 * 60 * 60 * 1000;
let leoCache = null, leoCacheTime = 0;

async function leoFetchAll(build, pageSize = 1000) {
    const out = [];
    for (let from = 0; ; from += pageSize) {
        const { data, error } = await build().range(from, from + pageSize - 1);
        if (error) throw error;
        out.push(...(data || []));
        if (!data || data.length < pageSize) break;
    }
    return out;
}

function leoDecode(s) {
    const o = {};
    String(s || '').split(';').forEach(kv => { const i = kv.indexOf('='); if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1); });
    return o;
}

async function leoBuildReport() {
    const events = await leoFetchAll(() => db.from('popup_events')
        .select('popup_id, event_type, user_id, variant, lesson_identifier, created_at')
        .in('popup_id', [LEO_POPUP_ID, LEO_CONTROL_ID])
        .order('created_at', { ascending: true }));
    const admins = new Set((await leoFetchAll(() => db.from('profiles').select('id').eq('role', 'admin').order('id'))).map(r => r.id));

    // Moments: first shown/control row per learner + lesson.
    const moments = new Map();
    events.forEach(e => {
        if (!e.user_id || admins.has(e.user_id) || !e.lesson_identifier) return;
        const key = e.user_id + '|' + e.lesson_identifier;
        const v = leoDecode(e.variant);
        if (e.event_type === 'shown' && !moments.has(key)) {
            moments.set(key, {
                user: e.user_id, lesson: e.lesson_identifier, t: new Date(e.created_at).getTime(),
                group: e.popup_id === LEO_CONTROL_ID ? 'control' : 'card',
                type: v.t || '?', sub: v.u || '', stage: v.s || '?', clicked: false, dismissed: false
            });
        }
    });
    events.forEach(e => {
        if (e.popup_id !== LEO_POPUP_ID || !e.user_id) return;
        const m = moments.get(e.user_id + '|' + e.lesson_identifier);
        if (!m || m.group !== 'card') return;
        if (e.event_type === 'clicked') m.clicked = true;
        if (e.event_type === 'dismissed') m.dismissed = true;
    });

    // Next-lesson continuation, from course_progress (paginated, 100 learners per query).
    const list = [...moments.values()];
    const users = [...new Set(list.map(m => m.user))];
    const minT = list.length ? new Date(Math.min(...list.map(m => m.t))).toISOString() : null;
    const done = new Map();   // user -> [{video, t}]
    for (let i = 0; i < users.length && minT; i += 100) {
        const chunk = users.slice(i, i + 100);
        const rows = await leoFetchAll(() => db.from('course_progress')
            .select('id, user_id, video_id, completed_at')
            .in('user_id', chunk)
            .eq('course_type', 'nlp-practitioner')
            .eq('completed', true)
            .gte('completed_at', minT)
            .order('id'));
        rows.forEach(r => {
            if (!r.completed_at || String(r.video_id || '').indexOf('last_watched') === 0) return;
            if (!done.has(r.user_id)) done.set(r.user_id, []);
            done.get(r.user_id).push({ video: r.video_id, t: new Date(r.completed_at).getTime() });
        });
    }
    const now = Date.now();
    list.forEach(m => {
        m.matured = m.t + 7 * LEO_DAY <= now;
        m.continued = (done.get(m.user) || []).some(x => x.video !== m.lesson && x.t > m.t && x.t <= m.t + 7 * LEO_DAY);
    });
    return { list, events: events.length, built: new Date() };
}

function leoAgg(rows) {
    const shown = rows.length;
    const learners = new Set(rows.map(r => r.user)).size;
    const clicked = rows.filter(r => r.clicked).length;
    const dismissed = rows.filter(r => r.dismissed).length;
    const mat = rows.filter(r => r.matured);
    const cont = mat.filter(r => r.continued).length;
    return { shown, learners, clicked, dismissed, matured: mat.length, cont,
             contPct: mat.length ? cont / mat.length * 100 : null };
}

function leoPct(n, d) { return d ? (n / d * 100).toFixed(0) + '%' : '—'; }

function leoRender(rep) {
    const host = document.getElementById('leo-report-body');
    if (!host) return;
    const esc = (typeof escapeHtml === 'function') ? escapeHtml : (s => String(s));
    const card = rep.list.filter(m => m.group === 'card');
    const ctrl = rep.list.filter(m => m.group === 'control');
    if (!rep.list.length) {
        host.innerHTML = '<p style="color:var(--text-secondary);margin:0;">עוד אין נתונים. הכרטיס עדיין לא באוויר, או שאף לומד לא סיים שיעור מאז שעלה.</p>';
        return;
    }
    let html = '<div style="overflow-x:auto;"><table class="sources-table" style="width:100%;font-size:.85rem;"><thead><tr>' +
        '<th>שלב</th><th>כרטיס</th><th>הוצגו</th><th>לומדים</th><th>לחצו</th><th>סגרו</th><th>המשיכו לשיעור נוסף תוך 7 ימים</th><th>מול קבוצת הביקורת</th></tr></thead><tbody>';
    LEO_STAGES.forEach(([sk, sl]) => {
        const c = leoAgg(ctrl.filter(m => m.stage === sk));
        LEO_TYPES.forEach(([tk, tl], i) => {
            const a = leoAgg(card.filter(m => m.stage === sk && m.type === tk));
            const diff = (a.contPct != null && c.contPct != null) ? (a.contPct - c.contPct) : null;
            html += '<tr>' + (i === 0 ? `<td rowspan="4" style="vertical-align:top;font-weight:600;">${esc(sl)}</td>` : '') +
                `<td>${esc(tl)}</td><td>${a.shown}</td><td>${a.learners}</td>` +
                `<td>${leoPct(a.clicked, a.shown)} <small style="opacity:.6">(${a.clicked})</small></td>` +
                `<td>${leoPct(a.dismissed, a.shown)}</td>` +
                `<td>${a.contPct == null ? '—' : a.contPct.toFixed(0) + '%'} <small style="opacity:.6">(${a.cont}/${a.matured})</small></td>` +
                `<td>${diff == null ? '—' : (diff >= 0 ? '+' : '') + diff.toFixed(0) + ' נק׳'}</td></tr>`;
        });
        html += `<tr style="background:rgba(0,0,0,.03);"><td><i>ביקורת (לא ראו כרטיס)</i></td><td>${c.shown}</td><td>${c.learners}</td><td>—</td><td>—</td>` +
            `<td>${c.contPct == null ? '—' : c.contPct.toFixed(0) + '%'} <small style="opacity:.6">(${c.cont}/${c.matured})</small></td><td></td></tr>`;
    });
    html += '</tbody></table></div>';

    const upd = card.filter(m => m.type === 'update');
    const subs = Object.keys(LEO_SUBS).map(k => {
        const r = upd.filter(m => m.sub === k);
        return r.length ? `${esc(LEO_SUBS[k])}: ${r.length} הוצגו, ${leoPct(r.filter(x => x.clicked).length, r.length)} לחצו` : '';
    }).filter(Boolean);
    html += `<p style="margin:.7rem 0 0;font-size:.8rem;color:var(--text-secondary);line-height:1.6;">` +
        (subs.length ? `<b>כרטיסי עדכון לפי פיצ'ר:</b> ${subs.join(' · ')}<br>` : '') +
        `"המשיכו" נספר רק על רגעים שעברו עליהם 7 ימים (בסוגריים: המשיכו / רגעים בשלים). ` +
        `רגע = לומד + שיעור. מנהלים לא נספרים, ומי שקנה לא מקבל כרטיס ולא נכנס לביקורת. ` +
        `${rep.events} שורות אירוע נקראו, נבנה ${rep.built.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}.</p>`;
    host.innerHTML = html;
}

async function loadLessonOffersReport(force) {
    const host = document.getElementById('leo-report-body');
    if (!host || typeof db === 'undefined' || !db) return;
    try {
        if (!force && leoCache && Date.now() - leoCacheTime < 5 * 60 * 1000) { leoRender(leoCache); return; }
        host.innerHTML = '<p style="color:var(--text-secondary);margin:0;">טוען…</p>';
        leoCache = await leoBuildReport();
        leoCacheTime = Date.now();
        leoRender(leoCache);
    } catch (e) {
        console.warn('[lesson-offers] report failed:', e && e.message);
        host.innerHTML = '<p style="color:#c0392b;margin:0;">לא הצלחנו לטעון את הדוח. נסו לרענן.</p>';
    }
}
window.loadLessonOffersReport = loadLessonOffersReport;
