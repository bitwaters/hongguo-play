#!/bin/sh
set -eu
case "$1" in
  *_*) name=hongguo-paths ;;
  *) name=hongguo-site ;;
esac
python3 -B ops/origin/monitor.py "$1" --once
unit="$name@.service"
# Keep the privileged unit definition independent of the deployment user.
install -o root -g root -m 0644 "ops/origin/$unit" "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl enable "$name@$1.service"
systemctl restart "$name@$1.service"
systemctl is-active "$name@$1.service"
