#!/usr/bin/env bash
# Zet NZ-roadtrip (opnieuw) op de Ugreen NAS. Uitvoeren vanuit Git Bash in de projectmap:
#   ./deploy.sh
# Kopieert de broncode naar $REMOTE_DIR/app, bouwt de image op de NAS en start de container.
# De datamap ($REMOTE_DIR/data) wordt nooit aangeraakt; die schrijft alleen de app zelf.
set -euo pipefail

NAS="${NAS:-ant@192.168.1.101}"
REMOTE_DIR="${REMOTE_DIR:-/volume1/docker/nz-roadtrip}"
HOST_PORT="${HOST_PORT:-8095}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

cd "$(dirname "$0")"
for f in server.js package.json Dockerfile docker-compose.yml index.html; do
  [[ -f "$f" ]] || { echo "Fout: $f ontbreekt in $(pwd)" >&2; exit 1; }
done

echo "==> Broncode inpakken en naar $NAS:$REMOTE_DIR/app kopiëren"
tar -czf - \
  --exclude=./.git --exclude=./data-store --exclude=./node_modules --exclude=./test \
  --exclude='./research*' --exclude='*.tmp-*' --exclude=./.claude --exclude=./.vscode \
  . | ssh "${SSH_OPTS[@]}" "$NAS" "set -e
    cd '$REMOTE_DIR'
    rm -rf app.new && mkdir app.new
    tar -xzf - -C app.new
    rm -rf app.old
    if [ -d app ]; then mv app app.old; fi
    mv app.new app
    rm -rf app.old"

echo "==> Image bouwen en container starten (docker compose up -d --build)"
ssh "${SSH_OPTS[@]}" "$NAS" "set -e
  cd '$REMOTE_DIR/app'
  # Cloudflare Tunnel (nz.rickable.io) alleen als het token-bestand naast de app staat.
  PROFILE=''; if [ -s '$REMOTE_DIR/tunnel.env' ]; then PROFILE='--profile tunnel'; fi
  docker compose \$PROFILE up -d --build --remove-orphans
  docker image prune -f --filter label=com.docker.compose.project=nz-roadtrip >/dev/null 2>&1 || true"

echo "==> Wachten tot de container gezond is"
status=""
for i in $(seq 1 30); do
  status="$(ssh "${SSH_OPTS[@]}" "$NAS" "docker inspect -f '{{.State.Health.Status}}' nz-roadtrip" 2>/dev/null || true)"
  [[ "$status" == "healthy" ]] && break
  [[ "$status" == "unhealthy" ]] && break
  sleep 2
done

ssh "${SSH_OPTS[@]}" "$NAS" "docker ps --filter name=^nz-roadtrip\$ --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"
echo
echo "==> Health (vanaf de NAS):"
ssh "${SSH_OPTS[@]}" "$NAS" "wget -qO- http://127.0.0.1:$HOST_PORT/api/health 2>/dev/null || curl -fsS http://127.0.0.1:$HOST_PORT/api/health"
echo
if [[ "$status" != "healthy" ]]; then
  echo "LET OP: status is '$status'. Laatste logregels:" >&2
  ssh "${SSH_OPTS[@]}" "$NAS" "docker logs --tail 30 nz-roadtrip" >&2 || true
  exit 1
fi
echo "Klaar: http://${NAS#*@}:$HOST_PORT/"
