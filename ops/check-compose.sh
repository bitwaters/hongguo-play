#!/usr/bin/env bash
# Only resolve synthetic deployment values. Never read an operator's .env.
set -euo pipefail
cd "$(dirname "$0")/.."
bash -n hongguo
bash -n ops/origin/deploy.sh
sh -n ops/origin/monitor.sh
sh -n ops/origin/install-unit.sh
export PUBLIC_IP=192.0.2.10 PUBLIC_BIND=10.0.0.2 PUBLIC_PORT=8080
export MEDIA_ORIGINS='[{"name":"east","address":"100.64.0.2"}]'
export MEDIA_HK_IP=100.64.0.3 MEDIA_SH_IP=100.64.0.4 MEDIA_HTTPS_PROXY=https://example.org:8000
validate(){
  local files=(-f compose.yaml)
  for name in "$@"; do files+=(-f "compose.$name.yaml"); done
  docker compose --env-file /dev/null "${files[@]}" config --quiet
}
validate
SITE_URL=https://watch.example.org validate
validate public
validate public public-tls
validate public nodes
validate public public-tls nodes
validate gateway
validate media-egress
validate origins
validate image
validate gateway image image-gateway
validate public origins image
docker compose --env-file /dev/null -f compose.yaml -f compose.image.yaml config --format json |
 python3 -c 'import sys,json;app=json.load(sys.stdin)["services"]["app"];assert not app.get("build") and app["image"].startswith("ghcr.io/")'
echo "Compose checks passed"
