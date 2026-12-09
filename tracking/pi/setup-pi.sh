#!/usr/bin/env bash
# One-time (and re-runnable) setup for the navDrosdick Raspberry Pi.
# deploy.ps1 copies files to ~/navdrosdick on the Pi and runs this with sudo.
#
# What it does:
#   1. installs Node.js
#   2. installs the tracking server + website into /opt/navdrosdick
#   3. runs it as a systemd service on port 80 (starts on boot), plus the USB
#      bridge service (scanners plugged straight into the Pi's USB ports)
#   4. creates the "navDrosdick" WiFi access point profile (off until you run nav-ap-on)
set -euo pipefail

AP_SSID="${AP_SSID:-navDrosdick}"
AP_PASS="${AP_PASS:-drosdick}"   # WPA2 minimum is 8 chars; must match WIFI_PASS in scanner.ino
SRC="$(cd "$(dirname "$0")" && pwd)"
APP=/opt/navdrosdick
RUN_USER="${SUDO_USER:-pi}"

if [[ $EUID -ne 0 ]]; then echo "run with sudo"; exit 1; fi

echo "==> Node.js"
if ! command -v node >/dev/null; then
    apt-get update
    apt-get install -y nodejs
fi
node --version
python3 -c 'import serial' 2>/dev/null || apt-get install -y python3-serial || true

echo "==> Installing app to $APP"
mkdir -p "$APP"
cp "$SRC"/server/*.mjs "$APP"/
# nodes.json holds scanner placement + calibration done from /setup on a phone.
# Keep the Pi's copy on redeploy (FRESH_NODES=1 replaces it with the repo's).
# Save it into the repo with: scp pi@navdrosdick.local:/opt/navdrosdick/nodes.json tracking/server/
if [[ ! -f "$APP/nodes.json" || "${FRESH_NODES:-0}" == "1" ]]; then
    cp "$SRC"/server/nodes.json "$APP"/nodes.json
else
    echo "    keeping existing $APP/nodes.json (scanner placement + calibration)"
fi
cp "$SRC"/bridge/serial_bridge.py "$APP"/
rm -rf "$APP/dist"
cp -r "$SRC/dist" "$APP/dist"
chown -R "$RUN_USER":"$RUN_USER" "$APP"

echo "==> systemd service"
cat > /etc/systemd/system/navdrosdick.service <<EOF
[Unit]
Description=navDrosdick live tracking server
After=network.target

[Service]
User=$RUN_USER
WorkingDirectory=$APP
Environment=PORT=80
ExecStart=$(command -v node) $APP/server.mjs
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/navdrosdick-bridge.service <<EOF
[Unit]
Description=navDrosdick USB bridge (scanners plugged into the Pi)
After=navdrosdick.service

[Service]
User=$RUN_USER
SupplementaryGroups=dialout
ExecStart=/usr/bin/python3 $APP/serial_bridge.py http://localhost:80
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
usermod -aG dialout "$RUN_USER" || true
systemctl daemon-reload
systemctl enable navdrosdick navdrosdick-bridge
systemctl restart navdrosdick navdrosdick-bridge

echo "==> WiFi access point profile '$AP_SSID'"
raspi-config nonint do_wifi_country "$(raspi-config nonint get_wifi_country 2>/dev/null || echo US)" || true
nmcli con delete navdrosdick-ap >/dev/null 2>&1 || true
nmcli con add type wifi ifname wlan0 con-name navdrosdick-ap autoconnect no ssid "$AP_SSID" \
    802-11-wireless.mode ap 802-11-wireless.band bg 802-11-wireless.channel 6 \
    ipv4.method shared ipv4.addresses 10.42.0.1/24 ipv6.method disabled \
    wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$AP_PASS" \
    wifi-sec.proto rsn wifi-sec.pairwise ccmp wifi-sec.group ccmp wifi-sec.pmf disable

# let phones reach the site at http://nav.drosdick as well as http://10.42.0.1
mkdir -p /etc/NetworkManager/dnsmasq-shared.d
echo "address=/nav.drosdick/10.42.0.1" > /etc/NetworkManager/dnsmasq-shared.d/navdrosdick.conf

echo "==> captive portal (Goal 2): on by default, sudo bash ~/navdrosdick/captive.sh off to undo"
bash "$SRC/captive.sh" on || true

echo "==> nav-ap-on / nav-ap-off commands"
cat > /usr/local/bin/nav-ap-on <<'EOF'
#!/bin/sh
# Demo mode: the Pi broadcasts its own WiFi network. Survives reboots.
# (If you're SSH'd in over WiFi this drops your session; join the Pi's network and reconnect.)
nmcli con modify navdrosdick-ap autoconnect yes connection.autoconnect-priority 100
nmcli con up navdrosdick-ap
EOF
cat > /usr/local/bin/nav-ap-off <<'EOF'
#!/bin/sh
# Setup mode: back to the normal WiFi you configured in Raspberry Pi Imager.
nmcli con modify navdrosdick-ap autoconnect no
nmcli con down navdrosdick-ap
nmcli device wifi rescan >/dev/null 2>&1
sleep 3
nmcli device connect wlan0
EOF
chmod +x /usr/local/bin/nav-ap-on /usr/local/bin/nav-ap-off

echo "==> Auto access point when no known WiFi is around (e.g. at school)"
cat > /usr/local/bin/nav-auto-ap <<'EOF'
#!/bin/sh
# Runs at boot. Give the Pi 45 s to join a known network (Ofam etc.);
# if it hasn't, start the navDrosdick network so the demo still works.
sleep 45
if nmcli -t -f DEVICE,STATE device | grep -q '^wlan0:connected$'; then
    echo "wlan0 connected: $(nmcli -t -f GENERAL.CONNECTION device show wlan0)"
else
    echo "no known WiFi found, starting navDrosdick access point"
    nmcli con up navdrosdick-ap
fi
EOF
chmod +x /usr/local/bin/nav-auto-ap
cat > /etc/systemd/system/nav-auto-ap.service <<'EOF'
[Unit]
Description=Start navDrosdick WiFi if no known network is available
After=NetworkManager.service
Wants=NetworkManager.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/nav-auto-ap

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable nav-auto-ap

sleep 1
if systemctl is-active --quiet navdrosdick && curl -fs http://localhost/api/state >/dev/null; then
    echo
    echo "OK: tracking server is running."
else
    echo "WARNING: server did not respond; check: journalctl -u navdrosdick -n 50"
fi
cat <<EOF

Next:
  - Test now (same network as this Pi):  http://$(hostname).local/maps   (setup: /setup, QR codes: /qr)
  - Switch to demo WiFi:                 sudo nav-ap-on
      then join "$AP_SSID" (password $AP_PASS) and open http://10.42.0.1/maps
  - Back to normal WiFi:                 sudo nav-ap-off
  - Anywhere without a known WiFi (school): just power it on; after ~1 min
    "$AP_SSID" appears by itself.
EOF
