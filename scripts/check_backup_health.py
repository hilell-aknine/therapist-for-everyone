#!/usr/bin/env python3
"""
Backup watchdog — Beit V'Metaplim
Checks that a fresh backup ZIP exists in backups/ within the last 26 hours, AND
(since 2026-10-31) that the ZIP holds every live public table and every live storage
bucket with nothing marked failed. Alerts by WhatsApp and email, logs a HEALTH line.
Runs daily at 09:00 via Windows Scheduled Task BeitVmetaplim-BackupHealthCheck.
This is independent of backup-supabase.py — it catches the case where the
backup script crashes before it can self-report.
"""

import json
import os
import sys
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path


def _load_env_local():
    env_file = Path(__file__).resolve().parent.parent / ".env.local"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())


_load_env_local()

# Secrets come from .env.local (gitignored), same as backup-supabase.py.
# No hardcoded fallback: a missing token must fail loudly, not ship in the repo.
GREEN_API_URL = os.environ.get("GREEN_API_URL", "https://7103.api.greenapi.com")
GREEN_API_INSTANCE = os.environ["GREEN_API_INSTANCE"]
GREEN_API_TOKEN = os.environ["GREEN_API_TOKEN"]
ALERT_PHONE = os.environ.get("ALERT_PHONE", "972549116092")

# Backup root moved OFF OneDrive 2026-06-03 (patient PII must not sync to cloud).
# Must match BACKUP_ROOT in backup-supabase.py.
BACKUP_ROOT = Path(r"C:\AtomicBusiness\backups\beit-vmetaplim-backups")
MAX_AGE_HOURS = 26


def send_whatsapp(message):
    url = f"{GREEN_API_URL}/waInstance{GREEN_API_INSTANCE}/sendMessage/{GREEN_API_TOKEN}"
    body = json.dumps({"chatId": f"{ALERT_PHONE}@c.us", "message": message}).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=15).read()


# ─── Contents check (added 2026-10-31, channel request 11) ───────────────────
# Before this the watchdog only checked file AGE, and 29 live tables plus 2 storage
# buckets were missing from every backup without any alert. Read-only against the
# database: one SELECT on information_schema via the Management API (read_only=true)
# and one storage bucket listing. Nothing is written to Supabase.
import urllib.parse
import zipfile

PROJECT_REF = "eimcudmlfjlyxjyrdcgc"
# The live Supabase personal access token sits here (beit-vmetaplim.env is dead/401, see SKILL.md).
TOKEN_FILE = Path(r"C:\Users\saraa\.secrets\content-assistant.env")


def _read_env_file(path):
    out = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"')
    return out


def send_email(subject, text):
    """Email via the Gmail Apps Script GET contract (same as backup-supabase.py).

    Added because the WhatsApp alert instance in .env.local returned notAuthorized on
    2026-10-31, so a WhatsApp-only alert can be silent. Body kept short (URL limit).
    """
    url_base, token = os.environ.get("GMAIL_API_URL"), os.environ.get("GMAIL_API_TOKEN")
    if not (url_base and token):
        return False
    try:
        params = urllib.parse.urlencode({
            "action": "send", "token": token,
            "to": os.environ.get("NOTIFY_EMAIL", "htjewelry.a474@gmail.com"),
            "subject": subject, "body": text[:1500],
        })
        result = urllib.request.urlopen(f"{url_base}?{params}", timeout=30).read().decode("utf-8")
        return json.loads(result).get("success") is True
    except Exception as e:
        print(f"Email alert failed: {e}")
        return False


def notify(text):
    """Alert on every channel we have; never raises."""
    try:
        send_whatsapp(text)
    except Exception as e:
        print(f"WhatsApp alert failed: {e}")
    mail_ok = send_email("🚨 בדיקת גיבוי בית המטפלים", text)
    print(text)
    print(f"(email={'ok' if mail_ok else 'failed'})")


def append_health_log(status, details):
    try:
        with open(BACKUP_ROOT / "backup-runs.log", "a", encoding="utf-8") as f:
            f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S}\tHEALTH-{status}\t{details}\n")
    except Exception as e:
        print(f"Run log write failed: {e}")


def live_tables():
    token = os.environ.get("SUPABASE_ACCESS_TOKEN") or _read_env_file(TOKEN_FILE).get("SUPABASE_ACCESS_TOKEN")
    if not token:
        raise RuntimeError("no Supabase access token for the live table list")
    q = ("select table_name from information_schema.tables "
         "where table_schema='public' and table_type='BASE TABLE'")
    req = urllib.request.Request(
        f"https://api.supabase.com/v1/projects/{PROJECT_REF}/database/query",
        data=json.dumps({"query": q, "read_only": True}).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                 "User-Agent": "bvm-backup-health"},
        method="POST",
    )
    return {r["table_name"] for r in json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))}


