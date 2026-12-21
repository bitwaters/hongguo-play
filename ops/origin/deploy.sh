#!/usr/bin/env bash
# Use rollout.py from the deployment machine. EOF or no confirmation rolls back.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
[[ ${1:-} =~ ^[a-z][a-z0-9-]{0,30}$ ]] || exit 2
case "$1" in sv|local|site|source|cold|cached|new|disk|resident|inflight|click|constructor) exit 2;; esac
peer=${2:?Supply SV-CN2 Tailscale IPv4}
revision=${3:?Use ops/origin/rollout.py}
exec 9>/run/lock/hongguo-origin.lock
flock -n 9
test "$(git branch --show-current)" = main
test "$(git rev-parse HEAD)" = "$revision"
test -z "$(git status --porcelain --untracked-files=normal)"
bind=$(tailscale ip -4)
python3 -c 'import ipaddress as i, sys; sys.exit(not (sys.argv[1]!=sys.argv[2] and all(i.IPv4Address(x) in i.ip_network("100.64.0.0/10") for x in sys.argv[1:])))' "$peer" "$bind"
base=python:3.13-slim-bookworm
expected=sha256:11d0a42701dbd7d12a4548bc957e3993ccd34533aec2da16e5fba379fe9078ac
if ! docker image inspect "$base" >/dev/null 2>&1; then
  docker pull python@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7
  docker tag python@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7 "$base"
fi
test "$(docker image inspect "$base" --format '{{.Id}}')" = "$expected"
image=hongguo-origin:$(git rev-parse --short HEAD)
docker build --pull=false --network=none -t "$image" ops/origin
sh ops/origin/install-unit.sh hongguo-link
systemctl daemon-reload
systemctl enable "hongguo-link@$peer.service"
systemctl restart "hongguo-link@$peer.service"
name=hongguo-origin
old=hongguo-origin-previous
mode=initial
if docker inspect "$old" >/dev/null 2>&1; then
  echo "A previous switch is unresolved" >&2
  exit 1
fi
if docker inspect "$name" >/dev/null 2>&1; then
  test "$(docker inspect --format '{{index .Config.Labels "hongguo.role"}}' "$name")" = "$1"
  test "$(docker inspect --format '{{.State.Running}}' "$name")" = true
  mode=existing
fi
echo "HG_PREPARED $mode"
read -r -t 60 decision && test "$decision" = SWITCH || exit 1
rollback() {
  trap - EXIT
  trap '' HUP INT TERM
  exec >/dev/null
  set +e
  if docker inspect "$old" >/dev/null 2>&1 || test "$mode" = initial; then
    if test "$(docker inspect --format '{{index .Config.Labels "hongguo.revision"}}' "$name" 2>/dev/null)" = "$revision"; then
      docker rm -f "$name"
    fi
    if test "$mode" = existing; then docker rename "$old" "$name"; fi
  fi
  if test "$mode" = existing; then
    docker start "$name" || echo "FAILED TO RESTART PREVIOUS GATEWAY" >&2
  fi
  echo "Gateway switch aborted" >&2
  exit 1
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
if test "$mode" = existing; then
  docker stop -t 15 "$name"
  docker rename "$name" "$old"
fi
docker run -d --name hongguo-origin --label "hongguo.role=$1" --label "hongguo.revision=$revision" --restart unless-stopped \
 --network host --init --read-only --cap-drop ALL --security-opt no-new-privileges \
 --memory 128m --pids-limit 50 --log-opt max-size=5m --log-opt max-file=2 \
 -v hongguo-origin-stats:/stats -v /var/lib/hongguo-link:/link:ro \
 -e "BIND_IP=$bind" -e "SV_IP=$peer" -e "ROLE=$1" "$image"
echo HG_CANDIDATE
read -r -t 65 decision
test "$decision" = ACCEPT
test "$(docker inspect --format '{{.State.Running}}:{{.RestartCount}}' "$name")" = true:0
trap - EXIT HUP INT TERM
if test "$mode" = existing; then docker rm "$old"; fi
echo HG_COMMITTED
