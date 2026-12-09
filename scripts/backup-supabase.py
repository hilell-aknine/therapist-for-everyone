#!/usr/bin/env python3
"""
Supabase Backup Script — Beit V'Metaplim
Backs up all tables + storage buckets to local folder with timestamps.
Sends email report via Gmail API + uploads ZIP to Google Drive.
Run daily via cron or manually: py scripts/backup-supabase.py
"""

import json
import os
import sys
import shutil
import time
import traceback
import zipfile
import urllib.request
import urllib.error
import urllib.parse
from datetime import datetime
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

# ─── Config (secrets loaded from .env.local — gitignored) ───
SUPABASE_URL = os.environ.get("SUPABASE_URL", "https://eimcudmlfjlyxjyrdcgc.supabase.co")
SERVICE_KEY = os.environ["SUPABASE_SERVICE_KEY"]

GMAIL_API_URL = os.environ["GMAIL_API_URL"]
GMAIL_API_TOKEN = os.environ["GMAIL_API_TOKEN"]
NOTIFY_EMAIL = os.environ.get("NOTIFY_EMAIL", "htjewelry.a474@gmail.com")

# WhatsApp failure alert (Green API — crm-bot instance)
GREEN_API_URL = os.environ.get("GREEN_API_URL", "https://7103.api.greenapi.com")
GREEN_API_INSTANCE = os.environ["GREEN_API_INSTANCE"]
GREEN_API_TOKEN = os.environ["GREEN_API_TOKEN"]
ALERT_PHONE = os.environ.get("ALERT_PHONE", "972549116092")

TABLES = [
    # Core CRM
    "profiles",
    "contact_requests",
    "legal_consents",
    # Learning portal
    "course_progress",
    "user_notes",
    "ai_chat_usage",
    "lessons",
    "portal_questionnaires",
    # Referrals / ambassadors
    "referrals",
    # CRM bot
    "crm_bot_phones",
    "crm_bot_access",
    "bot_utm_configs",
    "bot_automation_configs",
    "crm_activity_log",
    # Popups full system
    "popup_configs",
    "popup_events",
    "popup_dismissals",
    "popup_insights_log",
    # Game
    "nlp_game_leaderboard",
    "nlp_game_players",
    # Paid customer system (restored from _archive_* back to live names in June 2026 restore)
    "subscriptions",
    "signed_contracts",
    # Archived 2026-05-17 (renamed via migration 20260517100000_archive_dead_tables.sql).
    # Kept in backup so the rows remain captured. Move to a separate archive bucket later.
    # NOTE: _archive_subscriptions + _archive_signed_contracts were renamed BACK to
    # subscriptions/signed_contracts during the June 2026 restore — removed from this list.
    "_archive_patients",
    "_archive_therapists",
    "_archive_appointments",
    "_archive_sales_leads",
    "_archive_questionnaire_submissions",
    "_archive_crm_notes",
    "_archive_crm_payments",
    "_archive_ad_campaigns",
    "_archive_community_categories",
    "_archive_community_members",
    "_archive_community_posts",
    "_archive_community_comments",
    "_archive_community_likes",
    "_archive_matches",
    # Added 2026-10-31 (channel request 11): 29 live tables that were never backed up.
    # Courses + access
    "courses",
    "course_access",
    # Learning signals
    "lesson_completion_events",
    "portal_visits",
    "master_sales_events",
    # AI assistant
    "ai_chat_messages",
    # Study buddy ("ללמוד עם חבר")
    "study_buddy_prefs",
    "study_buddy_requests",
    "study_buddy_settings",
    "study_buddy_notifications",
    "buddy_event_log",
    "buddy_request_archive",
    # Practice with Ram ("תרגול עם רם")
    "sim_scenarios",
    "sim_sessions",
    "sim_turns",
    # Messaging + retention
    "welcome_queue",
    "retention_messages",
    "retention_optouts",
    # Automations
    "automation_rules",
    "automation_runs",
    # Marketing / attribution
    "capi_event_queue",
    "lead_attribution",
    "lead_intake",
    "meta_campaign_spend_daily",
    "meta_campaign_to_utm",
    # Demos + misc
    "demo_sessions",
    "demo_handoffs",
    "brain_notes",
    "product_settings",
    # Learner emails + consent records (flagged missing by the health check since 2026-12-08)
    "learner_email_settings",
    "learner_emails",
    "learner_email_optouts",
    "marketing_consents",
    "product_access",
    # MCP server (2026-12-09): audit log, blocked addresses, master interest notes
    "mcp_audit_log",
    "email_suppressions",
    "master_interest",
]

