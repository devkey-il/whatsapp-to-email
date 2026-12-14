#!/bin/bash
# התקנה על שרת לינוקס חדש (Debian/Ubuntu), למשל e2-micro בגוגל קלאוד. להריץ עם sudo מתוך התיקייה הזו.
# לפני ההרצה: להעתיק את .env.example ל-.env ולמלא.
set -e
cd "$(dirname "$0")"
[ -f .env ] || { echo "חסר קובץ .env (העתיקו מ-.env.example)"; exit 1; }
# זיכרון החלפה — ל-e2-micro יש רק 1GB זיכרון
if [ ! -f /swapfile ]; then fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab; fi
command -v node >/dev/null || { apt-get update -y && apt-get install -y curl ca-certificates && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs; }
# ffmpeg — המרת תמונות ל-JPEG לפני שליחה בוואטסאפ
command -v ffmpeg >/dev/null || apt-get install -y ffmpeg || true
chmod 600 .env
npm install --omit=dev
cat > /etc/systemd/system/wa-link.service <<SVC
[Unit]
Description=WhatsApp linked device to email
After=network-online.target
Wants=network-online.target
[Service]
WorkingDirectory=$(pwd)
ExecStart=/usr/bin/node --env-file=.env --max-old-space-size=450 index.mjs
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
SVC
systemctl daemon-reload
systemctl enable --now wa-link
echo "הותקן. לוג: journalctl -u wa-link -f"
