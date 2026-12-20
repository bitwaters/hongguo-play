#!/bin/sh
set -eu
cd /opt/hongguo-origin
case "${1:-}" in hk|sh) ;; *) exit 2;; esac
peer=${2:?Supply SV-CN2 Tailscale IPv4}
bind=$(tailscale ip -4)
python3 -c 'import ipaddress as i, sys; assert sys.argv[1]!=sys.argv[2] and all(i.IPv4Address(x) in i.ip_network("100.64.0.0/10") for x in sys.argv[1:])' "$peer" "$bind"
base=python:3.13-slim-bookworm
expected=sha256:11d0a42701dbd7d12a4548bc957e3993ccd34533aec2da16e5fba379fe9078ac
if ! docker image inspect "$base" >/dev/null 2>&1; then
  docker pull python@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7
  docker tag python@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7 "$base"
fi
test "$(docker image inspect "$base" --format '{{.Id}}')" = "$expected"
image=hongguo-origin:$(git rev-parse --short HEAD)
docker build --pull=false --network=none -t "$image" ops/origin
if ! test /etc/systemd/system/hongguo-link@.service -ef "$PWD/ops/origin/hongguo-link@.service"; then
  systemctl link "$PWD/ops/origin/hongguo-link@.service"
fi
systemctl daemon-reload
systemctl enable "hongguo-link@$peer.service"
systemctl restart "hongguo-link@$peer.service"
if docker inspect hongguo-origin >/dev/null 2>&1; then
  test "$(docker inspect --format '{{index .Config.Labels "hongguo.role"}}' hongguo-origin)" = "$1"
  docker stop -t 15 hongguo-origin
  docker rm hongguo-origin
fi
docker run -d --name hongguo-origin --label "hongguo.role=$1" --restart unless-stopped \
 --network host --init --read-only --cap-drop ALL --security-opt no-new-privileges \
 --memory 128m --pids-limit 50 --log-opt max-size=5m --log-opt max-file=2 \
 -v hongguo-origin-stats:/stats -v /var/lib/hongguo-link:/link:ro \
 -e "BIND_IP=$bind" -e "SV_IP=$peer" -e "ROLE=$1" "$image"
