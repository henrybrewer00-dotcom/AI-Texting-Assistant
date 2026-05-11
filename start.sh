#!/bin/bash
# Prism AI Assistant - Startup Script

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

# Load env
set -a; source "$DIR/.env" 2>/dev/null; set +a

PORT="${PORT:-3000}"
DOMAIN="${NGROK_DOMAIN:-your-domain.ngrok-free.dev}"
PRISM_PHONE="${PRISM_PHONE:-+1 (305) 336-9541}"
PID_DIR="$DIR/tmp"
mkdir -p "$PID_DIR"

# Stop any prior instance we started (PID-file based, not pkill -9 across the system)
stop_pid() {
  local f="$1"
  if [ -f "$f" ]; then
    local pid; pid=$(cat "$f" 2>/dev/null)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null
      sleep 1
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
    fi
    rm -f "$f"
  fi
}
stop_pid "$PID_DIR/server.pid"
stop_pid "$PID_DIR/ngrok.pid"
stop_pid "$PID_DIR/caffeinate.pid"

# Refuse to start if the port is held by something we don't own.
if lsof -ti:"$PORT" >/dev/null 2>&1; then
  echo "Warning: port $PORT is in use by another process. Aborting." >&2
  echo "Run: lsof -i:$PORT to investigate." >&2
  exit 1
fi

caffeinate -s &
CAFFEINATE_PID=$!
echo $CAFFEINATE_PID > "$PID_DIR/caffeinate.pid"

node index.js &
SERVER_PID=$!
echo $SERVER_PID > "$PID_DIR/server.pid"
echo "Server started (PID $SERVER_PID)"
sleep 2

ngrok http "$PORT" --domain="$DOMAIN" --log=stdout > "$DIR/ngrok.log" 2>&1 &
NGROK_PID=$!
echo $NGROK_PID > "$PID_DIR/ngrok.pid"
echo "ngrok started (PID $NGROK_PID) on $DOMAIN"
sleep 3

echo ""
echo "=== Prism is live ==="
echo "URL: https://$DOMAIN"
echo "Webhook: https://$DOMAIN/webhook"
echo "Text $PRISM_PHONE to talk to your AI assistant"
echo "Press Ctrl+C to stop"

cleanup() {
  kill "$SERVER_PID" "$NGROK_PID" "$CAFFEINATE_PID" 2>/dev/null
  rm -f "$PID_DIR/server.pid" "$PID_DIR/ngrok.pid" "$PID_DIR/caffeinate.pid"
  echo "Prism stopped."
}
trap cleanup EXIT

wait $SERVER_PID
