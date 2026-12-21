#!/bin/sh
# Install a root-owned unit for this checkout, never follow an old unit symlink.
set -eu
case "$1" in hongguo-site|hongguo-paths|hongguo-link) ;; *) exit 2;; esac
root=$(pwd -P)
case "$root" in *[!a-zA-Z0-9_./-]*) echo 'Unsupported checkout path' >&2; exit 2;; esac
unit="$1@.service"
out=$(mktemp /etc/systemd/system/.hongguo.XXXXXXXX)
trap 'rm -f "$out"' EXIT
sed -E "s#(/opt/hongguo-origin|/www/wwwroot/hongguoplay)/ops/origin/#$root/ops/origin/#" "ops/origin/$unit" >"$out"
chmod 0644 "$out"
mv -Tf "$out" "/etc/systemd/system/$unit"