STORAGE_BUCKETS = [
    "workbooks",
    "contracts",
    "therapist-documents",
    "community-images",
    "legal-docs",
    "automation-assets",
    "ig-publishing",
]

# Backup root — OFF OneDrive (2026-06-03): patient PII must NOT sync to cloud.
# Off-site redundancy is preserved via the Google Drive upload below (DRIVE_FOLDER_NAME).
BACKUP_ROOT = Path(r"C:\AtomicBusiness\backups\beit-vmetaplim-backups")

# Keep last N backups (reduced 30→14: each snapshot ~130MB; Drive holds the rest)
MAX_BACKUPS = 14

# Google Drive folder name for backups
DRIVE_FOLDER_NAME = "beit-vmetaplim-backups"


def send_whatsapp_alert(message):
    """Send a WhatsApp alert to Hillel via Green API. Best-effort, never raises."""
    try:
        url = f"{GREEN_API_URL}/waInstance{GREEN_API_INSTANCE}/sendMessage/{GREEN_API_TOKEN}"
        body = json.dumps({
            "chatId": f"{ALERT_PHONE}@c.us",
            "message": message,
        }).encode("utf-8")
        req = urllib.request.Request(url, data=body, method="POST", headers={
            "Content-Type": "application/json",
        })
        urllib.request.urlopen(req, timeout=15).read()
        return True
    except Exception as e:
        print(f"  ⚠ WhatsApp alert failed: {e}")
        return False


def append_run_log(status, details):
    """Append one line per run to backups/backup-runs.log."""
    try:
        BACKUP_ROOT.mkdir(parents=True, exist_ok=True)
        log_path = BACKUP_ROOT / "backup-runs.log"
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        line = f"{ts}\t{status}\t{details}\n"
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception as e:
        print(f"  ⚠ Run log write failed: {e}")


def record_run_in_db(status, details, table_details=None, total_rows=None, zip_name=None):
    """Write one row to public.backup_runs so the portal's MCP server (backup_status tool)
    can answer "when did the backup last run and what was in it". Best-effort, never raises."""
    try:
        table_details = table_details or {}
        body = json.dumps({
            "status": status,
            "tables": table_details,
            "tables_ok": sum(1 for v in table_details.values() if v >= 0) if table_details else None,
            "tables_total": len(table_details) if table_details else None,
            "total_rows": total_rows,
            "zip_name": zip_name,
            "details": (details or "")[:500],
        }).encode("utf-8")
        req = urllib.request.Request(f"{SUPABASE_URL}/rest/v1/backup_runs", data=body, method="POST", headers={
            "apikey": SERVICE_KEY,
            "Authorization": f"Bearer {SERVICE_KEY}",
            "Content-Type": "application/json",
            "Content-Profile": "public",
            "Prefer": "return=minimal",
        })
        urllib.request.urlopen(req, timeout=20).read()
    except Exception as e:
        print(f"  ⚠ backup_runs write failed: {e}")


def api_request(url, headers=None):
    """Make GET request and return parsed JSON."""
    if headers is None:
        headers = {}
    headers.update({
        "Authorization": f"Bearer {SERVICE_KEY}",
        "apikey": SERVICE_KEY,
        "Accept-Profile": "public",
    })
    req = urllib.request.Request(url, headers=headers)
    try:
        resp = urllib.request.urlopen(req)
        return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8") if e.fp else ""
        print(f"  ERROR {e.code}: {body[:200]}")
        return None


def backup_table(table_name, backup_dir):
    """Download all rows from a table and save as JSON. Returns row count or -1 on failure."""
    print(f"  📋 {table_name}...", end=" ", flush=True)

    all_rows = []
    offset = 0
    page_size = 1000

    while True:
        url = f"{SUPABASE_URL}/rest/v1/{table_name}?select=*&limit={page_size}&offset={offset}"
        data = api_request(url)
        if data is None:
            print("FAILED")
            return -1
        all_rows.extend(data)
        if len(data) < page_size:
            break
        offset += page_size

    filepath = backup_dir / f"{table_name}.json"
    with open(filepath, "w", encoding="utf-8") as f:
        json.dump(all_rows, f, ensure_ascii=False, indent=2, default=str)

    print(f"{len(all_rows)} rows")
    return len(all_rows)


