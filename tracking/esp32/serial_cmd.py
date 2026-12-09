"""Send commands to every plugged-in navDrosdick board and print what they say.

    python tracking/esp32/serial_cmd.py --list
    python tracking/esp32/serial_cmd.py --port COM5 "id Z1" "mode wifi"
    python tracking/esp32/serial_cmd.py --all "info"
    python tracking/esp32/serial_cmd.py --port COM5 --listen 20     (just print output for 20 s)

Each command waits a few seconds for the reply (and for a reboot after id/mode).
"""
import argparse
import sys
import time

import serial
from serial.tools import list_ports

ESP_VIDS = {0x303A, 0x10C4, 0x1A86}


def boards():
    return [p.device for p in list_ports.comports() if p.vid in ESP_VIDS]


def open_port(device):
    s = serial.Serial()
    s.port = device
    s.baudrate = 115200
    s.timeout = 0.2
    s.dtr = False
    s.rts = False
    s.open()
    return s


def read_for(s, seconds, tag):
    end = time.time() + seconds
    buf = b""
    while time.time() < end:
        try:
            chunk = s.read(512)
        except serial.SerialException:
            # the board rebooted and USB dropped; reopen
            time.sleep(1.5)
            try:
                s.close()
                s.open()
            except serial.SerialException:
                pass
            continue
        if chunk:
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                text = line.decode(errors="replace").strip()
                if text and not text.startswith("@R"):
                    print(f"[{tag}] {text}", flush=True)
                elif text.startswith("@R"):
                    print(f"[{tag}] {text[:160]}", flush=True)


def run(device, cmds, listen):
    print(f"== {device}", flush=True)
    s = open_port(device)
    try:
        for c in cmds:
            print(f"[{device}] > {c}", flush=True)
            s.write((c + "\n").encode())
            s.flush()
            read_for(s, 6 if c.split()[0] in ("id", "mode", "reset") else 2.5, device)
        if listen:
            read_for(s, listen, device)
    finally:
        s.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--listen", type=float, default=0)
    ap.add_argument("cmds", nargs="*")
    a = ap.parse_args()
    ports = boards()
    if a.list:
        print("boards:", " ".join(ports) or "(none)")
        return
    targets = [a.port] if a.port else ports if a.all else []
    if not targets:
        sys.exit("pass --port COMx or --all")
    for d in targets:
        run(d, a.cmds, a.listen)


if __name__ == "__main__":
    main()
