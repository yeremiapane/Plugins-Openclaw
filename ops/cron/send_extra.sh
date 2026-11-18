#!/bin/sh
# Kirim PDF Management Report terbaru (<=45 menit) ke penerima tambahan. Tidak mengirim apa pun bila tidak ada file baru.
DIR=/data/workspaces/ws-superuser/superlink-answers/attachments
F=$(find "$DIR" -type f -name 'Management Report Team*.pdf' -mmin -45 -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
[ -z "$F" ] && { echo "no fresh report"; exit 0; }
openclaw message send --channel whatsapp --target "+628197969041" --media "$F" -m "Berikut $(basename "$F" .pdf | sed 's/_.*//') per $(basename "$F" .pdf | sed 's/.*_//' | tr - /)."
