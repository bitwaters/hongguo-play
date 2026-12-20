#!/usr/bin/env bash
# Run two TLS hops on loopback only. No production port, data or key mounts.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
: "${IMAGE:?Set IMAGE to the local app image}"
app_image=$(docker image inspect --format '{{.Id}}' -- "$IMAGE" </dev/null)
proxy_image=nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
if ! docker image inspect "$proxy_image" </dev/null >/dev/null 2>&1; then
  docker pull "$proxy_image" </dev/null
fi

# Only the inner certificate directory is shared with the two unprivileged users.
work=$(mktemp -d "${TMPDIR:-/tmp}/hg-https-XXXXXXXX")
function cleanup_lab() {
  if [[ -n "${proxy_id:-}" ]]; then
    docker stop --time 4 "$proxy_id" </dev/null >/dev/null || true
  fi
  rm -f "$work/tls/key.pem" "$work/tls/cert.pem"
  rmdir "$work/tls" "$work"
}
trap cleanup_lab EXIT
mkdir "$work/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=origin.example.test \
  -addext 'subjectAltName=DNS:origin.example.test,DNS:edge.example.test' \
  -keyout "$work/tls/key.pem" -out "$work/tls/cert.pem" </dev/null
uid=$(id -u)
gid=$(id -g)
if [[ "$uid" == 0 ]]; then
  uid=1000
  gid=1000
  chown "$uid:$gid" "$work/tls" "$work/tls/key.pem" "$work/tls/cert.pem"
fi
common=(--rm --pull=never --read-only --user "$uid:$gid" --cap-drop ALL
  --security-opt no-new-privileges --pids-limit 64
  --mount "type=bind,src=$work/tls,dst=/run/lab,readonly")
proxy_id=$(docker run "${common[@]}" -d --network none --cpus 0.35 --memory 96m \
  --tmpfs /tmp:rw,nosuid,nodev,size=24m,mode=1777 \
  --mount "type=bind,src=$PWD/nginx.conf,dst=/run/nginx.conf,readonly" \
  --mount "type=bind,src=$(dirname "$PWD")/nginx/hongguoplay-range.conf,dst=/run/range.conf,readonly" \
  --entrypoint nginx "$proxy_image" -c /run/nginx.conf -g 'daemon off;' </dev/null)
docker run "${common[@]}" -i --network "container:$proxy_id" --cpus 0.65 --memory 512m \
  --tmpfs /tmp:rw,nosuid,nodev,size=384m,mode=1777 \
  -e DOWNLOAD_LIMIT=3 -e PLAY_LIMIT=5 -e API_RPM=180 -e STATE_RPM=180 -e MEDIA_RPM=1200 \
  --mount "type=bind,src=$PWD/check.mjs,dst=/app/ops/https-check.mjs,readonly" \
  "$app_image" node ops/https-check.mjs
