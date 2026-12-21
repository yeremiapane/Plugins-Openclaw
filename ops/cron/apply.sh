#!/bin/sh
# Terapkan ulang cron Management Report + job penerima tambahan ke container host-a.
# Selalu pakai -u openclaw (root membuat openclaw.json tidak terbaca gateway).
C=${C:-openclaw-meeting-assistant-openclaw-1}
D=$(cd "$(dirname "$0")" && pwd)
MAIN=abcccdf3-d7e8-49bb-a1a2-cf732987cc3b
EXTRA=3316f845-1af2-4bbe-8a5a-454fab4064b0
# 1. script penerima tambahan
docker cp "$D/send_extra.sh" $C:/data/workspaces/ws-superuser/send_extra.sh
docker exec $C sh -c 'chown openclaw:openclaw /data/workspaces/ws-superuser/send_extra.sh && chmod 755 /data/workspaces/ws-superuser/send_extra.sh'
# 2. teks cron utama
MSG=$(cat "$D/management-report-cron-message.txt")
docker exec -u openclaw $C openclaw cron edit $MAIN --message "$MSG"
# Bila job belum ada (volume baru), buat dulu:
#  openclaw cron add --name "Management Report mingguan (Jumat subuh)" --cron "0 5 * * 5" --tz Asia/Jakarta --agent superuser --session isolated --announce --channel whatsapp --to "$REPORT_WHATSAPP_TO" --message "$MSG"
#  openclaw cron add --name "Management Report - kirim ke penerima tambahan" --cron "10 5 * * 5" --tz Asia/Jakarta --exact --command "sh /data/workspaces/ws-superuser/send_extra.sh" ; lalu cron edit <id> --no-deliver
