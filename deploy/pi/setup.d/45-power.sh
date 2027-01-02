# shellcheck shell=bash
# Powering off and rebooting from the app (sourced by setup.sh, which provides `step` and $HERE). Safe to re-run.
#
# The app can't write outside /var/lib/rapthooker or power anything off, so it creates /var/lib/rapthooker/power-request.
# rapthooker-power.path notices the file and starts rapthooker-power.service, which runs power.sh as root. Without these
# units the app doesn't offer either.

step "Powering off and rebooting from the app"
install -m 644 "$HERE/rapthooker-power.service" /etc/systemd/system/rapthooker-power.service
install -m 644 "$HERE/rapthooker-power.path" /etc/systemd/system/rapthooker-power.path
systemctl daemon-reload
systemctl enable rapthooker-power.path
# Restarting picks up a changed unit. Building an image (no systemd running) it can't start; it will at boot.
if systemctl restart rapthooker-power.path 2>/dev/null; then
  echo "Watching for requests to power off or reboot (rapthooker-power.path)"
else
  echo "rapthooker-power.path starts at the next boot"
fi
