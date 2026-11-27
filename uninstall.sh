#!/usr/bin/env bash
set -euo pipefail

OS_NAME="$(uname -s)"
HOST_NAME="com.local.video_downloader"
INSTALL_DIR="$HOME/LocalVideoDownloader"

TARGETS=()
if [[ "$OS_NAME" == "Darwin" ]]; then
  TARGETS+=(
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/$HOST_NAME.json"
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/$HOST_NAME.json"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts/$HOST_NAME.json"
  )
elif [[ "$OS_NAME" == "Linux" ]]; then
  TARGETS+=(
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/$HOST_NAME.json"
    "$HOME/.config/google-chrome/NativeMessagingHosts/$HOST_NAME.json"
    "$HOME/.config/chromium/NativeMessagingHosts/$HOST_NAME.json"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts/$HOST_NAME.json"
  )
fi

for FILE in "${TARGETS[@]}"; do
  if [[ -f "$FILE" ]]; then
    rm -f "$FILE"
    echo "Removed manifest: $FILE"
  fi
done

if [[ -d "$INSTALL_DIR" ]]; then
  rm -rf "$INSTALL_DIR"
  echo "Removed host directory: $INSTALL_DIR"
fi

echo "Local host completely uninstalled."
