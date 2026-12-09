#!/usr/bin/env bash
# Captive portal for Goal 2 (one-scan onboarding). Needs sudo on the Pi:
#   scp tracking/pi/captive.sh pi@10.42.0.1:~ && ssh -t pi@10.42.0.1 "sudo bash ~/captive.sh on"
#   sudo bash captive.sh off      (back to normal DNS)
#
# "on" makes the Pi's DNS answer every name with 10.42.0.1 and advertises a
# captive-portal URL in DHCP (option 114). An iPhone that joins navDrosdick
# then fails Apple's captive.apple.com check, and iOS shows its sign-in sheet,
# which server.mjs answers with the directions (/go).
# Known iOS limits (tested in the trials, not fixable from our side): after a
# join from the Camera app's Wi-Fi QR code the sheet may wait until Settings >
# Wi-Fi is opened, and iOS 26 sometimes shows "Error opening page".
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run with sudo"; exit 1; }
CONF=/etc/NetworkManager/dnsmasq-shared.d/navdrosdick-captive.conf
mkdir -p /etc/NetworkManager/dnsmasq-shared.d
case "${1:-on}" in
  on)
    cat > "$CONF" <<'EOC'
address=/#/10.42.0.1
dhcp-option=114,"http://10.42.0.1/go"
EOC
    echo "captive portal ON" ;;
  off)
    rm -f "$CONF"
    echo "captive portal OFF" ;;
  *) echo "usage: captive.sh on|off"; exit 1 ;;
esac
# restart the hotspot so its dnsmasq picks up the change (phones reconnect)
if nmcli -t -f NAME con show --active | grep -qx navdrosdick-ap; then
  nmcli con down navdrosdick-ap && nmcli con up navdrosdick-ap
fi
