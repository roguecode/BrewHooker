#!/usr/bin/env bash
# Powers the computer off or reboots it when the app asks (Settings > Restart and diagnostics).
# rapthooker-power.service runs it as root: the app creates /var/lib/rapthooker/power-request, which
# rapthooker-power.path watches.
#
# A request still there at the next start would do it again, every time. So it only goes ahead once the request is gone,
# and only for a request made since the computer last started (it has that start's boot id).
set -euo pipefail

REQUEST="/var/lib/rapthooker/power-request"

# The data folder belongs to the service user, who could put symlinks in it: everything in it is read and written as
# that user, never as root.
as_service() {
  runuser -u rapthooker -- "$@"
}

# The text field $1 of the request in $2.
field() {
  grep -o "\"$1\" *: *\"[^\"]*\"" <<<"$2" | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/' || true
}

main() {
  if [[ $EUID -ne 0 ]]; then
    echo "Run with sudo" >&2
    exit 1
  fi
  if [[ ! -e "$REQUEST" && ! -L "$REQUEST" ]]; then
    echo "The app hasn't asked for anything. To do it by hand: sudo poweroff, or sudo reboot"
    return 0
  fi
  local request=""
  request="$(as_service cat "$REQUEST" 2>/dev/null || true)"
  as_service rm -f "$REQUEST" || true
  if [[ -e "$REQUEST" || -L "$REQUEST" ]]; then
    echo "Error: couldn't remove $REQUEST, so not doing it: it would happen again at every start" >&2
    exit 1
  fi
  if [[ "$(field boot "$request")" != "$(cat /proc/sys/kernel/random/boot_id)" ]]; then
    echo "The request was from before the last start: ignoring it"
    return 0
  fi
  local command=""
  case "$(field action "$request")" in
    power-off) command="poweroff" ;;
    reboot) command="reboot" ;;
    *)
      echo "Error: the request doesn't say whether to power off or reboot" >&2
      exit 1
      ;;
  esac
  echo "systemctl $command (asked for in BrewHooker)"
  # Time for the app to hear that it's going ahead.
  sleep 2
  systemctl "$command"
}

main "$@"
