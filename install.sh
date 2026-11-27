#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS_NAME="$(uname -s)"
HOST_NAME="com.local.video_downloader"
INSTALL_DIR="$HOME/LocalVideoDownloader"
MANIFEST_PATH="$SCRIPT_DIR/extension/manifest.json"
HOST_SRC="$SCRIPT_DIR/host/host.py"
HOST_DST="$INSTALL_DIR/host.py"

PYTHON_BIN="$(command -v python3 || true)"
if [[ -z "$PYTHON_BIN" ]]; then
  echo "Error: python3 not found in PATH." >&2
  exit 1
fi

FFMPEG_BIN="$(command -v ffmpeg || true)"
if [[ -z "$FFMPEG_BIN" ]]; then
  for p in /opt/homebrew/bin/ffmpeg /usr/local/bin/ffmpeg /usr/bin/ffmpeg; do
    if [[ -x "$p" ]]; then
      FFMPEG_BIN="$p"
      break
    fi
  done
fi

if [[ -z "$FFMPEG_BIN" ]]; then
  echo "Warning: ffmpeg not found. Install it (macOS: brew install ffmpeg, Linux: sudo apt install ffmpeg)." >&2
  FFMPEG_BIN="/usr/bin/ffmpeg"
fi

echo "==> Installing local host ($OS_NAME) to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
cp "$HOST_SRC" "$HOST_DST"

"$PYTHON_BIN" - "$HOST_DST" "$PYTHON_BIN" "$FFMPEG_BIN" <<'PY'
import pathlib, sys

host_path = pathlib.Path(sys.argv[1])
py_bin = sys.argv[2]
ff_bin = sys.argv[3]

text = host_path.read_text(encoding="utf-8")
lines = text.splitlines(keepends=True)
if lines and lines[0].startswith("#!"):
    lines[0] = f"#!{py_bin}\n"
text = "".join(lines)
text = text.replace('DEFAULT_FFMPEG = "/usr/local/bin/ffmpeg"', f'DEFAULT_FFMPEG = "{ff_bin}"', 1)
host_path.write_text(text, encoding="utf-8")
PY

chmod +x "$HOST_DST"

EXT_ID="$("$PYTHON_BIN" - "$MANIFEST_PATH" <<'PY'
import base64, hashlib, json, pathlib, sys

manifest = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
key_b64 = manifest.get("key", "").strip()
if not key_b64:
    raise SystemExit("Missing 'key' field in manifest.json")
der = base64.b64decode(key_b64)
digest = hashlib.sha256(der).digest()[:16]
ext_id = "".join(chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0xF)) for b in digest)
print(ext_id)
PY
)"

echo "==> Extension ID: $EXT_ID"

BROWSER_DIRS=()
if [[ "$OS_NAME" == "Darwin" ]]; then
  BROWSER_DIRS+=(
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  )
elif [[ "$OS_NAME" == "Linux" ]]; then
  BROWSER_DIRS+=(
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
  )
  if [[ -d "$HOME/.config/microsoft-edge" ]]; then
    BROWSER_DIRS+=("$HOME/.config/microsoft-edge/NativeMessagingHosts")
  fi
else
  echo "Unsupported OS for install.sh: $OS_NAME (use install.bat / install.ps1 on Windows)" >&2
  exit 1
fi

for DIR in "${BROWSER_DIRS[@]}"; do
  mkdir -p "$DIR"
  JSON_FILE="$DIR/$HOST_NAME.json"
  cat > "$JSON_FILE" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Local Video Downloader native host",
  "path": "$HOST_DST",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
  echo "==> Wrote Native Messaging manifest: $JSON_FILE"
done

echo ""
echo "Done!"
echo "1. Installed host: $HOST_DST"
echo "2. Open brave://extensions (or chrome://extensions)"
echo "3. Enable 'Developer mode'"
echo "4. Click 'Load unpacked' and select:"
echo "   $SCRIPT_DIR/extension"
echo "5. Verify extension ID matches: $EXT_ID"
