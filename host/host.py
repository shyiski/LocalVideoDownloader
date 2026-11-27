#!/usr/bin/env python3
"""Cross-platform Native Messaging host for Local Video Downloader.

Started on demand by Brave/Chrome/Edge over stdin/stdout (4-byte little-endian
framing) and exits automatically once the browser closes the Native Messaging port.
"""

import json
import logging
import os
import re
import shutil
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

DEFAULT_FFMPEG = "/usr/local/bin/ffmpeg"
DOWNLOADS_DIR = Path.home() / "Downloads"
LOG_PATH = Path.home() / "LocalVideoDownloader" / "host.log"

LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
logging.basicConfig(
    filename=str(LOG_PATH),
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)

send_lock = threading.Lock()
cancel_flags: dict[str, threading.Event] = {}
active_procs: dict[str, subprocess.Popen] = {}
active_threads: list[threading.Thread] = []


def configure_binary_stdio() -> None:
    """Ensure raw binary stdin/stdout on Windows so framing bytes are untouched."""
    if sys.platform == "win32":
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)


def popen_kwargs() -> dict:
    if sys.platform == "win32":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


def find_ffmpeg() -> str | None:
    candidates = [
        os.environ.get("LOCAL_VIDEO_DOWNLOADER_FFMPEG"),
        shutil.which("ffmpeg"),
        DEFAULT_FFMPEG,
    ]
    if sys.platform == "win32":
        candidates.extend([
            r"C:\ffmpeg\bin\ffmpeg.exe",
            str(Path.home() / "scoop" / "shims" / "ffmpeg.exe"),
            r"C:\ProgramData\chocolatey\bin\ffmpeg.exe",
        ])
    else:
        candidates.extend([
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
        ])

    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def find_ffprobe(ffmpeg_bin: str) -> str | None:
    probe_name = "ffprobe.exe" if sys.platform == "win32" else "ffprobe"
    sibling = str(Path(ffmpeg_bin).with_name(probe_name))
    if os.path.isfile(sibling) and os.access(sibling, os.X_OK):
        return sibling
    return shutil.which("ffprobe")


def read_message() -> dict | None:
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0 or msg_len > 16 * 1024 * 1024:
        return None
    payload = sys.stdin.buffer.read(msg_len)
    if len(payload) < msg_len:
        return None
    return json.loads(payload.decode("utf-8"))


def send_message(obj: dict) -> None:
    encoded = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    header = struct.pack("<I", len(encoded))
    with send_lock:
        try:
            sys.stdout.buffer.write(header)
            sys.stdout.buffer.write(encoded)
            sys.stdout.buffer.flush()
        except BrokenPipeError:
            pass


def sanitize_filename(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n]+', "_", name or "video").strip(" .")
    return cleaned[:120] if cleaned else "video"


def unique_output_path(base_name: str, ext: str) -> Path:
    DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    safe_base = sanitize_filename(base_name)
    safe_ext = re.sub(r"[^a-zA-Z0-9]+", "", ext or "mp4") or "mp4"
    candidate = DOWNLOADS_DIR / f"{safe_base}.{safe_ext}"
    counter = 1
    while candidate.exists():
        candidate = DOWNLOADS_DIR / f"{safe_base} ({counter}).{safe_ext}"
        counter += 1
    return candidate


def filter_headers(headers: dict) -> dict[str, str]:
    allowed = {"referer", "origin", "user-agent", "cookie", "authorization", "accept-language"}
    out: dict[str, str] = {}
    for k, v in (headers or {}).items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        if k.lower() in allowed and v.strip():
            out[k] = v.replace("\r", "").replace("\n", "")
    return out


def build_ffmpeg_input_args(url: str, headers: dict[str, str]) -> list[str]:
    args: list[str] = []
    ua = next((v for k, v in headers.items() if k.lower() == "user-agent"), None)
    if ua:
        args.extend(["-user_agent", ua])
    hdr_lines = "".join(f"{k}: {v}\r\n" for k, v in headers.items() if k.lower() != "user-agent")
    if hdr_lines:
        args.extend(["-headers", hdr_lines])
    args.extend([
        "-protocol_whitelist",
        "file,http,https,tcp,tls,crypto,data",
        "-i",
        url,
    ])
    return args


