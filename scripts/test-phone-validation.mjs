// Request 14: one table of phone numbers, run against the browser validator
// (js/phone-validation.js) and the server copy (supabase/functions/_shared/phone.ts).
// Run: node scripts/test-phone-validation.mjs   (Node 23.6+ strips the TS types)
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const browser = require('../js/phone-validation.js');
const server = await import('../supabase/functions/_shared/phone.ts');

// [input, valid, normalized]
const CASES = [
    ['050429588', false],             // 9 digits, the case that started this
    ['0504295881', true, '0504295881'],
    ['050-429-5881', true, '0504295881'],
    ['050 429 5881', true, '0504295881'],
    ['(050) 4295881', true, '0504295881'],
    ['+972504295881', true, '0504295881'],
    ['972504295881', true, '0504295881'],
    ['+972-50-429-5881', true, '0504295881'],
    ['+9720504295881', false],        // 0 after 972
    ['97250429588', false],           // 972 + 8 digits
    ['+972212345678', false],         // 972 + landline
    ['+14155552671', true, '+14155552671'],
    ['+44 20 7946 0958', true, '+442079460958'],
    ['+33 6 12 34 56 78', true, '+33612345678'],
    ['+1234567', false],              // 7 digits, too short
    ['+1234567890123456', false],     // 16 digits, too long
    ['0212345678', false],            // landline
    ['021234567', false],             // landline 9 digits
    ['0771234567', false],            // 07 is not 05
    ['14155552671', false],           // foreign without +
    ['00972504295881', false],        // 00 prefix
    ['abcdefghij', false],
    ['05042958a1', false],
    ['', false],
    ['   ', false],
    [null, false],
];

let fail = 0;
for (const [input, valid, normalized = null] of CASES) {
    for (const [name, fn] of [['browser', browser.validate], ['server', server.validatePhone]]) {
        const r = fn(input);
        const ok = r.valid === valid && r.normalized === (valid ? normalized : null);
        if (!ok) { fail++; console.log(`FAIL ${name} ${JSON.stringify(input)} -> ${JSON.stringify(r)}`); }
    }
    console.log(`${valid ? 'valid  ' : 'blocked'}  ${JSON.stringify(input)}${valid ? ' -> ' + normalized : ''}`);
}
if (browser.message('he') !== server.PHONE_INVALID_MESSAGE_HE) { fail++; console.log('FAIL message differs between browser and server'); }
console.log(fail ? `\n${fail} failures` : `\nall ${CASES.length} cases pass on browser and server`);
process.exit(fail ? 1 : 0);
