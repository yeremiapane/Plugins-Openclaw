#!/bin/sh
# Uji Management Report TANPA mengirim ke WhatsApp siapa pun. Jalankan di host-b (ssh host-b).
# Job uji: 64956440-42da-4229-bfc4-db53ab678b4c (disabled, delivery none). Memakai pesan yang sama dengan job utama.
# PENTING: ID job uji HARUS ada di SUPERLINK_TRUSTED_CRON_JOB_IDS (env root) + `ops.py production up`, kalau tidak SuperLink menolak.
# Hasil: PDF disalin ke ./report-test/ ; pesan akhir agen dicetak. Jika isi pesan job utama diubah, perbarui job uji dengan pesan yang sama.
C=${C:-openclaw-production-openclaw-1}
ID=${ID:-64956440-42da-4229-bfc4-db53ab678b4c}
OUT=${OUT:-./report-test}
mkdir -p "$OUT"
START=$(date +%s%3N)
docker exec -u openclaw "$C" openclaw cron run "$ID" >/dev/null || { echo "gagal memicu job"; exit 1; }
echo "job uji dimulai; menunggu (bisa 3-30 menit)..."
while :; do
  sleep 20
  R=$(docker exec -u openclaw "$C" openclaw cron runs --id "$ID" --limit 1 2>/dev/null)
  TS=$(echo "$R" | grep -m1 '"ts"' | grep -o '[0-9]\{13\}')
  [ -n "$TS" ] && [ "$TS" -gt "$START" ] && break
done
echo "$R" | grep -E '"status"|"error"' | head -2
S=$(echo "$R" | grep -m1 '"summary"' | sed 's/\n/\n/g')
echo "$S" | cut -c1-400
P=$(echo "$S" | grep -o 'MEDIA:[^"]*\.pdf' | head -1 | sed 's/^MEDIA://')
[ -n "$P" ] && docker cp "$C:$P" "$OUT/" && echo "PDF: $OUT/$(basename "$P")" || echo "PDF tidak ditemukan di ringkasan"
