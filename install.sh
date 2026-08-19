#!/bin/bash
# DVSwitch Changer installer. Run as root on the node.
set -euo pipefail

DEST=/opt/dvswitch-changer
SRC="$(cd "$(dirname "$0")" && pwd)"

[ "$EUID" -eq 0 ] || { echo "Run this with sudo."; exit 1; }

echo "Installing to $DEST"
mkdir -p "$DEST" /var/lib/allnode
[ "$SRC" = "$DEST" ] || cp -r "$SRC"/. "$DEST"/
chmod +x "$DEST/bin/dvswitch-changer.js" "$DEST/server.js"

[ -f "$DEST/config.json" ] || cp "$DEST/config.example.json" "$DEST/config.json"

ln -sf "$DEST/bin/dvswitch-changer.js" /usr/local/bin/dvswitch-changer

install -m 644 "$DEST/dvswitch-changer.service" /etc/systemd/system/dvswitch-changer.service
systemctl daemon-reload
systemctl enable --now dvswitch-changer

sleep 1
systemctl --no-pager --lines=12 status dvswitch-changer || true

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
PORT=$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' "$DEST/config.json" | grep -o '[0-9]*$' || echo 8080)
echo
echo "Open  http://${IP:-<node-ip>}:${PORT}/"
