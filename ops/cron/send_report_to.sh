#!/bin/sh
# Pemakaian: send_report_to.sh "<+62nomor>" "<pola nama PDF, mis. Management Report Team SMB All*.pdf>" [menit=60]
# Kirim PDF Management Report terbaru (<= N menit) ke nomor tujuan. Tidak mengirim apa pun bila tidak ada file baru.
T="$1"; PAT="$2"; MIN="${3:-60}"
[ -z "$T" ] || [ -z "$PAT" ] && { echo "usage: $0 <target> <pattern> [minutes]"; exit 2; }
DIR=/data/workspaces/ws-superuser/superlink-answers/attachments
F=$(find "$DIR" -type f -name "$PAT" -mmin -"$MIN" -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
[ -z "$F" ] && { echo "no fresh report"; exit 0; }
openclaw message send --channel whatsapp --target "$T" --media "$F" -m "Berikut $(basename "$F" .pdf | sed 's/_.*//') per $(basename "$F" .pdf | sed 's/.*_//' | tr - /)."
