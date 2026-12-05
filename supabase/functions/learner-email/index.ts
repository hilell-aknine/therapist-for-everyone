// ============================================================================
// Edge Function: learner-email  (v2, 2026-12-01)
// Drains public.learner_emails. Called by pg_cron every 10 minutes.
// Three SERVICE emails in Ram's voice:
//   'welcome'     (n1) — after signup
//   'not_started' (s1) — 7+ days, never finished a lesson
//   'inactive'    (w1) — finished 1+ lessons, then 15-45 days quiet
// Plus one broadcast, signed by Hillel from the team (05.12.2026):
//   'buddy'       — "ללמוד עם חבר", variants a / b / c1 / c0 (see the buddy migration)
//                   behind its own switch, learner_email_settings.buddy_enabled
// Who gets what: migrations 20261102120000_learner_emails.sql + 20261201120000_learner_emails_v2.sql.
//
// Delivery: Resend first, from the verified domain (no-reply@therapist-home.com),
// replies to the project mailbox. Fallback: the project Gmail Apps Script
// (LEARNER_GMAIL_API_*), never Hillel's personal Gmail.
//
// Guards, in order:
//   1. caller must hold a service_role token (verify_jwt ON + role claim)
//   2. learner_email_settings.enabled kill switch (off at ship)
//   3. 09:00-20:00 Asia/Jerusalem
//   4. daily cap + one email per person per day (inside learner_emails_batch)
//   5. excluded / opted-out / no longer relevant → row 'skipped'
//   6. paced sends, small batch
//
// Test mode (touches no queue rows): POST {"test_email": "...", "test_kind":
// "welcome"|"not_started"|"inactive", "test_gender": "גבר"|"אישה", "test_name",
// "test_why": "התפתחות אישית"|"שילוב בעסק"|"קליניקה" (or p/b/c),
// "test_challenge": "מוטיבציה"|"ניהול זמן" (or mot/time), "test_study", "test_done"}
// ============================================================================

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || ''
const RESEND_FROM = Deno.env.get('LEARNER_EMAIL_FROM') || 'רם מבית המטפלים <no-reply@therapist-home.com>'
const REPLY_TO = Deno.env.get('EMAIL_REPLY_TO') || 'terapyistforeveryone@gmail.com'
const MAILER_URL = Deno.env.get('LEARNER_GMAIL_API_URL') || ''
const MAILER_TOKEN = Deno.env.get('LEARNER_GMAIL_API_TOKEN') || ''
const UNSUB_SECRET = Deno.env.get('EMAIL_UNSUB_SECRET') || ''

const SITE = 'https://www.therapist-home.com'
const LOGO = `${SITE}/assets/logo.png`
const CONTINUE_LINK = `${SITE}/pages/course-library-v2.html#continue`
// #m1l1 = module 1, lesson 1 (handleHash in course-library-v2.html). Survives the
// login redirect (returnUrl keeps the full href).
const FIRST_LESSON_LINK = `${SITE}/pages/course-library-v2.html#m1l1`
// First lesson "איך NLP יכול לשנות את חייך?" is 20:20 (PRACTITIONER_MODULES). Used
// only by 'welcome' ("השיעור הראשון לוקח {min} דקות"). The NEXT lesson's title and
// length are not stored server-side, so {next} / {min} lines are dropped elsewhere.
const FIRST_LESSON_MIN = '20'
const BATCH_SIZE = 8
const SEND_DELAY_MS = 1500
// Low on purpose: a provider can send and still return an error, so every retry
// risks a duplicate in a learner's inbox (seen with the monthly email, Aug 2026).
const MAX_ATTEMPTS = 2

type Kind = 'welcome' | 'not_started' | 'inactive' | 'buddy'
const KINDS: Kind[] = ['welcome', 'not_started', 'inactive', 'buddy']

