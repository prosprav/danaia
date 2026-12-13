#!/usr/bin/env bash
# Первичная установка на чистом Ubuntu 22.04/24.04. Запускать от root в каталоге deploy/.
set -euo pipefail
[ -f .env ] || { echo "Сначала: cp .env.example .env и впишите домен и пароль"; exit 1; }
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
if command -v ufw >/dev/null; then ufw allow OpenSSH; ufw allow 80/tcp; ufw allow 443/tcp; ufw --force enable; fi
docker compose up -d
docker compose ps