def list_live_buckets():
    """Return the ids of every storage bucket that exists right now (service role).

    Added 2026-10-31: the static STORAGE_BUCKETS list had drifted — 'booklets' and
    'game-data' existed live and were never backed up. Returns None on failure so the
    caller falls back to the static list instead of silently backing up nothing.
    """
    req = urllib.request.Request(f"{SUPABASE_URL}/storage/v1/bucket", headers={
        "Authorization": f"Bearer {SERVICE_KEY}",
        "apikey": SERVICE_KEY,
    })
    try:
        data = json.loads(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"))
        return sorted(b["id"] for b in data if b.get("id"))
    except Exception as e:
        print(f"  ⚠ bucket discovery failed: {e}")
        return None


def _storage_list(bucket_name, prefix):
    """List one 'folder' level of a bucket, paging past the 1000-item limit."""
    items = []
    offset = 0
    while True:
        req = urllib.request.Request(
            f"{SUPABASE_URL}/storage/v1/object/list/{bucket_name}",
            data=json.dumps({"prefix": prefix, "limit": 1000, "offset": offset}).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {SERVICE_KEY}",
                "apikey": SERVICE_KEY,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        page = json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
        items.extend(page)
        if len(page) < 1000:
            return items
        offset += 1000


def backup_storage_bucket(bucket_name, backup_dir):
    """Download every file in a bucket, including files inside sub-folders.

    Returns the file count, or -1 if the bucket could not be listed or a file failed.
    (Before 2026-10-31 only the top level was read: an entry with id=None is a
    folder and was skipped, so 9 of 15 files in 'workbooks' were never backed up.)
    """
    print(f"  📦 bucket:{bucket_name}...", end=" ", flush=True)

    bucket_dir = backup_dir / f"storage_{bucket_name}"
    bucket_dir.mkdir(exist_ok=True)

    count = 0
    failed = 0
    pending = [""]
    try:
        while pending:
            prefix = pending.pop()
            for item in _storage_list(bucket_name, prefix):
                name = item.get("name", "")
                if not name:
                    continue
                full = f"{prefix}/{name}" if prefix else name
                if item.get("id") is None:  # a folder: descend into it
                    pending.append(full)
                    continue
                dl_req = urllib.request.Request(
                    f"{SUPABASE_URL}/storage/v1/object/{bucket_name}/{urllib.parse.quote(full)}",
                    headers={"Authorization": f"Bearer {SERVICE_KEY}", "apikey": SERVICE_KEY},
                )
                try:
                    data = urllib.request.urlopen(dl_req, timeout=120).read()
                    file_path = bucket_dir / full
                    file_path.parent.mkdir(parents=True, exist_ok=True)
                    with open(file_path, "wb") as f:
                        f.write(data)
                    count += 1
                except urllib.error.HTTPError:
                    failed += 1
                    print(f"\n    ⚠ Failed: {full}", end="")
    except urllib.error.HTTPError as e:
        print(f"FAILED ({e.code})")
        return -1

    if failed:
        print(f" {count} files, {failed} FAILED")
        return -1
    print(f"{count} files")
    return count


def backup_auth_users(backup_dir):
    """Backup auth.users via admin API."""
    print("  👤 auth.users...", end=" ", flush=True)

    all_users = []
    page = 1

    while True:
        url = f"{SUPABASE_URL}/auth/v1/admin/users?page={page}&per_page=50"
        data = api_request(url)
        if data is None:
            print("FAILED")
            return 0
        users = data.get("users", [])
        if not users:
            break
        all_users.extend(users)
        page += 1

    filepath = backup_dir / "auth_users.json"
    with open(filepath, "w", encoding="utf-8") as f:
        json.dump(all_users, f, ensure_ascii=False, indent=2, default=str)

    print(f"{len(all_users)} users")
    return len(all_users)


def create_zip(backup_dir, timestamp):
    """Create a ZIP archive of the backup folder."""
    zip_path = BACKUP_ROOT / f"backup_{timestamp}.zip"
    print(f"\n[ZIP] Creating {zip_path.name}...", end=" ", flush=True)

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for file in backup_dir.rglob("*"):
            if file.is_file():
                zf.write(file, file.relative_to(backup_dir))

    size_mb = zip_path.stat().st_size / (1024 * 1024)
    print(f"{size_mb:.1f} MB")
    return zip_path


def upload_to_drive(zip_path):
    """Upload ZIP to Google Drive via GWS CLI."""
    gws = Path.home() / "tools" / "gws" / "gws.exe"
    if not gws.exists():
        print("  ⚠ GWS CLI not found, skipping Drive upload")
        return False

    print(f"\n[Drive] Uploading {zip_path.name}...", end=" ", flush=True)

    import subprocess

    # Find or create backup folder
    result = subprocess.run(
        [str(gws), "drive", "files", "list", "--params",
         json.dumps({"q": f"name = '{DRIVE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false", "pageSize": 1})],
        capture_output=True, text=True, encoding="utf-8"
    )

    folder_id = None
    try:
        data = json.loads(result.stdout)
        files = data.get("files", [])
        if files:
            folder_id = files[0]["id"]
    except (json.JSONDecodeError, KeyError):
        pass

    if not folder_id:
        # Create folder
        result = subprocess.run(
            [str(gws), "drive", "files", "create", "--json",
             json.dumps({"name": DRIVE_FOLDER_NAME, "mimeType": "application/vnd.google-apps.folder"})],
            capture_output=True, text=True, encoding="utf-8"
        )
        try:
            data = json.loads(result.stdout)
            folder_id = data.get("id")
        except (json.JSONDecodeError, KeyError):
            print("FAILED (couldn't create folder)")
            return False

    if not folder_id:
        print("FAILED (no folder)")
        return False

    # Upload file
    result = subprocess.run(
        [str(gws), "drive", "files", "create",
         "--json", json.dumps({"name": zip_path.name, "parents": [folder_id]}),
         "--upload", str(zip_path)],
        capture_output=True, text=True, encoding="utf-8"
    )

    try:
        data = json.loads(result.stdout)
        if data.get("id"):
            print(f"OK (id: {data['id'][:12]}...)")
            return True
        elif data.get("error"):
            print(f"FAILED ({data['error'].get('message', 'unknown')})")
            return False
    except (json.JSONDecodeError, KeyError):
        pass

    print("FAILED")
    return False


def send_email_report(timestamp, total_rows, total_files, table_details, drive_ok):
    """Send backup report via Gmail Apps Script API."""
    print(f"\n[Email] Sending report to {NOTIFY_EMAIL}...", end=" ", flush=True)

    # Build table rows for the report
    table_html = ""
    for name, count in table_details.items():
        color = "#28a745" if count > 0 else ("#dc3545" if count == -1 else "#6c757d")
        status = f"{count} rows" if count >= 0 else "FAILED"
        table_html += f"<tr><td style='padding:4px 12px;border-bottom:1px solid #eee;'>{name}</td><td style='padding:4px 12px;border-bottom:1px solid #eee;color:{color};font-weight:600;'>{status}</td></tr>"

    drive_status = "✅ הועלה ל-Google Drive" if drive_ok else "⚠️ לא הועלה ל-Drive (GWS לא מחובר)"

    # Keep HTML compact to fit URL length limits
    lines = "\n".join([f"{name}: {count} rows" if count >= 0 else f"{name}: FAILED" for name, count in table_details.items()])
    html_body = f"<div dir='rtl' style='font-family:Heebo,sans-serif;'><h2>גיבוי בית המטפלים — {timestamp}</h2><p><b>{total_rows}</b> שורות | <b>{total_files}</b> קבצים</p><p>{drive_status}</p><pre>{lines}</pre></div>"

    # Apps Script action is 'send' with an 'html' param (NOT 'sendEmail'/'htmlBody'
    # — those returned {"success":false,"error":"Unknown action"} and the old
    # substring check counted that as OK, so reports silently never sent).
    params = urllib.parse.urlencode({
        "action": "send",
        "token": GMAIL_API_TOKEN,
        "to": NOTIFY_EMAIL,
        "subject": f"גיבוי בית המטפלים — {timestamp} — {total_rows} שורות",
        "body": f"גיבוי בית המטפלים {timestamp}: {total_rows} שורות, {total_files} קבצים.",
        "html": html_body,
    })

    url = f"{GMAIL_API_URL}?{params}"
    req = urllib.request.Request(url)

    try:
        resp = urllib.request.urlopen(req)
        result = resp.read().decode("utf-8")
        try:
            ok = json.loads(result).get("success") is True
        except ValueError:
            ok = False
        if ok:
            print("OK")
            return True
        else:
            print(f"FAILED ({result[:100]})")
            return False
    except Exception as e:
        print(f"FAILED ({e})")
        return False


def cleanup_old_backups():
    """Keep only the last MAX_BACKUPS backup folders."""
    if not BACKUP_ROOT.exists():
        return

    # Clean folders
    dirs = sorted([d for d in BACKUP_ROOT.iterdir() if d.is_dir()], reverse=True)
    for old_dir in dirs[MAX_BACKUPS:]:
        shutil.rmtree(old_dir)
        print(f"  🗑 Deleted old backup: {old_dir.name}")

    # Clean old ZIP files too
    zips = sorted([f for f in BACKUP_ROOT.glob("backup_*.zip")], key=lambda f: f.stat().st_mtime, reverse=True)
    for old_zip in zips[MAX_BACKUPS:]:
        old_zip.unlink()
        print(f"  🗑 Deleted old ZIP: {old_zip.name}")


def check_connectivity():
    """Preflight: verify Supabase is reachable (DNS + TCP). Raises URLError if not.

    Without this, a dead network gets swallowed by the per-table try/excepts and
    the run ends as a useless 0-row PARTIAL instead of triggering the retry loop.
    An HTTPError (e.g. 401) means the host resolved and responded — that's fine.
    """
    url = f"{SUPABASE_URL}/rest/v1/"
    try:
        urllib.request.urlopen(urllib.request.Request(url, headers={"apikey": SERVICE_KEY}), timeout=20)
    except urllib.error.HTTPError:
        pass  # reachable — auth/status irrelevant for the preflight


def main():
    check_connectivity()
    timestamp = datetime.now().strftime("%Y-%m-%d_%H-%M")
    backup_dir = BACKUP_ROOT / timestamp
    backup_dir.mkdir(parents=True, exist_ok=True)

    print(f"{'='*50}")
    print(f"🔒 Supabase Backup — {timestamp}")
    print(f"📁 Saving to: {backup_dir}")
    print(f"{'='*50}")

    total_rows = 0
    total_files = 0
    table_details = {}
    failed_tables = []

    # 1. Auth users
    print("\n[1/5] Auth Users")
    try:
        auth_count = backup_auth_users(backup_dir)
    except Exception as e:
        print(f"  ⚠ auth.users backup failed: {e}")
        auth_count = -1
    if auth_count > 0:
        total_rows += auth_count
    table_details["auth_users"] = auth_count
    if auth_count < 0:
        failed_tables.append("auth_users")

    # 2. Database tables
    print(f"\n[2/5] Database Tables ({len(TABLES)})")
    for table in TABLES:
        try:
            count = backup_table(table, backup_dir)
        except Exception as e:
            print(f"  ⚠ {table} crashed: {e}")
            count = -1
        if count >= 0:
            total_rows += count
        table_details[table] = count
        if count < 0:
            failed_tables.append(table)

    # 3. Storage buckets
    live_buckets = list_live_buckets()
    buckets = sorted(set(STORAGE_BUCKETS) | set(live_buckets or []))
    print(f"\n[3/5] Storage Buckets ({len(buckets)})")
    bucket_details = {}
    for bucket in buckets:
        try:
            n = backup_storage_bucket(bucket, backup_dir)
        except Exception as e:
            print(f"  ⚠ bucket {bucket} crashed: {e}")
            n = -1
        bucket_details[bucket] = n
        if n >= 0:
            total_files += n
        else:
            failed_tables.append(f"storage:{bucket}")
    if live_buckets is None:
        failed_tables.append("storage:discovery")

    # 4. Write summary
    summary = {
        "timestamp": timestamp,
        "tables": TABLES,
        "buckets": buckets,
        "total_rows": total_rows,
        "total_files": total_files,
        "table_details": table_details,
        "bucket_details": bucket_details,
    }
    with open(backup_dir / "_summary.json", "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    # 5. Create ZIP
    zip_path = create_zip(backup_dir, timestamp)

    # 6. Upload to Google Drive
    print("\n[4/5] Google Drive Upload")
    drive_ok = upload_to_drive(zip_path)

    # 7. Send email report
    print("\n[5/5] Email Report")
    send_email_report(timestamp, total_rows, total_files, table_details, drive_ok)

    # 8. Cleanup old backups
    print(f"\n[Cleanup] Keeping last {MAX_BACKUPS} backups")
    cleanup_old_backups()

    print(f"\n{'='*50}")
    print(f"✅ Backup complete: {total_rows} rows + {total_files} files")
    print(f"📁 Local: {backup_dir}")
    print(f"☁️  Drive: {'OK' if drive_ok else 'Skipped'}")
    print(f"📧 Email: {NOTIFY_EMAIL}")
    if failed_tables:
        print(f"⚠️  Tables failed: {', '.join(failed_tables)}")
    print(f"{'='*50}")

    # Run log + partial-failure alert
    ok_count = len(TABLES) + 1 - len(failed_tables)  # +1 for auth_users
    total_count = len(TABLES) + 1
    if failed_tables:
        append_run_log("PARTIAL", f"{ok_count}/{total_count} tables OK | failed: {','.join(failed_tables)} | zip: {zip_path.name}")
        record_run_in_db("PARTIAL", f"failed: {','.join(failed_tables)}", table_details, total_rows, zip_path.name)
        send_whatsapp_alert(
            f"⚠️ גיבוי בית המטפלים הצליח חלקית ({timestamp})\n"
            f"{ok_count}/{total_count} טבלאות נשמרו.\n"
            f"נכשלו: {', '.join(failed_tables)}\n"
            f"ZIP: {zip_path.name}"
        )
    else:
        append_run_log("OK", f"{ok_count}/{total_count} tables | {total_rows} rows | zip: {zip_path.name}")
        record_run_in_db("OK", f"{ok_count}/{total_count} tables", table_details, total_rows, zip_path.name)


def _safe_stdout():
    """Reconfigure stdout to UTF-8 if possible (fails silently under Task Scheduler)."""
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


# Retry policy for transient network failures (e.g. Wi-Fi not yet up at 07:00 wake —
# caused repeated "getaddrinfo failed" fatals). The 3×60s (~2 min) window was too
# short: after a Modern-Standby wake the network can take 5-10 min to come up, which
# caused 7 terminal FAIL days out of 21 (three multi-day backup gaps) through 2026-07.
# 10×90s gives a ~13.5 min window, still well before the 09:00 health-check watchdog.
MAX_ATTEMPTS = 10
RETRY_DELAY_SECONDS = 90
# Errors that mean "network not ready, try again" — URLError covers DNS (gaierror);
# TimeoutError/ConnectionError cover a half-up stack that resolves but stalls/resets.
_TRANSIENT_NET_ERRORS = (urllib.error.URLError, TimeoutError, ConnectionError)


if __name__ == "__main__":
    _safe_stdout()
    try:
        for attempt in range(1, MAX_ATTEMPTS + 1):
            try:
                main()
                break
            except _TRANSIENT_NET_ERRORS as e:
                # An HTTPError means the host DID respond — that's not a connectivity
                # problem, so don't burn the retry budget on it; fail fast.
                if isinstance(e, urllib.error.HTTPError) or attempt >= MAX_ATTEMPTS:
                    raise
                print(f"\n⚠ Network error (attempt {attempt}/{MAX_ATTEMPTS}): {e} — retrying in {RETRY_DELAY_SECONDS}s...")
                append_run_log("RETRY", f"attempt {attempt}/{MAX_ATTEMPTS}: {type(e).__name__}: {str(e)[:150]} | retrying in {RETRY_DELAY_SECONDS}s")
                time.sleep(RETRY_DELAY_SECONDS)
    except Exception as e:
        tb = traceback.format_exc()
        print(f"\n❌ FATAL: {e}\n{tb}")
        ts = datetime.now().strftime("%Y-%m-%d_%H-%M")
        append_run_log("FAIL", f"fatal: {type(e).__name__}: {str(e)[:200]}")
        record_run_in_db("FAIL", f"fatal: {type(e).__name__}: {str(e)[:200]}")
        send_whatsapp_alert(
            f"🚨 גיבוי בית המטפלים נכשל לחלוטין ({ts})\n"
            f"{type(e).__name__}: {str(e)[:200]}"
        )
        sys.exit(1)
