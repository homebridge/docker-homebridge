#!/usr/bin/env bash
# follow-log.js follows homebridge.log like tail -F, but does not print it again when hb-service trims it
# (homebridge/docker-homebridge#1122).
# shellcheck shell=bash disable=SC2154

FOLLOW_LOG="$REPO/rootfs/etc/s6-overlay/scripts/follow-log.js"

# starts the follower on $SB/homebridge.log, writing to $SB/out, and waits until it printed the lines it
# prints at start (Node.js can take a second or more to start on a busy CI runner)
follow_start() {
  local expect
  expect="$(tail -n 10 "$SB/homebridge.log" | wc -l | tr -d ' ')"
  HB_LOG_FOLLOW_POLL_MS=50 node "$FOLLOW_LOG" "$SB/homebridge.log" > "$SB/out" 2>&1 &
  FOLLOW_PID=$!
  wait_lines "$expect"
}

# waits until $SB/out has at least <n> lines (up to 10 seconds), then a moment more for anything extra
wait_lines() { # <n>
  local i
  for i in $(seq 1 100); do
    [ "$(wc -l < "$SB/out" | tr -d ' ')" -ge "$1" ] && break
    sleep 0.1
  done
  sleep 0.3
}

follow_stop() {
  kill "$FOLLOW_PID" 2> /dev/null
  wait "$FOLLOW_PID" 2> /dev/null
}

# what hb-service's truncateLogFile does: empty the file, then append its newest <bytes>, from a line break
hb_trim() { # <bytes>
  local kept
  kept="$(tail -c "$1" "$SB/homebridge.log" | sed '1d')"
  : > "$SB/homebridge.log"
  printf '%s\n' "$kept" >> "$SB/homebridge.log"
}

log_lines() { # <from> <to>
  local i
  for i in $(seq "$1" "$2"); do echo "[18/12/2026, 10:00:00] line $i of the homebridge log"; done
}

# how often <text> is in the output, as a whole line
count_line() { grep -cxF "$1" "$SB/out"; }

follow_log_skip() {
  if ! command -v node > /dev/null 2>&1; then
    echo "     (node not found: follow-log tests skipped)"
    return 0
  fi
  return 1
}

test_follow_log_starts_with_the_last_10_lines() {
  follow_log_skip && return
  new_sandbox follow-start
  log_lines 1 50 > "$SB/homebridge.log"
  follow_start
  follow_stop
  assert_eq "$(wc -l < "$SB/out" | tr -d ' ')" 10 "lines printed at start"
  assert_eq "$(head -1 "$SB/out")" "[18/12/2026, 10:00:00] line 41 of the homebridge log" "first line printed"
}

test_follow_log_prints_new_lines_once() {
  follow_log_skip && return
  new_sandbox follow-append
  log_lines 1 5 > "$SB/homebridge.log"
  follow_start
  log_lines 6 8 >> "$SB/homebridge.log"
  wait_lines 8
  follow_stop
  assert_eq "$(wc -l < "$SB/out" | tr -d ' ')" 8 "lines printed"
  assert_eq "$(count_line "[18/12/2026, 10:00:00] line 7 of the homebridge log")" 1 "a new line is printed once"
}

test_follow_log_trim_is_not_printed_again() {
  follow_log_skip && return
  new_sandbox follow-trim
  log_lines 1 2000 > "$SB/homebridge.log"
  follow_start
  log_lines 2001 2010 >> "$SB/homebridge.log"
  wait_lines 20
  hb_trim 2000
  sleep 0.3
  log_lines 2011 2015 >> "$SB/homebridge.log"
  wait_lines 25
  follow_stop
  # 10 at start, 10 before the trim, 5 after it: nothing of the kept part again
  assert_eq "$(wc -l < "$SB/out" | tr -d ' ')" 25 "lines printed"
  assert_eq "$(count_line "[18/12/2026, 10:00:00] line 2005 of the homebridge log")" 1 "a kept line is printed once"
  assert_eq "$(count_line "[18/12/2026, 10:00:00] line 2012 of the homebridge log")" 1 "a line after the trim is printed once"
  assert_not_contains "$SB/out" "truncated" "no tail message"
}

test_follow_log_trim_written_back_in_two_steps() {
  follow_log_skip && return
  new_sandbox follow-trim-slow
  log_lines 1 100 > "$SB/homebridge.log"
  follow_start
  kept="$(log_lines 81 100)"
  : > "$SB/homebridge.log"
  sleep 0.2
  printf '%s\n' "$kept" | head -c 300 >> "$SB/homebridge.log"
  sleep 0.2
  printf '%s\n' "$kept" | tail -c +301 >> "$SB/homebridge.log"
  sleep 0.2
  log_lines 101 101 >> "$SB/homebridge.log"
  wait_lines 11
  follow_stop
  assert_eq "$(wc -l < "$SB/out" | tr -d ' ')" 11 "lines printed"
  assert_eq "$(count_line "[18/12/2026, 10:00:00] line 95 of the homebridge log")" 1 "a kept line is printed once"
}

test_follow_log_cleared_log_prints_the_new_lines() {
  follow_log_skip && return
  new_sandbox follow-clear
  log_lines 1 20 > "$SB/homebridge.log"
  follow_start
  : > "$SB/homebridge.log"
  sleep 0.2
  echo "[18/12/2026, 11:00:00] Homebridge restarted" >> "$SB/homebridge.log"
  wait_lines 11
  follow_stop
  assert_eq "$(count_line "[18/12/2026, 11:00:00] Homebridge restarted")" 1 "the first line after clearing"
}

test_follow_log_replaced_file_is_printed_from_the_start() {
  follow_log_skip && return
  new_sandbox follow-replace
  log_lines 1 20 > "$SB/homebridge.log"
  follow_start
  log_lines 500 502 > "$SB/new.log"
  mv "$SB/new.log" "$SB/homebridge.log"
  wait_lines 13
  follow_stop
  assert_eq "$(count_line "[18/12/2026, 10:00:00] line 500 of the homebridge log")" 1 "first line of the new file"
  assert_eq "$(wc -l < "$SB/out" | tr -d ' ')" 13 "lines printed"
}
