// ============================================================================
// Edge Function: before-user-created  (Supabase Auth HTTP hook, request 14)
//
// NOT DEPLOYED. Written 08.12.2026, waiting for Hillel's decision.
// Edge functions and auth hooks are shared by preview and production, so
// turning this on is a live change.
//
// Why here: every sign-up form calls supabase.auth.signUp / signInWithOtp
// straight from the browser, and the handle_new_user trigger copies
// user_metadata.phone into profiles. There is no edge function in the path,
// so a browser-only check can be skipped by calling the Auth API directly.
// This hook runs inside Supabase Auth before the user row is created and
// rejects the sign-up when user_metadata.phone is present and invalid.
// No DB change: no constraint, no trigger, existing rows untouched.
//
// No phone at all (Google sign-in, the in-library email sign-up) is allowed:
// those users give a phone later in portal-questionnaire.html.
//
// To turn it on (Hillel):
//   1. Dashboard > Authentication > Hooks > "Before User Created" > HTTP,
//      URL https://eimcudmlfjlyxjyrdcgc.supabase.co/functions/v1/before-user-created,
//      generate a secret.
//   2. npx supabase secrets set BEFORE_USER_CREATED_HOOK_SECRET="v1,whsec_..."
//   3. npx supabase functions deploy before-user-created --no-verify-jwt
//   4. Enable the hook.
// ============================================================================

import { Webhook } from 'https://esm.sh/standardwebhooks@1.0.0'
import { PHONE_INVALID_MESSAGE_HE, validatePhone } from '../_shared/phone.ts'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

// deno-lint-ignore no-explicit-any
export function decide(user: any): { allow: true } | { allow: false; message: string } {
  const phone = user?.user_metadata?.phone
  if (phone === undefined || phone === null || String(phone).trim() === '') return { allow: true }
  return validatePhone(phone).valid ? { allow: true } : { allow: false, message: PHONE_INVALID_MESSAGE_HE }
}

if (import.meta.main) {
  Deno.serve(async (req) => {
    const secret = Deno.env.get('BEFORE_USER_CREATED_HOOK_SECRET')?.replace('v1,whsec_', '')
    if (!secret) return json({ error: { http_code: 500, message: 'hook not configured' } }, 500)

    const payload = await req.text()
    // deno-lint-ignore no-explicit-any
    let event: any
    try {
      event = new Webhook(secret).verify(payload, Object.fromEntries(req.headers))
    } catch {
      return json({ error: { http_code: 401, message: 'invalid signature' } }, 401)
    }

    const verdict = decide(event?.user)
    if (!verdict.allow) return json({ error: { http_code: 400, message: verdict.message } }, 400)
    return json({})
  })
}