// ─── 'buddy' broadcast ───────────────────────────────────────────────────────
// Copy approved by Hillel 05.12.2026 (house-editor pending: bvm-buddy-email).
// Gender-neutral on purpose, so no {g:} forms. The WhatsApp community line goes only
// to 3+ lesson learners (Hillel: not to those under 3).
const BUDDY_FROM = Deno.env.get('BUDDY_EMAIL_FROM') || 'בית המטפלים - NLP <no-reply@therapist-home.com>'
const BUDDY_LINK = `${SITE}/pages/course-library-v2.html#buddy`
const WHATSAPP_GROUP = 'https://chat.whatsapp.com/Lp3MNZ7fmGu8dmUzaUluyx'
type Variant = 'a' | 'b' | 'c1' | 'c0'
const VARIANTS: Variant[] = ['a', 'b', 'c1', 'c0']
const BUDDY_OPEN = 'בפורטל יש עכשיו אפשרות ללמוד עם חבר, לומד שנמצא בערך באותו מקום בקורס כמוך.'
const BUDDY_HOW = 'כדי להצטרף נכנסים דרך הכפתור ולוחצים "אני בעניין".'

// Copy: content-private/email-bank/index.html (T: n1 / s1 / w1, plus why / chal).
// Verbatim, except one fix in CHAL.mot: the bank's "{g:ותראה|ותראי}" renders "ותראהי"
// for women. Change copy THERE first, after Ram approves, then copy here.
const WHY: Record<string, string> = {
  p: "כתבת בשאלון שבאת בשביל עצמך.\nאת מה שלומדים כאן אפשר לבדוק על עצמך כבר באותו ערב: על שיחה שלא הלכה טוב, על פחד שחוזר, על הרגל שנמאס ממנו.",
  b: "כתבת שאת{g:ה|} רוצה לשלב NLP בעבודה.\n{g:תנסה|תנסי} כל שיעור על שיחה אמיתית מהשבוע: לקוח שהתלבט, עובד שלא הבין, ספק שהתעקש.",
  c: "כתבת שאת{g:ה|} חושב{g:|ת} על עבודה טיפולית.\nבפרקטישנר לומדים את הטכניקות שכל מטפל NLP עובד איתן ובסימולטור אפשר לנסות אותן מול מטופל וירטואלי.",
}
const CHAL: Record<string, string> = {
  mot: "כתבת לי שהאתגר הכי גדול שלך הוא מוטיבציה.\nאז לא נבנה תוכנית.\nשיעור אחד השבוע ות{g:ראה|ראי} מה הוא עושה לך.",
  time: "כתבת לי שהאתגר הכי גדול שלך הוא זמן.\nהשיעור הבא לוקח {min} דקות.\nזה פחות מנסיעה הביתה מהעבודה.",
}
interface Tpl { subj: string; body: string; cta: string }
const TPL: Record<Exclude<Kind, 'buddy'>, Tpl> = {
  welcome: {
    subj: "קמתי באמצע השיעור ואמרתי למרצה: זה נראה לי שקר",
    cta: "לפתוח את השיעור הראשון",
    body: "היי {name}, כאן רם.\nבקורס ה-NLP הראשון שלי ישבתי בשורה האחרונה והסתכלתי על הכל בחשדנות.\nבשיעור השני המרצה התחילה לעבור על \"הנחות היסוד\", הרשימה שכל השיטה נשענת עליה.\nבאחת מהן קמתי באמצע השיעור מול כל הכיתה ואמרתי לה שזה נראה לי שקר.\nהיא לא התווכחה איתי.\nהיא רק שאלה אם אני בטוח שמה שאני מאמין בו הוא האמת.\nואז אמרה: \"תאמין לשקר שעושה לך טוב\".\nהתיישבתי כמו התלמיד שהמורה השתיקה, כולם מסתכלים עליי.\nשתקתי עד סוף השיעור.\nהגעתי לקורס ההוא עם הרבה מטענים מהילדות, מהתיכון ומהצבא.\nהמשפט הזה פירק לי ערמות של דברים שהייתי בטוח בהם.\nאז אם גם את{g:ה|} מגיע{g:|ה} לכאן עם ספק, מבחינתי זה מצוין.\nאני אומר לתלמידים שלי כבר מההתחלה: אל תאמינו למילה שאני אומר, תנסו אותי.\n[[why]]\nמהיום פתוחים לך כל 51 שיעורי הפרקטישנר, בחינם.\nבכל שיעור יש עוזר AI שאפשר לשאול אותו על כל מה שלא הסתדר לך.\nהשיעור הראשון לוקח {min} דקות.\nתפתח{g:|י} אותו ותבדוק{g:|י} אותי.\nרם",
  },
  not_started: {
    subj: "עשרות צירי זמן לא עשו לי מה שעשתה פעם ראשונה אחת",
    cta: "לפתוח את השיעור הראשון",
    body: "היי {name}, כאן רם.\nאני מלמד NLP, אז יש לי תירוץ מצוין לחפור באמונות של עצמי.\nעשיתי על עצמי עשרות צירי זמן, אולי יותר.\nובכל זאת, כשאני שואל מה באמת הזיז אותי בשנים האחרונות, זו לא הייתה טכניקה.\nזו תמיד הייתה הפעם הראשונה.\nהסרטון הראשון, הסטורי הראשון, ההרצאה הראשונה, הפגישה הראשונה עם לקוח.\nלאף אחת מהן לא הגעתי מוכן.\nהיה לי קצת ידע וקצת אמונה שאני טוב בזה.\nורגע לפני, כל פעם, פחד.\nיש משפט שאני אומר בכיתה: מי שמחפש אמונות מגבילות, מוצא.\nאפשר לחפור בהן בלי סוף.\nמה שבאמת שובר אותן זו הפעולה.\nנרשמת לבית המטפלים ועוד לא סיימת אף שיעור.\n[[why]]\nהפעם הראשונה שלך כאן היא סרטון של 20 דקות.\nאני שואל בו שאלה אחת שכדאי להכיר מוקדם: האמונה הזאת מקדמת אותי או עוצרת אותי?\nרם",
  },
  inactive: {
    subj: "עצרת אחרי שיעור {done}? יש לי ציור בשבילך",
    cta: "להמשיך מאיפה שעצרתי",
    body: "היי {name},\nליוויתי פעם בעל עסק בתחום הכושר.\nבמשך כמה חודשים הגרף שלו רק טיפס.\nכשסיימנו את הליווי, ההכנסות שלו ירדו.\nהוא התחיל לאכול את עצמו: אולי זה לא בשבילי, אולי כדאי לסגור.\nאמרתי לו: אחי, תסתכל איפה היית כשהתחלנו.\nהוא ראה רק את קטע הירידה.\nמלמעלה, הקו עדיין עלה.\nתוך זמן קצר הוא טיפס שוב.\nבמודול השני אני מצייר את הגרף הזה ומלמד את זה כטכניקה, העמדה השלישית: לצאת רגע מעצמך ולהסתכל מלמעלה.\nאז בוא{g:|י} נעשה את זה עליך.\nעבר זמן מאז שנכנסת בפעם האחרונה.\nמבפנים זה נראה כמו \"נתקעתי\".\nמלמעלה רואים {done} שיעורים שכבר מאחוריך, שמורים בדיוק איפה שעצרת.\n[[chal]]\nהשיעור הבא שלך: \"{next}\".\nהכפתור מחזיר אותך אליו.\nרם",
  },
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function israelHour(): number {
  return parseInt(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', hour: '2-digit', hour12: false,
  }).format(new Date()), 10)
}

