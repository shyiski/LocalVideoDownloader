#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS_NAME="$(uname -s)"
HOST_NAME="com.local.video_downloader"
INSTALL_DIR="$HOME/LocalVideoDownloader"
MANIFEST_PATH="$SCRIPT_DIR/extension/manifest.json"
HOST_SRC="$SCRIPT_DIR/host/host.py"
HOST_DST="$INSTALL_DIR/host.py"

find_python() {
  local p
  p="$(command -v python3 || true)"
  if [[ -n "$p" ]]; then
    echo "$p"
    return
  fi
  for p in /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
    if [[ -x "$p" ]]; then
      echo "$p"
      return
    fi
  done
}

find_ffmpeg() {
  local p
  p="$(command -v ffmpeg || true)"
  if [[ -n "$p" ]]; then
    echo "$p"
    return
  fi
  for p in /opt/homebrew/bin/ffmpeg /usr/local/bin/ffmpeg /usr/bin/ffmpeg; do
    if [[ -x "$p" ]]; then
      echo "$p"
      return
    fi
  done
}

ensure_macos_deps() {
  local need_py="$1"
  local need_ff="$2"
  local brew_bin=""

  brew_bin="$(command -v brew || true)"
  if [[ -z "$brew_bin" ]]; then
    for p in /opt/homebrew/bin/brew /usr/local/bin/brew; do
      if [[ -x "$p" ]]; then
        brew_bin="$p"
        break
      fi
    done
  fi

  if [[ -z "$brew_bin" ]]; then
    echo "==> Homebrew not found. Installing Homebrew..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    if [[ -x /opt/homebrew/bin/brew ]]; then
      eval "$(/opt/homebrew/bin/brew shellenv)"
      brew_bin="/opt/homebrew/bin/brew"
    elif [[ -x /usr/local/bin/brew ]]; then
      eval "$(/usr/local/bin/brew shellenv)"
      brew_bin="/usr/local/bin/brew"
    else
      echo "Error: Homebrew installation completed, but brew binary was not found." >&2
      exit 1
    fi
  fi

  local pkgs=()
  [[ "$need_py" == "1" ]] && pkgs+=("python")
  [[ "$need_ff" == "1" ]] && pkgs+=("ffmpeg")
  if (( ${#pkgs[@]} > 0 )); then
    echo "==> Installing missing dependencies via Homebrew: ${pkgs[*]}"
    "$brew_bin" install "${pkgs[@]}"
  fi
}

ensure_linux_deps() {
  local need_py="$1"
  local need_ff="$2"
  local sudo_cmd=""
  if [[ "$(id -u)" -ne 0 ]]; then
    if command -v sudo >/dev/null 2>&1; then
      sudo_cmd="sudo"
    else
      echo "Error: root or sudo is required to install missing dependencies." >&2
      exit 1
    fi
  fi

  local pkgs=()
  if [[ "$need_py" == "1" ]]; then
    if command -v pacman >/dev/null 2>&1; then
      pkgs+=("python")
    else
      pkgs+=("python3")
    fi
  fi
  [[ "$need_ff" == "1" ]] && pkgs+=("ffmpeg")

  echo "==> Installing missing dependencies on Linux: ${pkgs[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    $sudo_cmd apt-get update
    $sudo_cmd apt-get install -y "${pkgs[@]}"
  elif command -v dnf >/dev/null 2>&1; then
    $sudo_cmd dnf install -y "${pkgs[@]}"
  elif command -v yum >/dev/null 2>&1; then
    $sudo_cmd yum install -y "${pkgs[@]}"
  elif command -v pacman >/dev/null 2>&1; then
    $sudo_cmd pacman -Sy --noconfirm "${pkgs[@]}"
  elif command -v zypper >/dev/null 2>&1; then
    $sudo_cmd zypper install -y "${pkgs[@]}"
  elif command -v apk >/dev/null 2>&1; then
    $sudo_cmd apk add --no-cache "${pkgs[@]}"
  else
    echo "Error: unsupported Linux package manager. Please install python3 and ffmpeg manually." >&2
    exit 1
  fi
}

PYTHON_BIN="$(find_python)"
FFMPEG_BIN="$(find_ffmpeg)"

if [[ -z "$PYTHON_BIN" || -z "$FFMPEG_BIN" ]]; then
  need_py=0
  need_ff=0
  [[ -z "$PYTHON_BIN" ]] && need_py=1
  [[ -z "$FFMPEG_BIN" ]] && need_ff=1

  if [[ "$OS_NAME" == "Darwin" ]]; then
    ensure_macos_deps "$need_py" "$need_ff"
  elif [[ "$OS_NAME" == "Linux" ]]; then
    ensure_linux_deps "$need_py" "$need_ff"
  else
    echo "Unsupported OS for install.sh: $OS_NAME (use install.bat / install.ps1 on Windows)" >&2
    exit 1
  fi

  PYTHON_BIN="$(find_python)"
  FFMPEG_BIN="$(find_ffmpeg)"
fi

if [[ -z "$PYTHON_BIN" ]]; then
  echo "Error: python3 could not be found after installation." >&2
  exit 1
fi

if [[ -z "$FFMPEG_BIN" ]]; then
  echo "Warning: ffmpeg not found. Direct downloads will work, but HLS/DASH muxing requires ffmpeg." >&2
  FFMPEG_BIN="ffmpeg"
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
