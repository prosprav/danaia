#!/usr/bin/env bash
# Первичная установка на чистом Ubuntu 22.04/24.04. Запускать от root в каталоге deploy/.
set -euo pipefail
[ -f .env ] || { echo "Сначала: cp .env.example .env и заполните его"; exit 1; }
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
if command -v ufw >/dev/null; then
  ufw allow OpenSSH; ufw allow 80/tcp; ufw allow 443/tcp
  ufw allow 3478/tcp; ufw allow 3478/udp; ufw allow 49160:49660/udp
  ufw --force enable
fi
docker compose up -d
# coturn стартует раньше, чем Caddy получит сертификат turn.*: ждём его и перезапускаем
source .env
CERT=/data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/turn.$DOMAIN/turn.$DOMAIN.crt
for _ in $(seq 60); do docker compose exec -T caddy test -f "$CERT" && break; sleep 5; done
docker compose restart coturn
# Let's Encrypt продлевает сертификат каждые ~60 дней; еженедельный перезапуск подхватывает новый
( crontab -l 2>/dev/null | grep -v 'restart coturn'; echo "17 4 * * 1 cd $PWD && docker compose restart coturn" ) | crontab -
docker compose ps