function validEmail(raw: string): string {
  const e = String(raw || '').trim()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : ''
}

function firstName(full: string): string {
  const f = String(full || '').trim().split(/\s+/)[0] || ''
  // An email-local-part fallback name ("david123") reads as a bug in a greeting.
  return /[@\d_]/.test(f) ? '' : f
}

// The copy has only male / female forms. Male only when the questionnaire says
// 'גבר'; everyone else (female or unknown) gets the female form.
const isMale = (g: string) => g === 'גבר' || g === 'm' || g === 'male'

function whyKey(v: string): string {
  if (v === 'שילוב בעסק' || v === 'b') return 'b'
  if (v === 'קליניקה' || v === 'c') return 'c'
  return 'p' // התפתחות אישית + unknown
}
function chalKey(v: string): string {
  if (v === 'מוטיבציה' || v === 'mot') return 'mot'
  if (v === 'ניהול זמן' || v === 'time') return 'time'
  return '' // anything else → block dropped
}

interface Ctx {
  name: string; male: boolean; why: string; chal: string
  done: number; study: string; next?: string; min?: string
}
interface Mail {
  kind: Kind; subject: string; lines: string[]; cta: string; link: string
  after?: string[]       // lines under the button (WhatsApp line, signature)
  afterLink?: string     // URL printed on its own line inside `after`
  from?: string; senderName?: string; minimalFooter?: boolean
}

