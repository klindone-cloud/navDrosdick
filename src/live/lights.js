// Optional: drive the wall-light strip from the directions page. The light
// node (one ESP32 + LED strip) speaks BLE (see src/bluetooth.js) and knows
// these destinations; for anything else the lights just stay off.
// Web Bluetooth needs Chrome on Android/desktop and https (or localhost).
export const LIGHT_ROOMS = { "105": 1, "Holy Grounds": 2, HG: 2, "Elevator 3": 3 };

export const lightsSupported = () => typeof navigator !== "undefined" && "bluetooth" in navigator && window.isSecureContext;

export function lightIdFor(room) {
    if (!room) return null;
    return LIGHT_ROOMS[`${room.name} ${room.roomNumber}`] ?? LIGHT_ROOMS[room.roomNumber] ?? LIGHT_ROOMS[room.name] ?? null;
}