def probe_duration_seconds(ffprobe_bin: str | None, url: str, headers: dict[str, str]) -> float:
    if not ffprobe_bin:
        return 0.0
    cmd = [ffprobe_bin, "-v", "error", "-show_entries", "format=duration", "-of", "json"]
    ua = next((v for k, v in headers.items() if k.lower() == "user-agent"), None)
    if ua:
        cmd.extend(["-user_agent", ua])
    hdr_lines = "".join(f"{k}: {v}\r\n" for k, v in headers.items() if k.lower() != "user-agent")
    if hdr_lines:
        cmd.extend(["-headers", hdr_lines])
    cmd.append(url)
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=10, **popen_kwargs())
        if res.returncode == 0:
            data = json.loads(res.stdout or "{}")
            dur = float(data.get("format", {}).get("duration") or 0.0)
            return dur if dur > 0 else 0.0
    except Exception:
        pass
    return 0.0


def download_direct(job_id: str, url: str, headers: dict[str, str], dest: Path, cancel_ev: threading.Event) -> None:
    part_path = dest.with_name(f".lvd_{job_id}_{dest.name}.part")
    req = urllib.request.Request(url, headers=headers)
    ctx = ssl.create_default_context()
    downloaded = 0
    last_emit = 0.0

    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as resp:
            total = int(resp.headers.get("Content-Length") or 0)
            with open(part_path, "wb") as fh:
                while not cancel_ev.is_set():
                    chunk = resp.read(64 * 1024)
                    if not chunk:
                        break
                    fh.write(chunk)
                    downloaded += len(chunk)
                    now = time.monotonic()
                    if now - last_emit >= 0.25:
                        pct = (downloaded / total * 100.0) if total > 0 else 0.0
                        send_message({
                            "event": "progress",
                            "job_id": job_id,
                            "phase": "downloading",
                            "percent": round(pct, 1),
                            "downloaded_bytes": downloaded,
                            "total_bytes": total,
                        })
                        last_emit = now

        if cancel_ev.is_set():
            part_path.unlink(missing_ok=True)
            send_message({"event": "error", "job_id": job_id, "cancelled": True, "error": "Cancelled by user"})
            return

        part_path.replace(dest)
        send_message({
            "event": "done",
            "job_id": job_id,
            "output_path": str(dest),
            "total_bytes": downloaded,
        })
    except Exception as exc:
        part_path.unlink(missing_ok=True)
        logging.exception("Direct download failed for %s", job_id)
        send_message({"event": "error", "job_id": job_id, "error": str(exc)})


def download_with_ffmpeg(
    job_id: str,
    url: str,
    audio_url: str,
    headers: dict[str, str],
    dest: Path,
    cancel_ev: threading.Event,
) -> None:
    ffmpeg_bin = find_ffmpeg()
    if not ffmpeg_bin:
        send_message({"event": "error", "job_id": job_id, "error": "ffmpeg not found on system"})
        return

    ffprobe_bin = find_ffprobe(ffmpeg_bin)
    duration = probe_duration_seconds(ffprobe_bin, url, headers)
    tmp_path = dest.with_name(f".lvd_{job_id}.{dest.suffix.lstrip('.')}")

    cmd = [
        ffmpeg_bin,
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-stats_period",
        "0.4",
        "-progress",
        "pipe:1",
    ]
    cmd.extend(build_ffmpeg_input_args(url, headers))
    if audio_url and audio_url.startswith(("http://", "https://")) and audio_url != url:
        cmd.extend(build_ffmpeg_input_args(audio_url, headers))
        cmd.extend(["-map", "0:v:0?", "-map", "1:a:0?"])

    cmd.extend(["-c", "copy"])
    if dest.suffix.lower() == ".mp4":
        cmd.extend(["-movflags", "+faststart"])
    cmd.append(str(tmp_path))

    logging.info("Running ffmpeg for job %s -> %s (dual_audio=%s)", job_id, dest, bool(audio_url))
    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            **popen_kwargs(),
        )
        active_procs[job_id] = proc
        stats: dict[str, str] = {}

        assert proc.stdout is not None
        for line in proc.stdout:
            if cancel_ev.is_set():
                proc.terminate()
                break
            line = line.strip()
            if "=" not in line:
                continue
            k, v = line.split("=", 1)
            stats[k] = v
            if k == "progress":
                out_us = int(stats.get("out_time_us") or 0) if stats.get("out_time_us", "").isdigit() else 0
                total_size = int(stats.get("total_size") or 0) if stats.get("total_size", "").isdigit() else 0
                speed = stats.get("speed", "").strip()
                pct = ((out_us / 1_000_000.0) / duration * 100.0) if duration > 0 else 0.0
                send_message({
                    "event": "progress",
                    "job_id": job_id,
                    "phase": "muxing" if v == "end" else "downloading",
                    "percent": round(min(99.5, pct), 1),
                    "downloaded_bytes": total_size,
                    "speed": speed if speed and speed != "N/A" else "",
                })

        rc = proc.wait()
        stderr_text = proc.stderr.read().strip() if proc.stderr else ""
        active_procs.pop(job_id, None)

        if cancel_ev.is_set():
            tmp_path.unlink(missing_ok=True)
            send_message({"event": "error", "job_id": job_id, "cancelled": True, "error": "Cancelled by user"})
            return

        if rc != 0 or not tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
            msg = stderr_text.splitlines()[-1] if stderr_text else f"ffmpeg exited with code {rc}"
            logging.error("ffmpeg error (%s): %s", job_id, stderr_text)
            send_message({"event": "error", "job_id": job_id, "error": msg})
            return

        final_size = tmp_path.stat().st_size
        tmp_path.replace(dest)
        send_message({
            "event": "done",
            "job_id": job_id,
            "output_path": str(dest),
            "total_bytes": final_size,
        })
    except Exception as exc:
        tmp_path.unlink(missing_ok=True)
        active_procs.pop(job_id, None)
        logging.exception("ffmpeg job failed for %s", job_id)
        send_message({"event": "error", "job_id": job_id, "error": str(exc)})


