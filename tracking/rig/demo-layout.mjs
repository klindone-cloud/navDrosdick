// The final-demo layout: front entrance -> first-floor restrooms (181/182),
// split into four zones, one ESP32 scanner per zone (map px, same as the
// room polygons; 13 px = 1 m). Picked with zones-eval.mjs: the last scanner
// sits in the east hallway just south of restroom 182, so arriving there
// lands in Zone 4.
export const DEMO_ZONES = [
    { id: "Z1", name: "Zone 1: Entrance", x: 340, y: 730 },
    { id: "Z2", name: "Zone 2: West hall", x: 480, y: 597 },
    { id: "Z3", name: "Zone 3: Main hall", x: 660, y: 597 },
    { id: "Z4", name: "Zone 4: Restrooms", x: 778, y: 470 },
];
export const DEMO_ROUTE = [
    [318, 835], [330, 745], [385, 690], [385, 597], [530, 597], [640, 597], [780, 597], [780, 540], [775, 450], [790, 448],
];
