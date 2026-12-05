#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-install}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST_DIR="$SCRIPT_DIR/dist"

if [[ "$ACTION" == "install" && ! -f "$DIST_DIR/patcher.js" ]]; then
    echo "Error: Missing '$DIST_DIR/patcher.js'. Extract the full release archive first." >&2
    exit 1
fi

OS="$(uname -s)"
case "$OS" in
    Darwin) BIN_NAME="VencordInstallerCli-darwin" ;;
    Linux)  BIN_NAME="VencordInstallerCli-linux" ;;
    *)
        echo "Unsupported OS '$OS' for install.sh. On Windows, run install.cmd or install.ps1." >&2
        exit 1
        ;;
esac

INSTALLER_DIR="$DIST_DIR/Installer"
INSTALLER_BIN="$INSTALLER_DIR/$BIN_NAME"
URL="https://github.com/Vencord/Installer/releases/latest/download/$BIN_NAME"

if [[ ! -f "$INSTALLER_BIN" ]]; then
    mkdir -p "$INSTALLER_DIR"
    echo "Downloading official $BIN_NAME..."
    curl -fsSL "$URL" -o "$INSTALLER_BIN"
    chmod +x "$INSTALLER_BIN"
fi

if [[ "$ACTION" == "install" ]]; then
    echo ""
    echo "IMPORTANT: Keep this folder here after installing ($SCRIPT_DIR)."
    echo "Discord loads Vencord + AnalyseBehavior directly from '$DIST_DIR'."
    echo ""
    FLAG="--install"
else
    FLAG="--uninstall"
fi

VENCORD_USER_DATA_DIR="$SCRIPT_DIR" VENCORD_DEV_INSTALL="1" "$INSTALLER_BIN" "$FLAG"

echo ""
if [[ "$ACTION" == "install" ]]; then
    echo "Done! Completely restart Discord, then enable 'AnalyseBehavior' in Settings -> Vencord -> Plugins."
else
    echo "Uninstalled! Completely restart Discord."
fi