// Fill tokens in one line. Returns null when the line needs a value we do not have
// ({next}, {min}, {study}) — the caller drops it instead of guessing.
function fillLine(line: string, c: Ctx): string | null {
  line = line.replace(/\{g:([^|}]*)\|([^}]*)\}/g, (_, m, f) => (c.male ? m : f))
  line = line.replace(/היי \{name\}/g, c.name ? `היי ${c.name}` : 'היי')
  // "1 שיעורים ... שמורים" is broken Hebrew: singular when exactly one lesson is done.
  if (c.done === 1) {
    line = line.replace(/\{done\} שיעורים שכבר מאחוריך, שמורים/g, 'שיעור אחד שכבר מאחוריך, שמור')
      .replace(/\{done\} שיעורים/g, 'שיעור אחד')
  }
  const vals: Record<string, string | undefined> = {
    name: c.name, done: String(c.done), study: c.study || undefined, next: c.next, min: c.min,
  }
  let missing = false
  const out = line.replace(/\{(\w+)\}/g, (_, k) => {
    const v = vals[k]
    if (v === undefined || v === '') { missing = true; return '' }
    return v
  })
  return missing ? null : out
}

// A line that only makes sense right after the line before it. When that line is
// dropped, this one goes too.
const DEPENDENT = new Set(['הכפתור מחזיר אותך אליו.', 'זה פחות מנסיעה הביתה מהעבודה.'])

function fillBlock(text: string, c: Ctx): string[] | null {
  const out: string[] = []
  let prevDropped = false
  for (const raw of text.split('\n')) {
    if (prevDropped && DEPENDENT.has(raw.trim())) { continue }
    const l = fillLine(raw, c)
    prevDropped = l === null
    if (l !== null && l.trim() !== '') out.push(l)
  }
  return out
}

function buildMail(kind: Exclude<Kind, 'buddy'>, c: Ctx): Mail {
  const t = TPL[kind]
  const lines: string[] = []
  let prevDropped = false
  for (const raw of t.body.split('\n')) {
    if (raw.trim() === '[[why]]' || raw.trim() === '[[chal]]') {
      const src = raw.trim() === '[[why]]' ? WHY[c.why] : CHAL[c.chal]
      if (!src) continue
      // A motive/challenge paragraph that would lose a line is dropped whole.
      const full = src.split('\n').length
      const got = fillBlock(src, c)
      if (got && got.length === full) lines.push(...got)
      continue
    }
    if (prevDropped && DEPENDENT.has(raw.trim())) continue
    const l = fillLine(raw, c)
    prevDropped = l === null
    if (l !== null && l.trim() !== '') lines.push(l)
  }
  const subject = fillLine(t.subj, c) ?? t.subj.replace(/\{\w+\}/g, '').trim()
  const link = kind === 'inactive' ? CONTINUE_LINK : FIRST_LESSON_LINK
  return { kind, subject, lines, cta: t.cta, link }
}

function buildBuddyMail(v: Variant, c: Ctx): Mail {
  const hi = c.name ? `היי ${c.name}, כאן הילל מצוות בית המטפלים.` : 'היי, כאן הילל מצוות בית המטפלים.'
  const left = Math.max(1, 3 - c.done)
  let subject: string, lines: string[], cta: string, link: string
  if (v === 'a') {
    subject = 'את השיעור הבא ב-NLP אפשר ללמוד עם מישהו'
    lines = [hi, `הגעת כבר ל-${c.done} שיעורים בקורס הפרקטישנר ב-NLP.`, BUDDY_OPEN, 'זה בחינם.', BUDDY_HOW]
    cta = 'לראות מי שם'; link = BUDDY_LINK
  } else if (v === 'b') {
    subject = 'חוזרים לקורס ה-NLP, והפעם לא לבד'
    lines = [hi, `עד עכשיו סיימת ${c.done} שיעורים בקורס הפרקטישנר ב-NLP.`,
      'הקורס פתוח לך בחינם, והשיעורים מחכים במקום שעצרת.', BUDDY_OPEN, 'גם זה בחינם.', BUDDY_HOW]
    cta = 'לראות מי לומד עכשיו'; link = BUDDY_LINK
  } else {
    subject = left === 1 ? 'עוד שיעור אחד ב-NLP ואפשר ללמוד עם חבר' : `עוד ${left} שיעורים ב-NLP ואפשר ללמוד עם חבר`
    lines = [hi, 'נרשמת לקורס הפרקטישנר ב-NLP, והוא פתוח לך בחינם.', BUDDY_OPEN, 'גם זה בחינם.',
      'האפשרות נפתחת אחרי 3 שיעורים.', left === 1 ? 'נשאר לך עוד שיעור אחד.' : `נשארו לך עוד ${left}.`]
    if (v === 'c0') { cta = 'להתחיל את השיעור הראשון'; link = FIRST_LESSON_LINK }
    else { cta = 'להמשיך לשיעור הבא'; link = CONTINUE_LINK }
  }
  const withGroup = v === 'a' || v === 'b'
  return {
    kind: 'buddy', subject, lines, cta, link,
    after: withGroup ? ['יש גם קבוצת וואטסאפ של הקהילה, אם עוד לא הצטרפת:', '{link}', 'הילל', 'צוות בית המטפלים']
                     : ['הילל', 'צוות בית המטפלים'],
    afterLink: withGroup ? WHATSAPP_GROUP : undefined,
    from: BUDDY_FROM, senderName: 'בית המטפלים - NLP', minimalFooter: true,
  }
}

