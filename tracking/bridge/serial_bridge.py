"""USB bridge: forwards readings from scanner nodes plugged in over USB to the
tracking server, so nodes work without any WiFi.

Plug one or more scanners (tracking/esp32/scanner) into this computer or the
Pi, then:

    python tracking/bridge/serial_bridge.py                     # server on localhost:8080
    python tracking/bridge/serial_bridge.py http://10.42.0.1    # server on the Pi

New boards are picked up as they're plugged in. Needs pyserial
(`pip install pyserial`, or `sudo apt install python3-serial` on the Pi).

Send a command to every connected node with --cmd, e.g.
    python tracking/bridge/serial_bridge.py --cmd "wifi navDrosdick drosdick"
"""

import argparse
import json
import sys
import threading
import time
import urllib.request

import serial
from serial.tools import list_ports

# USB vendor ids of ESP32 boards: Espressif native USB, CP210x, CH340/CH9102, FTDI
ESP_VIDS = {0x303A, 0x10C4, 0x1A86, 0x0403}


def post(server, body):
    req = urllib.request.Request(
        server + "/api/readings", data=body.encode(), headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=2) as res:
        res.read()


def open_port(device):
    s = serial.Serial()
    s.port = device
    s.baudrate = 115200
    s.timeout = 0.5
    s.dtr = False  # don't reset the board when the port opens
    s.rts = False
    s.open()
    return s


def run_port(device, server, active, cmd):
    label = device
    errors = 0
    try:
        s = open_port(device)
        if cmd:
            s.write((cmd + "\n").encode())
        s.write(b"info\n")
        buf = b""
        while True:
            buf += s.read(512)
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("@R "):
                    body = line[3:]
                    try:
                        msg = json.loads(body)
                        label = f"{device} {msg.get('node')}"
                        post(server, body)
                        heard = ", ".join(f"{r['tag']} {r['rssi']}" for r in msg.get("readings", []))
                        print(f"[{label}] {heard or '(no tags)'}")
                        errors = 0
                    except Exception as err:  # server down, bad line...
                        errors += 1
                        if errors % 10 == 1:
                            print(f"[{label}] could not send to {server}: {err}")
                elif line.startswith("@I ") or line.startswith("@E "):
                    print(f"[{label}] {line[3:]}")
    except (serial.SerialException, OSError) as err:
        print(f"[{label}] disconnected ({err})")
    finally:
        active.discard(device)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("server", nargs="?", default="http://127.0.0.1:8080")  # "localhost" adds 2 s per request on Windows
    ap.add_argument("--cmd", help="command to send to each node when it connects")
    ap.add_argument("--port", action="append", help="only use these serial ports")
    args = ap.parse_args()
    server = args.server.rstrip("/")
    sys.stdout.reconfigure(line_buffering=True)  # show output live, also when logged to a file

    print(f"navDrosdick USB bridge -> {server}  (Ctrl+C to stop)")
    active = set()
    while True:
        for p in list_ports.comports():
            if p.device in active:
                continue
            if args.port and p.device not in args.port:
                continue
            if not args.port and p.vid not in ESP_VIDS:
                continue
            print(f"found {p.device} ({p.description})")
            active.add(p.device)
            threading.Thread(target=run_port, args=(p.device, server, active, args.cmd), daemon=True).start()
        time.sleep(2)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
