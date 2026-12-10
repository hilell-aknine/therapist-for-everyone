"""Build the audio-only version of the free practitioner lessons ("האזנה בלבד").

The lesson list is read from PRACTITIONER_MODULES in pages/course-library-v2.html, so the
audio set can never drift from the lessons the portal actually shows.

Steps (each is safe to re-run; finished files are skipped):

    py scripts/audio/build_lesson_audio.py build      # download + encode into OUT_DIR
    py scripts/audio/build_lesson_audio.py manifest   # write js/lesson-audio.js

`manifest` lists ONLY files that answer 200 at the public base URL, so the "האזנה" button
can never point at a file that is not there. Upload first, then run it.

Output: mono AAC 48 kbps, levelled to a mean of -19 dB (speech, phone speaker, car),
`+faststart` so the browser can seek without downloading the whole file.
Needs a current yt-dlp plus its challenge solver (pip install -U yt-dlp yt-dlp-ejs) and deno;
without the solver the download hangs with no error.
The files are NOT kept in git and NOT in OneDrive (about 500 MB in total).
"""
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PAGE = ROOT / "pages" / "course-library-v2.html"
MANIFEST_JS = ROOT / "js" / "lesson-audio.js"
OUT_DIR = Path(os.environ.get("LESSON_AUDIO_DIR", r"C:\AtomicBusiness\_bvm-lesson-audio"))
TMP_DIR = OUT_DIR / "_src"
BASE_URL = os.environ.get(
    "LESSON_AUDIO_BASE",
    "https://eimcudmlfjlyxjyrdcgc.supabase.co/storage/v1/object/public/lesson-audio/",
)


def run(cmd):
    """Never inherit stdin: ffmpeg and yt-dlp both wait on it forever when run unattended."""
    return subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL,
                          encoding="utf-8", errors="replace")


def lessons():
    """[(video_id, title)] in course order, from the page itself."""
    html = PAGE.read_text(encoding="utf-8")
    start = html.index("const PRACTITIONER_MODULES = [")
    end = html.index("let modules = PRACTITIONER_MODULES", start)
    block = html[start:end]
    found = re.findall(r"\{\s*id:\s*'([A-Za-z0-9_-]{11})',\s*title:\s*'((?:[^'\\]|\\.)*)'", block)
    seen, out = set(), []
    for vid, title in found:
        if vid not in seen:
            seen.add(vid)
            out.append((vid, title.replace("\\'", "'")))
    return out


def duration(path):
    r = run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
    )
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def level_gain(src):
    """dB of gain that brings the lesson to a mean level of -19 dB without clipping.

    One measuring pass plus a fixed gain. ffmpeg's `loudnorm` would be the textbook choice,
    but it took about six minutes per lesson here (five hours for the course); this takes
    seconds and evens out lesson-to-lesson level, which is all a spoken lecture needs.
    """
    r = run(["ffmpeg", "-nostdin", "-hide_banner", "-i", str(src), "-vn", "-af", "volumedetect", "-f", "null", "-"])
    mean = re.search(r"mean_volume:\s*(-?[\d.]+) dB", r.stderr or "")
    peak = re.search(r"max_volume:\s*(-?[\d.]+) dB", r.stderr or "")
    if not mean or not peak:
        return 0.0
    gain = min(-19.0 - float(mean.group(1)), -1.0 - float(peak.group(1)))
    return max(-6.0, min(12.0, gain))


def build():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    items = lessons()
    print(f"{len(items)} lessons", flush=True)
    failed = []
    for i, (vid, _title) in enumerate(items, 1):
        out = OUT_DIR / f"{vid}.m4a"
        if out.exists() and duration(out) > 60:
            print(f"[{i}/{len(items)}] {vid} exists", flush=True)
            continue
        src = next(iter(TMP_DIR.glob(f"{vid}.*")), None)
        if src is None or src.suffix == ".part":
            r = run(
                [sys.executable, "-m", "yt_dlp", "-q", "--no-warnings", "--no-playlist",
                 "--socket-timeout", "20", "--retries", "3",
                 "-f", "bestaudio[ext=m4a]/bestaudio",
                 "-o", str(TMP_DIR / f"{vid}.%(ext)s"),
                 f"https://www.youtube.com/watch?v={vid}"],
            )
            src = next((p for p in TMP_DIR.glob(f"{vid}.*") if p.suffix != ".part"), None)
            if r.returncode != 0 or src is None:
                print(f"[{i}/{len(items)}] {vid} DOWNLOAD FAILED: {r.stderr.strip()[:300]}", flush=True)
                failed.append(vid)
                continue
        part = OUT_DIR / f"{vid}.part.m4a"
        gain = level_gain(src)
        r = run(
            ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(src), "-vn",
             "-af", f"volume={gain:.1f}dB",
             "-ac", "1", "-ar", "44100", "-c:a", "aac", "-b:a", "48k",
             "-movflags", "+faststart", str(part)],
        )
        if r.returncode != 0 or duration(part) < 60:
            print(f"[{i}/{len(items)}] {vid} ENCODE FAILED: {r.stderr.strip()[:300]}", flush=True)
            failed.append(vid)
            part.unlink(missing_ok=True)
            continue
        part.replace(out)
        # The encoded file must be as long as its source, or a cut-off download ships silently.
        ds, do = duration(src), duration(out)
        if ds and abs(ds - do) > 2:
            print(f"[{i}/{len(items)}] {vid} LENGTH MISMATCH src={ds:.0f}s out={do:.0f}s", flush=True)
            failed.append(vid)
            out.unlink(missing_ok=True)
            continue
        print(f"[{i}/{len(items)}] {vid} ok {do/60:.1f} min {out.stat().st_size/1e6:.1f} MB gain {gain:+.1f} dB", flush=True)
    total = sum(p.stat().st_size for p in OUT_DIR.glob("*.m4a")) / 1e6
    print(f"done. {len(list(OUT_DIR.glob('*.m4a')))} files, {total:.0f} MB, failed: {failed or 'none'}", flush=True)
    return 1 if failed else 0


def is_live(url):
    req = urllib.request.Request(url, method="HEAD")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status == 200
    except Exception:
        return False


def manifest():
    files = {}
    missing = []
    for vid, _title in lessons():
        local = OUT_DIR / f"{vid}.m4a"
        if not local.exists() or not is_live(BASE_URL + f"{vid}.m4a"):
            missing.append(vid)
            continue
        files[vid] = round(duration(local))
    body = json.dumps(files, ensure_ascii=True, separators=(",", ":"))
    MANIFEST_JS.write_text(
        "/* GENERATED by scripts/audio/build_lesson_audio.py manifest. Do not edit by hand.\n"
        "   Audio-only version of the free practitioner lessons: video id -> length in seconds.\n"
        "   A lesson that is not listed here simply shows no \"האזנה\" button. */\n"
        f"window.LessonAudio = {{ base: {json.dumps(BASE_URL)}, files: {body} }};\n",
        encoding="utf-8", newline="\n",
    )
    print(f"manifest: {len(files)} lessons listed, {len(missing)} not live: {missing or 'none'}")
    return 0


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "build":
        sys.exit(build())
    if cmd == "manifest":
        sys.exit(manifest())
    print(__doc__)
    sys.exit(2)
