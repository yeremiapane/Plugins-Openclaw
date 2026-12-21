#!/bin/sh
# Kirim PDF Management Report terbaru (<=45 menit) ke penerima tambahan. Tidak mengirim apa pun bila tidak ada file baru.
DIR=${SUPERLINK_REPORT_DIR:-/data/workspaces/ws-superuser/reports}
TARGET=${WHATSAPP_EXTRA_TARGET:?set WHATSAPP_EXTRA_TARGET}
F=$(find "$DIR" -type f -name 'Management Report Team*.pdf' -mmin -45 -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
[ -z "$F" ] || [ -L "$F" ] && { echo "no fresh report"; exit 0; }
head -c 5 "$F" | grep -q '%PDF' || { echo "not a pdf"; exit 1; }
openclaw message send --channel whatsapp --target "$TARGET" --media "$F" -m "Berikut $(basename "$F" .pdf | sed 's/_.*//') per $(basename "$F" .pdf | sed 's/.*_//' | tr - /)."
