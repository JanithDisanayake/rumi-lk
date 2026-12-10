#!/bin/sh
# Container entry point. EMBED_REDIS=true runs a private Redis beside the bot, for
# hosts without one: no outside service and no request limit. It replaces REDIS_URL
# and keeps nothing across restarts (queued jobs, conversation state), so the
# WhatsApp login must live elsewhere: BAILEYS_AUTH_STORE=postgres.
set -e

if [ "$EMBED_REDIS" = "true" ]; then
  PORT_R="${EMBED_REDIS_PORT:-6379}"
  # Restarted if it ever stops. noeviction: BullMQ must never lose a key silently.
  (while :; do
    redis-server --bind 127.0.0.1 --port "$PORT_R" --save "" --appendonly no \
      --maxmemory 128mb --maxmemory-policy noeviction --loglevel warning || true
    echo "[start-hosted] Redis stopped; starting it again"
    sleep 1
  done) &
  tries=0
  until redis-cli -h 127.0.0.1 -p "$PORT_R" ping >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then echo "[start-hosted] Redis did not start"; exit 1; fi
    sleep 1
  done
  export REDIS_URL="redis://127.0.0.1:$PORT_R"
  echo "[start-hosted] Using the Redis inside this container"
fi

exec npm start