async function unsubLink(userId: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(UNSUB_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(userId)))
  const hex = Array.from(sig).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
  return `${SITE}/pages/unsubscribe.html?u=${userId}&s=${hex}`
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function afterHtml(mail: Mail): string {
  if (!mail.after?.length) return ''
  return mail.after.map((l) => l === '{link}' && mail.afterLink
    ? `<p style="margin:0 0 14px;"><a href="${mail.afterLink}" style="color:#003B46;">${esc(mail.afterLink)}</a></p>`
    : `<p style="margin:0 0 ${l === 'הילל' ? '0' : '14px'};">${esc(l)}</p>`).join('\n') + '\n'
}

function buildHtml(mail: Mail, unsub: string, isTest: boolean): string {
  const P = 'margin:0 0 14px;'
  const body = mail.lines.map((l) => l.startsWith('>>')
    ? `<p style="${P}border-right:3px solid #D4AF37;padding:4px 14px 4px 0;color:#2b4650;font-style:italic;">"${esc(l.slice(2).trim())}"</p>`
    : `<p style="${P}">${esc(l)}</p>`).join('\n')
  const head = isTest
    ? '<p style="background:#fff4d6;padding:8px 12px;border-radius:6px;margin:0 0 16px;font-size:14px;">[בדיקה] הודעת בדיקה. לא נשלחה לאף לומד.</p>'
    : ''
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f6f4ee;">
<div dir="rtl" style="text-align:right;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.7;color:#123;max-width:560px;margin:0 auto;padding:22px 18px;background:#ffffff;">
${head}<div style="text-align:center;margin:0 0 18px;"><img src="${LOGO}" alt="בית המטפלים" width="120" style="width:120px;max-width:40%;height:auto;border:0;"></div>
<div style="border-top:3px solid #D4AF37;padding-top:18px;">
${body}
</div>
<p style="margin:26px 0;"><a href="${mail.link}" style="background:#003B46;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;display:inline-block;font-weight:bold;">${esc(mail.cta)}</a></p>
${afterHtml(mail)}${mail.minimalFooter
  ? `<p style="font-size:12px;color:#8a949a;margin-top:28px;"><a href="${unsub}" style="color:#8a949a;">להסרה</a></p>`
  : `<p style="font-size:12px;color:#667;margin-top:28px;line-height:1.6;">בית המטפלים · פורטל הלמידה<br>
קיבלת את המייל כי נרשמת לפורטל. <a href="${unsub}" style="color:#667;">להפסקת המיילים האלה</a></p>`}
</div></body></html>`
}

function buildText(mail: Mail, unsub: string, isTest: boolean): string {
  return (isTest ? '[בדיקה] הודעת בדיקה. לא נשלחה לאף לומד.\n\n' : '') +
    mail.lines.map((l) => (l.startsWith('>>') ? `"${l.slice(2).trim()}"` : l)).join('\n') +
    `\n\n${mail.cta}: ${mail.link}\n\n` +
    (mail.after?.length ? mail.after.map((l) => (l === '{link}' ? (mail.afterLink || '') : l)).join('\n') + '\n\n' : '') +
    `${mail.minimalFooter ? 'להסרה' : 'להפסקת המיילים האלה'}: ${unsub}`
}

type SendResult = { ok: boolean; provider?: string; id?: string; error?: string }

async function sendViaResend(to: string, subject: string, text: string, html: string, unsub: string,
    from = RESEND_FROM): Promise<SendResult & { ambiguous?: boolean }> {
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from, to: [to], reply_to: REPLY_TO, subject, text, html,
        headers: { 'List-Unsubscribe': `<${unsub}>` },
      }),
      signal: AbortSignal.timeout(20000),
    })
    const raw = await res.text()
    if (res.ok) {
      let id = ''
      try { id = String(JSON.parse(raw).id || '') } catch (_) { /* ignore */ }
      return { ok: true, provider: 'resend', id }
    }
    console.error('Resend send failed:', res.status, raw.slice(0, 300))
    return { ok: false, error: `resend_${res.status}:${raw.slice(0, 120)}` }
  } catch (e) {
    // A timeout may still have sent. Do not fall back, or the learner gets two.
    const timeout = e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')
    return { ok: false, error: timeout ? 'resend_timeout' : 'resend_unreachable', ambiguous: timeout }
  }
}

// POST form-encoded: no URL-length ceiling (GET broke the monthly email at ~7.4K chars).
async function sendViaGmail(to: string, subject: string, text: string, html: string,
    name = 'רם מבית המטפלים'): Promise<SendResult> {
  if (!MAILER_URL || !MAILER_TOKEN) return { ok: false, error: 'gmail_not_configured' }
  try {
    const res = await fetch(MAILER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: MAILER_TOKEN, action: 'send', to, subject, body: text, html, name }),
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    })
    const raw = await res.text()
    let r: { success?: boolean; error?: string } = {}
    try { r = JSON.parse(raw) } catch { /* non-JSON = Apps Script error page */ }
    if (res.ok && r.success === true) return { ok: true, provider: 'gmail_portal' }
    return { ok: false, error: (r.error || `http_${res.status}:${raw.slice(0, 100)}`) }
  } catch (_) {
    return { ok: false, error: 'gmail_unreachable' }
  }
}

async function sendEmail(to: string, subject: string, text: string, html: string, unsub: string,
    mail?: Mail): Promise<SendResult> {
  let resendErr = 'resend_not_configured'
  if (RESEND_API_KEY) {
    const r = await sendViaResend(to, subject, text, html, unsub, mail?.from || RESEND_FROM)
    if (r.ok || r.ambiguous) return r
    resendErr = r.error || 'resend_failed'
  }
  const g = await sendViaGmail(to, subject, text, html, mail?.senderName)
  return g.ok ? g : { ok: false, error: `${resendErr} | ${g.error}` }
}

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })

serve(async (req) => {
  if (req.method !== 'GET' && req.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  // Guard 1 — role claim (gateway verify_jwt has already checked the signature).
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  let role = ''
  if (token && token === SUPABASE_SERVICE_ROLE_KEY) role = 'service_role'
  else {
    try { role = String(JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role || '') }
    catch (_) { role = '' }
  }
  if (role !== 'service_role') return json({ error: 'forbidden' }, 403)
  if (!UNSUB_SECRET) return json({ error: 'unsubscribe secret missing' }, 503)

  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  let body: Record<string, unknown> = {}
  if (req.method === 'POST') { try { body = await req.json() } catch (_) { /* empty ok */ } }

  // Test path: one marked sample to a given address. Touches no queue rows.
  if (body.test_email) {
    const to = validEmail(String(body.test_email))
    if (!to) return json({ error: 'invalid email' }, 400)
    const kind: Kind = KINDS.includes(body.test_kind as Kind) ? body.test_kind as Kind : 'welcome'
    const done = Number(body.test_done ?? body.test_lessons ?? (kind === 'inactive' ? 3 : 0))
    const tv = VARIANTS.includes(body.test_variant as Variant) ? body.test_variant as Variant : 'a'
    const ctx = {
      name: body.test_name === undefined ? 'הילל' : String(body.test_name),
      male: isMale(String(body.test_gender || '')),
      why: whyKey(String(body.test_why || '')),
      chal: chalKey(String(body.test_challenge || '')),
      study: String(body.test_study || ''),
      done,
      min: kind === 'welcome' ? FIRST_LESSON_MIN : undefined,
    }
    const mail = kind === 'buddy' ? buildBuddyMail(tv, ctx) : buildMail(kind, ctx)
    const unsub = await unsubLink(String(body.test_user_id || '00000000-0000-0000-0000-000000000000'))
    if (body.preview === true) {
      return json({ test: true, preview: true, kind, subject: mail.subject, text: buildText(mail, unsub, true) })
    }
    const r = await sendEmail(to, '[בדיקה] ' + mail.subject, buildText(mail, unsub, true), buildHtml(mail, unsub, true), unsub, mail)
    return json({ test: true, kind, to, subject: mail.subject, ...r })
  }

  // Guard 2 — kill switch.
  const { data: s } = await db.from('learner_email_settings').select('*').eq('id', true).single()
  // `enabled` runs the automatic kinds; `buddy_enabled` alone sends only the buddy rows.
  if (!s?.enabled && !s?.buddy_enabled) return json({ skipped: 'disabled' })
  const onlyKinds = s.enabled ? null : ['buddy']

  // Guard 3 — send window. Enqueue still runs, rows wait for morning.
  let enq: unknown = null
  if (s.enabled) {
    const { data, error: enqErr } = await db.rpc('learner_emails_enqueue')
    if (enqErr) return json({ error: enqErr.message }, 500)
    enq = data
  }
  const hour = israelHour()
  if (hour < (s.send_hour_start ?? 9) || hour >= (s.send_hour_end ?? 20)) {
    return json({ enqueued: enq, skipped: 'outside_send_window', israel_hour: hour })
  }

  const { data: rows, error } = await db.rpc('learner_emails_batch', { p_limit: BATCH_SIZE, p_kinds: onlyKinds })
  if (error) return json({ error: error.message }, 500)
  if (!rows?.length) return json({ enqueued: enq, processed: 0 })

  const dryRun = body.dry_run === true
  let sent = 0, skipped = 0, failed = 0
  const log: unknown[] = []

  for (const row of rows as Array<Record<string, unknown>>) {
    const id = String(row.id)
    const kind = String(row.kind) as Kind
    const to = validEmail(String(row.email || ''))
    if (row.still_relevant !== true || !to || !KINDS.includes(kind)) {
      const reason = !to ? 'no_email' : !KINDS.includes(kind) ? 'unknown_kind'
        : (kind === 'welcome' ? 'excluded' : kind === 'buddy' ? 'joined_or_excluded' : 'not_relevant_anymore')
      if (!dryRun) await db.from('learner_emails').update({ status: 'skipped', skip_reason: reason }).eq('id', id)
      skipped++; log.push({ id, skipped: reason }); continue
    }

    const ctx: Ctx = {
      name: firstName(String(row.full_name || '')),
      male: isMale(String(row.gender || '')),
      why: whyKey(String(row.why_nlp || '')),
      chal: chalKey(String(row.digital_challenge || '')),
      study: String(row.study_time || ''),
      done: Number(row.lessons_done || 0),
      min: kind === 'welcome' ? FIRST_LESSON_MIN : undefined,
    }
    if (kind === 'buddy' && !VARIANTS.includes(row.variant as Variant)) {
      if (!dryRun) await db.from('learner_emails').update({ status: 'skipped', skip_reason: 'no_variant' }).eq('id', id)
      skipped++; log.push({ id, skipped: 'no_variant' }); continue
    }
    const mail = kind === 'buddy' ? buildBuddyMail(row.variant as Variant, ctx) : buildMail(kind, ctx)
    if (dryRun) { log.push({ id, kind, subject: mail.subject }); continue }

    const unsub = await unsubLink(String(row.user_id))
    const r = await sendEmail(to, mail.subject, buildText(mail, unsub, false), buildHtml(mail, unsub, false), unsub, mail)
    if (r.ok) {
      await db.from('learner_emails').update({
        status: 'sent', sent_at: new Date().toISOString(),
        provider: r.id ? `${r.provider}:${r.id}` : r.provider,
      }).eq('id', id)
      sent++; log.push({ id, sent: true, provider: r.provider })
    } else {
      const attempts = Number(row.attempts ?? 0) + 1
      await db.from('learner_emails').update({
        attempts, last_error: String(r.error).slice(0, 500),
        status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
      }).eq('id', id)
      failed++; log.push({ id, error: r.error })
    }
    await sleep(SEND_DELAY_MS)
  }

  return json({ enqueued: enq, processed: rows.length, sent, skipped, failed, dry_run: dryRun, log })
})
