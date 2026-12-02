#!/usr/bin/env bash
# Run a day-by-day lake pull as short attempts: a query on a dropped connection can
# hang without erroring, and every finished day is cached, so a restart only costs
# the day in progress. Usage: pull-with-restarts.sh <attempt length> <log name> <command...>
# Output goes to the step log and to $RUNNER_TEMP/<log name>.log (for the run summary).
set -uo pipefail
limit=$1; name=$2; shift 2
log="${RUNNER_TEMP:-/tmp}/${name}.log"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  echo "[attempt ${attempt}, up to ${limit}]" | tee -a "$log"
  timeout "$limit" "$@" 2>&1 | tee -a "$log"
  code=${PIPESTATUS[0]}
  [ "$code" -eq 0 ] && exit 0
  if [ "$code" -eq 124 ]; then echo "[stopped after ${limit}; restarting from the cached days]" | tee -a "$log"
  else echo "[exit code ${code}; retrying]" | tee -a "$log"; sleep 10; fi
done
exit 1