def live_buckets():
    key = os.environ["SUPABASE_SERVICE_KEY"]
    base = os.environ.get("SUPABASE_URL", f"https://{PROJECT_REF}.supabase.co")
    req = urllib.request.Request(f"{base}/storage/v1/bucket", headers={"Authorization": f"Bearer {key}", "apikey": key})
    return {b["id"] for b in json.loads(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"))}


def check_contents(zip_path):
    """Return a list of Hebrew problem lines; empty list = backup is complete."""
    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
        summary = json.loads(zf.read("_summary.json").decode("utf-8")) if "_summary.json" in names else {}
    tables = {n[:-5] for n in names if "/" not in n and n.endswith(".json") and n != "_summary.json"}
    bucket_details = summary.get("bucket_details") or {}
    buckets = {n.split("/", 1)[0][len("storage_"):] for n in names if n.startswith("storage_")}
    buckets |= {b for b, c in bucket_details.items() if c is not None and c >= 0}

    problems = []
    try:
        missing = sorted(live_tables() - tables)
        if missing:
            problems.append(f"{len(missing)} טבלאות במסד שלא נכנסו לגיבוי: {', '.join(missing)}")
    except Exception as e:
        problems.append(f"לא הצלחתי לקרוא את רשימת הטבלאות החיה ({type(e).__name__}), ולכן לא נבדק אם חסרה טבלה")

    failed = [t for t, c in (summary.get("table_details") or {}).items() if c is None or c < 0]
    failed += [f"storage:{b}" for b, c in bucket_details.items() if c is None or c < 0]
    if failed:
        problems.append(f"נכשלו בגיבוי: {', '.join(failed)}")

    try:
        missing_b = sorted(live_buckets() - buckets)
        if missing_b:
            problems.append(f"תיקיות קבצים שלא נכנסו לגיבוי: {', '.join(missing_b)}")
    except Exception as e:
        problems.append(f"לא הצלחתי לקרוא את רשימת תיקיות הקבצים ({type(e).__name__})")
    return problems


def main():
    if not BACKUP_ROOT.exists():
        send_whatsapp(f"🚨 watchdog: תיקיית הגיבויים לא קיימת — {BACKUP_ROOT}")
        sys.exit(2)

    zips = sorted(BACKUP_ROOT.glob("backup_*.zip"), key=lambda f: f.stat().st_mtime, reverse=True)
    if not zips:
        send_whatsapp("🚨 watchdog: אין אף קובץ גיבוי בתיקייה. הגיבוי האוטומטי לא רץ או נכשל.")
        sys.exit(2)

    newest = zips[0]
    age = datetime.now() - datetime.fromtimestamp(newest.stat().st_mtime)
    if age > timedelta(hours=MAX_AGE_HOURS):
        last_str = datetime.fromtimestamp(newest.stat().st_mtime).strftime("%Y-%m-%d %H:%M")
        hours = int(age.total_seconds() // 3600)
        send_whatsapp(
            f"🚨 watchdog: אין גיבוי טרי ב-{MAX_AGE_HOURS} השעות האחרונות.\n"
            f"גיבוי אחרון: {last_str} (לפני {hours} שעות)\n"
            f"בדקי את BeitVmetaplim-DailyBackup ב-Task Scheduler."
        )
        sys.exit(1)

    # ── Contents check (2026-10-31, channel request 11) ──
    problems = check_contents(newest)
    if problems:
        text = ("⚠️ בדיקת גיבוי בית המטפלים: הגיבוי קיים אבל לא שלם.\n"
                f"קובץ: {newest.name}\n- " + "\n- ".join(problems))
        notify(text)
        append_health_log("PARTIAL", f"{newest.name} | " + " | ".join(problems)[:600])
        sys.exit(1)

    msg = f"OK — newest backup: {newest.name} ({int(age.total_seconds() // 3600)}h old), all live tables + buckets present"
    print(msg)
    append_health_log("OK", msg)
    sys.exit(0)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        notify(f"🚨 בדיקת הגיבוי קרסה: {type(e).__name__}: {str(e)[:150]}")
        append_health_log("FAIL", f"crashed: {type(e).__name__}")
        sys.exit(3)
