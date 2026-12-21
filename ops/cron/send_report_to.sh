#!/bin/sh
# Pemakaian: send_report_to.sh "<+62nomor>" "<pola nama PDF, mis. Management Report Team SMB All*.pdf>" [menit=60]
# Kirim PDF Management Report terbaru (<= N menit) ke nomor tujuan. Tidak mengirim apa pun bila tidak ada file baru.
# Penanda "sudah dikirim" (per nomor + nama file) mencegah kirim ganda bila dipanggil lagi (mis. job cadangan). FORCE=1 untuk mengabaikan.
# PDF disalin dulu ke <state>/media/outbound karena `openclaw message send --media` hanya mengizinkan direktori media tertentu.
T="$1"; PAT="$2"; MIN="${3:-60}"
[ -z "$T" ] || [ -z "$PAT" ] && { echo "usage: $0 <target> <pattern> [minutes]"; exit 2; }
DIR=${SUPERLINK_REPORT_DIR:-/data/workspaces/ws-superuser/reports}
case "$PAT" in
  *..*|*/*) echo "pattern must stay a file name"; exit 2 ;;
  "Management Report"*) ;;
  *) echo "pattern must stay under Management Report"; exit 2 ;;
esac
F=$(find "$DIR" -type f -name "$PAT" -mmin -"$MIN" -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
[ -z "$F" ] || [ -L "$F" ] && { echo "no fresh report"; exit 0; }
head -c 5 "$F" | grep -q '%PDF' || { echo "not a pdf"; exit 1; }
SENT=/data/workspaces/ws-superuser/.sent
mkdir -p "$SENT"
K="$SENT/$(printf '%s_%s' "$T" "$(basename "$F")" | tr -c 'A-Za-z0-9._-' '_')"
[ -z "$FORCE" ] && [ -e "$K" ] && { echo "already sent: $(basename "$F") -> $T"; exit 0; }
OUT="${OPENCLAW_STATE_DIR:-/data/.openclaw}/media/outbound"
mkdir -p "$OUT" && cp -f "$F" "$OUT/" || { echo "copy failed"; exit 1; }
M="$OUT/$(basename "$F")"
openclaw message send --channel whatsapp --target "$T" --media "$M" -m "Berikut $(basename "$F" .pdf | sed 's/_.*//') per $(basename "$F" .pdf | sed 's/.*_//' | tr - /)." && touch "$K"
