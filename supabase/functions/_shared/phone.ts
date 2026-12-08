// ============================================================================
// Phone validation (request 14, 08.12.2026). Server copy of js/phone-validation.js.
// The two must stay identical in behaviour: scripts/test-phone-validation.mjs
// runs the same table of numbers against both.
//
// Valid:
//   - Israeli mobile: after stripping spaces, hyphens and parentheses,
//     10 digits starting with 05, or 972 (with or without +) + 9 digits starting with 5.
//   - Foreign: starts with +, country code is not 972, 8-15 digits in total.
// Everything else is rejected.
// ============================================================================

export const PHONE_INVALID_MESSAGE_HE =
  'מספר הטלפון לא תקין. נא לבדוק ולתקן: נייד ישראלי (למשל 050-1234567) או מספר מחו"ל שמתחיל ב-+ וקידומת המדינה.'

export type PhoneCheck = { valid: boolean; normalized: string | null; kind: 'il' | 'intl' | null }

export function validatePhone(raw: unknown): PhoneCheck {
  const s = String(raw ?? '').trim().replace(/[\s\-()]/g, '')
  if (/^05\d{8}$/.test(s)) return { valid: true, normalized: s, kind: 'il' }
  const m = /^\+?972(5\d{8})$/.exec(s)
  if (m) return { valid: true, normalized: '0' + m[1], kind: 'il' }
  if (/^\+\d{8,15}$/.test(s) && !s.startsWith('+972')) return { valid: true, normalized: s, kind: 'intl' }
  return { valid: false, normalized: null, kind: null }
}