def handle_download(msg: dict) -> None:
    job_id = str(msg.get("job_id") or "")
    url = str(msg.get("url") or "")
    audio_url = str(msg.get("audio_url") or "")
    kind = str(msg.get("kind") or "direct")
    ext = str(msg.get("ext") or "mp4")
    filename = str(msg.get("filename") or "video")
    headers = filter_headers(msg.get("headers") or {})

    if not job_id or not url.startswith(("http://", "https://")):
        send_message({"event": "error", "job_id": job_id, "error": "Invalid URL or job_id"})
        return

    dest = unique_output_path(filename, ext)
    cancel_ev = threading.Event()
    cancel_flags[job_id] = cancel_ev

    def worker() -> None:
        try:
            if kind in ("hls", "dash"):
                download_with_ffmpeg(job_id, url, audio_url, headers, dest, cancel_ev)
            else:
                download_direct(job_id, url, headers, dest, cancel_ev)
        finally:
            cancel_flags.pop(job_id, None)

    t = threading.Thread(target=worker, daemon=False)
    active_threads.append(t)
    t.start()


def handle_ping() -> None:
    ffmpeg_bin = find_ffmpeg()
    version = ""
    if ffmpeg_bin:
        try:
            out = subprocess.check_output([ffmpeg_bin, "-version"], text=True, timeout=3, **popen_kwargs())
            first = out.splitlines()[0] if out else ""
            m = re.search(r"ffmpeg version\s+([^\s]+)", first)
            version = f"ffmpeg {m.group(1)}" if m else "ffmpeg"
        except Exception:
            version = "ffmpeg"
    send_message({
        "event": "pong",
        "ok": bool(ffmpeg_bin),
        "ffmpeg_version": version,
        "downloads_dir": str(DOWNLOADS_DIR),
    })


def handle_reveal(msg: dict) -> None:
    raw = str(msg.get("path") or "")
    try:
        target = Path(raw).resolve()
        if target.exists() and target.is_relative_to(DOWNLOADS_DIR.resolve()):
            if sys.platform == "darwin":
                subprocess.Popen(["open", "-R", str(target)])
            elif sys.platform == "win32":
                subprocess.Popen(["explorer", f"/select,{target}"])
            else:
                subprocess.Popen(["xdg-open", str(target.parent)])
            send_message({"event": "revealed", "ok": True})
            return
    except Exception:
        pass
    send_message({"event": "revealed", "ok": False})


def main() -> None:
    configure_binary_stdio()
    logging.info("Native messaging host started (platform=%s)", sys.platform)
    try:
        while True:
            msg = read_message()
            if msg is None:
                break
            action = msg.get("action")
            if action == "ping":
                handle_ping()
            elif action == "download":
                handle_download(msg)
            elif action == "cancel":
                jid = str(msg.get("job_id") or "")
                if jid in cancel_flags:
                    cancel_flags[jid].set()
                proc = active_procs.get(jid)
                if proc:
                    proc.terminate()
            elif action == "reveal":
                handle_reveal(msg)
    finally:
        for t in active_threads:
            if t.is_alive():
                t.join(timeout=2)
        logging.info("Native messaging host exited")


if __name__ == "__main__":
    main()
