#!/bin/sh
set -eu
case "$1" in
  *_*|local-*) name=hongguo-paths ;;
  *) name=hongguo-site ;;
esac
python3 -B ops/origin/monitor.py "$1" --once
sh ops/origin/install-unit.sh "$name"
systemctl daemon-reload
systemctl enable "$name@$1.service"
systemctl restart "$name@$1.service"
systemctl is-active "$name@$1.service"
