#!/usr/bin/env bash
set -euo pipefail

if [[ "${PLAYWRIGHT_NATIVE_BROWSER:-true}" != "true" || "${CRAWL_MODE:-playwright}" == "http" ||
      -n "${PLAYWRIGHT_CDP_ENDPOINT:-}" || -n "${PLAYWRIGHT_WS_ENDPOINT:-}" ]]; then
  exec "$@"
fi

shutdown_grace_seconds="${PLAYWRIGHT_SHUTDOWN_GRACE_SECONDS:-75}"
if [[ ! "$shutdown_grace_seconds" =~ ^(0|[1-9][0-9]?)$ ]] || ((shutdown_grace_seconds > 80)); then
  echo '[browser] PLAYWRIGHT_SHUTDOWN_GRACE_SECONDS must be an integer from 0 to 80' >&2
  exit 1
fi

xvfb_pid=''
browser_pid=''
app_pid=''
ready_pid=''
display_file="$(mktemp /tmp/hotdeal-display.XXXXXX)"

cleanup() {
  trap - EXIT
  trap '' TERM INT
  local pid
  # Let the monitor finish in-flight deliveries and release state claims while
  # Chromium and X are still available. Reserve time inside the deployment's
  # 90-second termination grace period for browser/display cleanup afterward.
  if [[ -n "$app_pid" ]] && kill -0 "$app_pid" 2>/dev/null; then
    kill -TERM "$app_pid" 2>/dev/null || true
    for ((attempt = 0; attempt < shutdown_grace_seconds * 10; attempt++)); do
      if ! kill -0 "$app_pid" 2>/dev/null; then break; fi
      sleep 0.1
    done
    kill -KILL "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  for pid in "$ready_pid" "$browser_pid" "$xvfb_pid"; do
    if [[ -n "$pid" ]]; then kill -TERM "$pid" 2>/dev/null || true; fi
  done
  # Bound the remaining cleanup even if a browser ignores SIGTERM.
  for ((attempt = 0; attempt < 50; attempt++)); do
    local alive=false
    for pid in "$ready_pid" "$browser_pid" "$xvfb_pid"; do
      if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then alive=true; fi
    done
    if [[ "$alive" == false ]]; then break; fi
    sleep 0.1
  done
  for pid in "$ready_pid" "$browser_pid" "$xvfb_pid"; do
    if [[ -n "$pid" ]]; then
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -f "$display_file"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# -displayfd chooses an unused display and writes it only once X is ready.
Xvfb -displayfd 3 -screen 0 1366x768x24 -nolisten tcp 3>"$display_file" &
xvfb_pid=$!
for ((attempt = 0; attempt < 100; attempt++)); do
  if [[ -s "$display_file" ]]; then break; fi
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    echo '[browser] Xvfb exited before its display was ready' >&2
    exit 1
  fi
  sleep 0.1
done
if [[ ! -s "$display_file" ]]; then
  echo '[browser] Xvfb display was not ready within 10 seconds' >&2
  exit 1
fi
export DISPLAY=":$(cat "$display_file")"
export PLAYWRIGHT_CDP_ENDPOINT=http://127.0.0.1:9222
export PLAYWRIGHT_MOBILE=false

# Keep a normal browser profile for the lifetime of this container. CDP remains
# on loopback; it is not a service endpoint and must not be exposed externally.
"${PLAYWRIGHT_EXECUTABLE_PATH:-/usr/bin/chromium}" \
  --no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage \
  --user-data-dir=/tmp/hotdeal-browser \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --no-first-run --no-default-browser-check about:blank &
browser_pid=$!

node --input-type=module <<'JS' &
const end = Date.now() + 30_000;
while (Date.now() < end) {
  try {
    const response = await fetch(`${process.env.PLAYWRIGHT_CDP_ENDPOINT}/json/version`, {
      signal: AbortSignal.timeout(1000),
    });
    if (response.ok && (await response.json()).webSocketDebuggerUrl) process.exit(0);
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 100));
}
console.error('[browser] Chromium CDP was not ready within 30 seconds');
process.exit(1);
JS
ready_pid=$!
status=0
wait -n -p exited "$xvfb_pid" "$browser_pid" "$ready_pid" || status=$?
if [[ "${exited:-}" != "$ready_pid" || "$status" != 0 ]]; then
  echo '[browser] Browser startup failed' >&2
  exit 1
fi
ready_pid=''

"$@" &
app_pid=$!
status=0
wait -n -p exited "$xvfb_pid" "$browser_pid" "$app_pid" || status=$?
if [[ "${exited:-}" != "$app_pid" ]]; then
  echo '[browser] Browser or display exited; stopping monitor' >&2
  exit 1
fi
exit "$status"
