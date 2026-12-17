#!/bin/sh
# Управление фоновым автообновлятором «Сводка» (без запроса подтверждения).
# Использование: scripts/auto-update-daemon.sh start|stop|status|trigger [текст]|logs
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
STATE_DIR="$ROOT/.auto-update"
PID_FILE="$STATE_DIR/daemon.pid"
DAEMON_LOG="$STATE_DIR/logs/daemon.log"
TRIGGER_FILE="$STATE_DIR/trigger"
ENGINE="$ROOT/scripts/auto-update.mjs"

mkdir -p "$STATE_DIR/logs"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  pid=$(cat "$PID_FILE" 2>/dev/null || true)
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

start() {
  if is_running; then
    echo "Автообновление уже запущено (pid $(cat "$PID_FILE"))."
    return 0
  fi
  rm -f "$PID_FILE"
  nohup node "$ENGINE" watch >>"$DAEMON_LOG" 2>&1 &
  pid=$!
  echo "$pid" >"$PID_FILE"
  sleep 1
  if kill -0 "$pid" 2>/dev/null; then
    echo "Автообновление запущено в фоне (pid $pid)."
    echo "Целевая ветка: $(node -e "const c=require('$ROOT/.auto-update.json'); console.log(c.targetBranch || 'auto-updates')" 2>/dev/null || echo auto-updates)"
    echo "Лог демона: $DAEMON_LOG"
  else
    echo "Не удалось запустить демон, смотрите $DAEMON_LOG" >&2
    rm -f "$PID_FILE"
    return 1
  fi
}

stop() {
  if ! is_running; then
    rm -f "$PID_FILE"
    echo "Автообновление уже остановлено."
    return 0
  fi
  pid=$(cat "$PID_FILE")
  kill "$pid" 2>/dev/null || true
  i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "Автообновление остановлено (pid $pid)."
}

status() {
  if is_running; then
    echo "Демон запущен (pid $(cat "$PID_FILE"))."
  else
    echo "Демон не запущен."
  fi
  node "$ENGINE" status --repo "$ROOT"
}

trigger() {
  text=${1:-"ручной триггер"}
  printf '%s\n' "$text" >"$TRIGGER_FILE"
  echo "Триггер записан: $text"
  if is_running; then
    echo "Демон обработает его в течение pollIntervalSec (см. .auto-update.json)."
  else
    node "$ENGINE" once --repo "$ROOT"
  fi
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  trigger) shift || true; trigger "$*" ;;
  logs) tail -n 40 "$DAEMON_LOG" 2>/dev/null || true ;;
  *)
    echo "Использование: $0 start|stop|status|trigger [текст]|logs" >&2
    exit 2
    ;;
esac
