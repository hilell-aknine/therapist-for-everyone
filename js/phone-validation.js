/* ============================================================================
   בדיקת מספר טלפון בהרשמה (בקשה 14, 08.12.2026)
   ----------------------------------------------------------------------------
   מקור אחד לכל טפסי ההרשמה בדפדפן. אותו כלל בדיוק יושב גם בשרת:
   supabase/functions/_shared/phone.ts (ה-hook שלפני יצירת משתמש).
   שינוי כאן = שינוי שם, ו-scripts/test-phone-validation.mjs בודק את שניהם.

   תקין:
   - נייד ישראלי: אחרי הסרת רווחים, מקפים וסוגריים,
     10 ספרות שמתחילות ב-05, או 972 (עם או בלי +) ואחריו 9 ספרות שמתחילות ב-5.
   - מספר מחו"ל: מתחיל ב-+, הקידומת אינה 972, ו-8 עד 15 ספרות בסך הכל.
   כל השאר נחסם (למשל 050429588, קווי 02, אותיות).
   ============================================================================ */
(function (root) {
    'use strict';

    // הפורטל כולו בעברית (lang="he" בכל הדפים). שפה חדשה = מפתח חדש כאן.
    var MESSAGES = {
        he: 'מספר הטלפון לא תקין. נא לבדוק ולתקן: נייד ישראלי (למשל 050-1234567) או מספר מחו"ל שמתחיל ב-+ וקידומת המדינה.'
    };

    function clean(raw) {
        return String(raw == null ? '' : raw).trim().replace(/[\s\-()]/g, '');
    }

    // מחזיר { valid, normalized, kind }.
    // normalized: נייד ישראלי נשמר בפורמט הקיים במסד (05XXXXXXXX),
    // מספר מחו"ל נשמר כ-+ וספרות.
    function validate(raw) {
        var s = clean(raw);
        if (/^05\d{8}$/.test(s)) {
            return { valid: true, normalized: s, kind: 'il' };
        }
        var m = /^\+?972(5\d{8})$/.exec(s);
        if (m) {
            return { valid: true, normalized: '0' + m[1], kind: 'il' };
        }
        if (/^\+\d{8,15}$/.test(s) && s.indexOf('+972') !== 0) {
            return { valid: true, normalized: s, kind: 'intl' };
        }
        return { valid: false, normalized: null, kind: null };
    }

    function message(lang) {
        var l = String(lang || (root.document && root.document.documentElement.lang) || 'he').slice(0, 2);
        return MESSAGES[l] || MESSAGES.he;
    }

    var api = { validate: validate, isValid: function (raw) { return validate(raw).valid; }, message: message, MESSAGES: MESSAGES };

    if (typeof module === 'object' && module.exports) module.exports = api;
    root.PhoneValidation = api;
})(typeof window !== 'undefined' ? window : globalThis);
