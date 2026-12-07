#!/usr/bin/env bash
# REYBOT — enter the server's secrets once, on the machine that runs the
# container. Every value is read with the terminal echo off, so it never appears
# on screen, in a shell history, in a log or in this repository. The file is
# written with mode 600 and the stack is restarted afterwards.
#
#   bash scripts/set_env.sh          # Gemini keys 1..4 (+ Telegram if wanted)
#
# Run it on the VPS: bash /root/reybot/scripts/set_env.sh

set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE=".env"
if [ ! -f "$ENV_FILE" ]; then
  cp .env.example "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"

ask() {
  local name="$1"
  local current
  current=$(grep -E "^${name}=" "$ENV_FILE" | head -1 | cut -d= -f2- || true)
  if [ -n "$current" ]; then
    printf '%s sudah terisi — Enter untuk mempertahankan, atau tempel nilai baru: ' "$name"
  else
    printf '%s (kosong) — tempel nilainya lalu Enter: ' "$name"
  fi
  local value=''
  if [ -t 0 ]; then
    read -r -s value || true
    printf '\n'
  fi
  if [ -z "$value" ]; then
    echo "  $name tidak diubah"
    return 0
  fi
  if grep -qE "^${name}=" "$ENV_FILE"; then
    python3 - "$ENV_FILE" "$name" "$value" <<'PY'
import sys
path, name, value = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path, encoding='utf-8').read().splitlines()
out = []
for line in lines:
    if line.startswith(name + '='):
        out.append(name + '=' + value)
    else:
        out.append(line)
open(path, 'w', encoding='utf-8').write('\n'.join(out) + '\n')
PY
  else
    printf '%s=%s\n' "$name" "$value" >> "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"
  echo "  $name disimpan (mode 600)"
}

echo "== REYBOT · masukkan secret server (tidak ditampilkan) =="
ask GEMINI_API_KEY_1
ask GEMINI_API_KEY_2
ask GEMINI_API_KEY_3
ask GEMINI_API_KEY_4
ask TELEGRAM_BOT_TOKEN
ask TELEGRAM_CHAT_ID

echo "-- isi .env (hanya nama variabel yang ditampilkan)"
sed -E 's/=.*/=<tersimpan>/' "$ENV_FILE" | grep -v '^#' | grep -v '^$'

echo "-- restart stack"
docker compose up -d
echo "-- tunggu 20 detik lalu baca /healthz"
sleep 20
curl -s -o /tmp/reybot-healthz.json -w 'HTTP %{http_code}\n' http://127.0.0.1:3000/healthz || true
node -e '
const fs = require("fs");
try {
  const s = JSON.parse(fs.readFileSync("/tmp/reybot-healthz.json", "utf8"));
  console.log("status=" + s.status + " mode=" + s.mode + " equity=" + s.equity +
    " roles=" + s.roles.active + "/" + s.roles.total +
    " gemini=" + s.gemini.keys_present + "/4 telegram=" +
    (s.telegram.configured ? "configured" : "not set"));
  if (s.errors && s.errors.length) console.log("errors=" + JSON.stringify(s.errors));
} catch (e) { console.log("healthz belum terbaca"); }
'
