#!/usr/bin/env bash
#
# Lets systemd on the server run ops/watchdog-host.sh every 15 minutes, as the
# deploy user. The server has no cron. Safe to repeat; needs passwordless sudo.
set -Eeuo pipefail

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit=telegram-news-agent-watchdog

# Now, while the release is known to be healthy.
"$dir/ops/watchdog-host.sh" --remember-chat

sudo -n tee "/etc/systemd/system/${unit}.service" >/dev/null <<UNIT
[Unit]
Description=Check the Telegram news bot
After=docker.service

[Service]
Type=oneshot
User=$(id -un)
ExecStart=${dir}/ops/watchdog-host.sh
TimeoutStartSec=20min
UNIT
sudo -n tee "/etc/systemd/system/${unit}.timer" >/dev/null <<UNIT
[Unit]
Description=Check the Telegram news bot every 15 minutes

[Timer]
OnCalendar=*:11/15
Persistent=true

[Install]
WantedBy=timers.target
UNIT
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now "${unit}.timer"
# Prove now that it can run, and not only that it is planned.
sudo -n systemctl start "${unit}.service"
systemctl is-active --quiet "${unit}.timer"
echo "Watchdog scheduled on the server every 15 minutes"
