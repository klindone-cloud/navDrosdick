"""Talk to NAVNODE beacons from this computer's Bluetooth: listen to their
signal strength (like a phone would) and send them commands wirelessly
(e.g. "txpower -12"), so boards on phone chargers can be part of a test rig.
Needs: pip install bleak
"""
import asyncio
import time

from bleak import BleakClient, BleakScanner

CMD_UUID = "6e400102-d705-4a1b-9c1e-0d705d0c0001"
PREFIX = "NAVNODE-"


class Listener:
    """Keeps every NAVNODE advertisement heard: {node_id: [(t, rssi), ...]}"""

    def __init__(self, mode="active"):
        self.samples = {}
        self.addresses = {}
        self.scanner = BleakScanner(self._on_advert, scanning_mode=mode)

    def _on_advert(self, device, adv):
        name = adv.local_name or device.name or ""
        if not name.startswith(PREFIX):
            return
        node = name[len(PREFIX):]
        self.addresses[node] = device.address
        self.samples.setdefault(node, []).append((time.time(), adv.rssi))

    async def start(self):
        await self.scanner.start()

    async def stop(self):
        await self.scanner.stop()

    def since(self, t0):
        return {n: [r for (t, r) in s if t >= t0] for n, s in self.samples.items()}


async def send(address, text, timeout=10):
    """Connect, write one command, disconnect."""
    async with BleakClient(address, timeout=timeout) as client:
        await client.write_gatt_char(CMD_UUID, text.encode(), response=True)


async def find(seconds=5):
    """{node_id: address} for every NAVNODE in range."""
    found = await BleakScanner.discover(timeout=seconds, return_adv=True)
    out = {}
    for dev, adv in found.values():
        name = adv.local_name or dev.name or ""
        if name.startswith(PREFIX):
            out[name[len(PREFIX):]] = dev.address
    return out


if __name__ == "__main__":
    import sys

    async def main():
        nodes = await find()
        print("found:", nodes)
        if len(sys.argv) > 2:
            node, cmd = sys.argv[1], " ".join(sys.argv[2:])
            await send(nodes[node], cmd)
            print(f"sent '{cmd}' to {node}")

    asyncio.run(main())
