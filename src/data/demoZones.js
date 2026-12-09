// The final-demo layout: front entrance -> first-floor restroom 182, four
// zones, one scanner per zone (map px; 13 px = 1 m). Same spots as
// tracking/rig/demo-layout.mjs, which scored them in simulation.
export const DEMO_ZONES = [
    { zone: 1, name: "Zone 1: Entrance", hint: "inside the front doors, past the vestibule", x: 340, y: 730 },
    { zone: 2, name: "Zone 2: West hall", hint: "main hall at the Holy Grounds end of the atrium", x: 480, y: 597 },
    { zone: 3, name: "Zone 3: Main hall", hint: "main hall, between the atrium and the elevators", x: 660, y: 597 },
    { zone: 4, name: "Zone 4: Restrooms", hint: "east hallway by the elevators, just before restroom 182", x: 778, y: 470 },
];
