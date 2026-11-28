// navDrosdick BLE scanner node
//
// Mounted at a fixed spot in Drosdick. Every second it scans for BLE tags whose
// name starts with "NAVTAG" and POSTs how strongly it heard each one to the
// Raspberry Pi:
//   {"node":"N1","readings":[{"tag":"NAVTAG-1","rssi":-63}]}
//
// Arduino IDE setup:
//   - Board package: "esp32 by Espressif Systems" (3.x)
//   - Board: your ESP32 module (e.g. "ESP32 Dev Module")
//   - Tools > Partition Scheme: "Huge APP (3MB No OTA)"  <- BLE + WiFi need the room
//
// For each board: change NODE_ID to match an "id" in tracking/server/nodes.json.

#include <WiFi.h>
#include <HTTPClient.h>
#include <BLEDevice.h>
#include <BLEScan.h>
#include <BLEAdvertisedDevice.h>

// ---- change per board ----
const char* NODE_ID = "N1";

// ---- the Pi's access point (see tracking/pi/setup-pi.sh) ----
const char* WIFI_SSID = "navDrosdick";
const char* WIFI_PASS = "drosdick";
const char* SERVER_URL = "http://10.42.0.1/api/readings";

const char* TAG_PREFIX = "NAVTAG";
const int SCAN_SECONDS = 1;
const int MAX_TAGS = 16;

struct Seen { String name; int best; int sum; int count; };
Seen seen[MAX_TAGS];
int seenCount = 0;

class Callbacks : public BLEAdvertisedDeviceCallbacks {
    void onResult(BLEAdvertisedDevice dev) override {
        if (!dev.haveName()) return;
        String name = dev.getName().c_str();
        if (!name.startsWith(TAG_PREFIX)) return;
        int rssi = dev.getRSSI();
        for (int i = 0; i < seenCount; i++) {
            if (seen[i].name == name) {
                seen[i].sum += rssi;
                seen[i].count++;
                if (rssi > seen[i].best) seen[i].best = rssi;
                return;
            }
        }
        if (seenCount < MAX_TAGS) seen[seenCount++] = { name, rssi, rssi, 1 };
    }
};

BLEScan* scan;

void connectWifi() {
    if (WiFi.status() == WL_CONNECTED) return;
    Serial.printf("WiFi: connecting to %s", WIFI_SSID);
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) {
        delay(250);
        Serial.print(".");
    }
    Serial.println(WiFi.status() == WL_CONNECTED ? " ok, IP " + WiFi.localIP().toString() : " failed");
}

void setup() {
    Serial.begin(115200);
    delay(300);
    Serial.printf("\nnavDrosdick scanner %s\n", NODE_ID);

    connectWifi();

    BLEDevice::init("");
    scan = BLEDevice::getScan();
    scan->setAdvertisedDeviceCallbacks(new Callbacks(), true); // true = report duplicates
    scan->setActiveScan(true);   // ask for scan response too (that's where names often are)
    scan->setInterval(100);
    scan->setWindow(99);
}

void loop() {
    seenCount = 0;
    scan->start(SCAN_SECONDS, false); // blocks for SCAN_SECONDS
    scan->clearResults();

    // average of the samples, nudged toward the best one (reduces multipath dips)
    String body = String("{\"node\":\"") + NODE_ID + "\",\"readings\":[";
    for (int i = 0; i < seenCount; i++) {
        int avg = seen[i].sum / seen[i].count;
        int rssi = (avg + seen[i].best) / 2;
        if (i) body += ",";
        body += "{\"tag\":\"" + seen[i].name + "\",\"rssi\":" + rssi + "}";
    }
    body += "]}";

    connectWifi();
    if (WiFi.status() == WL_CONNECTED) {
        HTTPClient http;
        http.setTimeout(1500);
        http.begin(SERVER_URL);
        http.addHeader("Content-Type", "application/json");
        int code = http.POST(body);
        Serial.printf("%d  %s\n", code, body.c_str());
        http.end();
    }
}
