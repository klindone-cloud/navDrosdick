// navDrosdick BLE scanner node
//
// Mounted at a fixed spot in Drosdick. About once a second it scans for BLE
// tags whose name starts with "NAVTAG" and reports how strongly it heard each:
//   {"node":"N-64A8","readings":[{"tag":"NAVTAG-1","rssi":-63}]}
//
// The report goes out two ways, so the same firmware works everywhere:
//   - USB serial, as a line starting with "@R " (tracking/bridge/serial_bridge.py
//     forwards these to the server: plug nodes into a laptop or the Pi)
//   - WiFi POST to the server, whenever the configured network is in range
//
// It also broadcasts itself as a beacon named "NAVNODE-<id>", so a phone that
// can scan (e.g. the Bluefy browser on iPhone) can measure its own distance to
// each node instead of carrying a tag.
//
// Every board flashes the same sketch. The node names itself from its MAC
// (e.g. "N-64A8"); the server adds new nodes automatically and you place them
// on the map from /setup on your phone. Nothing to edit per board.
//
// Serial commands (115200 baud, newline-terminated), saved to flash:
//   info                    print id / WiFi / server
//   id N1                   rename this node
//   wifi <ssid> <password>  join a different network
//   server <url>            e.g. http://10.42.0.1/api/readings
//   mode beacon|scan|both|wifi
//                           beacon = only broadcast NAVNODE (phone does the
//                           measuring); scan = only listen for tags/nodes;
//                           both = default. One radio, so dedicated modes
//                           broadcast/hear far more often.
//                           wifi = no Bluetooth at all: listen to the Wi-Fi
//                           packets phones on the Pi's network send (sniffer
//                           mode, while staying connected) and report each
//                           phone's MAC + RSSI 3x a second. Tracks the iPhone
//                           itself, no tag needed. Switching to/from wifi reboots.
//   txpower <dBm>           beacon power, -24..21 on C3 (not saved; for test rigs)
//   wifiscan                list the WiFi networks this board can see (@W lines)
//   wifipower <dBm>         WiFi transmit power, 2..19.5 (default 15; small C3 boards
//                           often can't join at full power)
//   reset                   forget the above, back to defaults
//
// The same commands work over Bluetooth: connect to the node and write the text
// to characteristic CMD_UUID (tracking/rig uses this to drive boards on chargers).
//
// Arduino IDE / arduino-cli: board package "esp32 by Espressif" 3.x.
// Works on ESP32, ESP32-C3 and ESP32-S3.

#include <WiFi.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <BLEDevice.h>
#include <BLEScan.h>
#include <BLEAdvertisedDevice.h>
#include <BLEAdvertising.h>
#include <BLEServer.h>
#include <esp_bt.h>
#include <esp_wifi.h>

#define CMD_SERVICE_UUID "6e400101-d705-4a1b-9c1e-0d705d0c0001"
#define CMD_UUID         "6e400102-d705-4a1b-9c1e-0d705d0c0001"

// ---- defaults: the Pi's access point (see tracking/pi/setup-pi.sh) ----
const char* DEFAULT_SSID = "navDrosdick";
const char* DEFAULT_PASS = "drosdick";
const char* DEFAULT_SERVER = "http://10.42.0.1/api/readings";
const float DEFAULT_WIFI_DBM = 15; // see startWifi(); 19.5 (full) fails on our C3 boards

const char* TAG_PREFIX = "NAVTAG";
const uint32_t SCAN_MS = 1000;
const int MAX_TAGS = 24;

Preferences prefs;
String nodeId, wifiSsid, wifiPass, serverUrl, nodeMode;

String pendingCmd;          // command written over BLE, run from loop()
int beaconDbm = 9;
float wifiPowerDbm = 15;    // loaded from settings in loadSettings()
volatile bool restartAdvertising = false;
volatile bool dropClient = false;
BLEServer* bleServer = nullptr;

struct Seen { String name; int best; int sum; int count; };
Seen seen[MAX_TAGS];
volatile int seenCount = 0;

class Callbacks : public BLEAdvertisedDeviceCallbacks {
    void onResult(BLEAdvertisedDevice dev) override {
        if (!dev.haveName()) return;
        String name = dev.getName().c_str();
        // tags, plus the other nodes' beacons (node-to-node RSSI: calibration
        // and test rigs, where one board stands in for the phone)
        if (!name.startsWith(TAG_PREFIX) && !name.startsWith("NAVNODE-")) return;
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

// ---- Wi-Fi sniffer (mode wifi) ----
// Every station on the Pi's network that sends a frame to the AP (data, null
// data while the phone dozes, management) is averaged here per MAC. The radio
// is already on the AP's channel because we're connected to it.
const uint32_t WIFI_REPORT_MS = 300;
const int MAX_MACS = 16;
struct MacSeen { uint8_t mac[6]; int32_t sum; int16_t best; uint16_t count; };
MacSeen macs[MAX_MACS];
volatile int macCount = 0;
portMUX_TYPE macMux = portMUX_INITIALIZER_UNLOCKED;
uint8_t apBssid[6], ownMac[6];
bool sniffing = false;
bool wifiMode() { return nodeMode == "wifi"; }

void sniffCallback(void* buf, wifi_promiscuous_pkt_type_t type) {
    if (type != WIFI_PKT_DATA && type != WIFI_PKT_MGMT) return;
    const wifi_promiscuous_pkt_t* pkt = (const wifi_promiscuous_pkt_t*)buf;
    if (pkt->rx_ctrl.sig_len < 24) return;
    const uint8_t* h = pkt->payload;
    if (h[1] & 0x02) return;                       // FromDS: sent by the AP, not a phone
    const uint8_t *a1 = h + 4, *a2 = h + 10, *a3 = h + 16;
    if (memcmp(a1, apBssid, 6) != 0 && memcmp(a3, apBssid, 6) != 0) return; // not our network
    if (memcmp(a2, apBssid, 6) == 0 || memcmp(a2, ownMac, 6) == 0) return;
    if (a2[0] & 0x01) return;                      // group address can't be a sender
    int rssi = pkt->rx_ctrl.rssi;
    portENTER_CRITICAL(&macMux); // runs in the Wi-Fi task, not an ISR
    int i = 0;
    for (; i < macCount; i++) if (memcmp(macs[i].mac, a2, 6) == 0) break;
    if (i == macCount && macCount < MAX_MACS) {
        memcpy(macs[i].mac, a2, 6);
        macs[i].sum = 0; macs[i].best = -127; macs[i].count = 0;
        macCount++;
    }
    if (i < macCount) {
        macs[i].sum += rssi;
        macs[i].count++;
        if (rssi > macs[i].best) macs[i].best = rssi;
    }
    portEXIT_CRITICAL(&macMux);
}

void stopSniffer() {
    if (!sniffing) return;
    esp_wifi_set_promiscuous(false);
    sniffing = false;
}

void manageSniffer() {
    if (!wifiMode()) return;
    bool up = WiFi.status() == WL_CONNECTED;
    if (up && !sniffing) {
        memcpy(apBssid, WiFi.BSSID(), 6);
        WiFi.macAddress(ownMac);
        WiFi.setSleep(false); // modem sleep would miss most frames
        wifi_promiscuous_filter_t filt = { .filter_mask = WIFI_PROMIS_FILTER_MASK_MGMT | WIFI_PROMIS_FILTER_MASK_DATA };
        esp_wifi_set_promiscuous_filter(&filt);
        esp_wifi_set_promiscuous_rx_cb(&sniffCallback);
        esp_wifi_set_promiscuous(true);
        sniffing = true;
        Serial.printf("@I {\"node\":\"%s\",\"sniffing\":true,\"channel\":%d}\n", nodeId.c_str(), WiFi.channel());
    } else if (!up && sniffing) {
        stopSniffer();
    }
}

// reused HTTP connection: a new TCP handshake per report costs ~50 ms
HTTPClient reportHttp;
void postReport(const String& body) {
    if (WiFi.status() != WL_CONNECTED) return;
    reportHttp.setReuse(true);
    reportHttp.setTimeout(800);
    reportHttp.begin(serverUrl);
    reportHttp.addHeader("Content-Type", "application/json");
    int code = reportHttp.POST(body);
    if (code != 200) Serial.printf("@E POST %s -> %d\n", serverUrl.c_str(), code);
    reportHttp.end();
}

String defaultId() {
    uint8_t mac[6];
    WiFi.macAddress(mac);
    char buf[12];
    snprintf(buf, sizeof buf, "N-%02X%02X", mac[4], mac[5]);
    return String(buf);
}

void loadSettings() {
    prefs.begin("nav", true);
    nodeId = prefs.getString("id", "");
    wifiSsid = prefs.getString("ssid", DEFAULT_SSID);
    wifiPass = prefs.getString("pass", DEFAULT_PASS);
    serverUrl = prefs.getString("server", DEFAULT_SERVER);
    nodeMode = prefs.getString("mode", "both");
    wifiPowerDbm = prefs.getFloat("wifipwr", DEFAULT_WIFI_DBM);
    prefs.end();
    if (nodeId.isEmpty()) nodeId = defaultId();
}

void saveSetting(const char* key, const String& value) {
    prefs.begin("nav", false);
    prefs.putString(key, value);
    prefs.end();
}

void printInfo() {
    // wifiStatus: 0 idle, 1 network not found, 3 connected, 4 failed (password?), 6 disconnected, 255 off (resting between tries)
    Serial.printf("@I {\"node\":\"%s\",\"wifi\":\"%s\",\"connected\":%s,\"wifiStatus\":%d,\"ip\":\"%s\",\"server\":\"%s\",\"txpower\":%d,\"wifipower\":%.1f,\"mode\":\"%s\"}\n",
                  nodeId.c_str(), wifiSsid.c_str(), WiFi.status() == WL_CONNECTED ? "true" : "false", (int)WiFi.status(),
                  WiFi.localIP().toString().c_str(), serverUrl.c_str(), beaconDbm, wifiPowerDbm, nodeMode.c_str());
}

// WiFi and BLE share one radio. If the network isn't around, searching for it
// steals most of the BLE scan time, so give up for a minute between tries.
const uint32_t WIFI_TRY_MS = 15000, WIFI_REST_MS = 60000;
uint32_t wifiStarted = 0, wifiRestUntil = 0;

void startWifi() {
    stopSniffer();
    WiFi.disconnect(true);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(wifiSsid.c_str(), wifiPass.c_str()); // non-blocking; serial keeps working without it
    // Small ESP32-C3 boards (tiny ceramic antenna) often hear the network but can't
    // join it at full power; a lower WiFi power fixes that. Units: 0.25 dBm.
    WiFi.setTxPower((wifi_power_t)(wifiPowerDbm * 4));
    if (wifiMode()) WiFi.setSleep(false);
    wifiStarted = millis();
    wifiRestUntil = 0;
}

void manageWifi() {
    uint32_t now = millis();
    if (WiFi.status() == WL_CONNECTED) return;
    if (wifiMode()) {
        // Wi-Fi is the only job in this mode: keep trying, no resting
        if (now - wifiStarted > WIFI_TRY_MS) startWifi();
        return;
    }
    if (wifiRestUntil) {
        if ((int32_t)(now - wifiRestUntil) >= 0) startWifi();
    } else if (now - wifiStarted > WIFI_TRY_MS) {
        WiFi.disconnect(true);
        WiFi.mode(WIFI_OFF);
        wifiRestUntil = now + WIFI_REST_MS;
    }
}

// ESP32-C3/S3 power levels run -24..+21 dBm in 3 dB steps; classic ESP32 -12..+9
void setBeaconPower(int dbm) {
    if (nodeMode == "wifi") return; // Bluetooth is off in wifi mode
#if CONFIG_IDF_TARGET_ESP32
    const int lo = -12, hi = 9;
#else
    const int lo = -24, hi = 21;
#endif
    dbm = constrain(dbm, lo, hi);
    int level = (dbm - lo) / 3;
    beaconDbm = lo + level * 3;
    esp_ble_tx_power_set(ESP_BLE_PWR_TYPE_ADV, (esp_power_level_t)level);
    esp_ble_tx_power_set(ESP_BLE_PWR_TYPE_DEFAULT, (esp_power_level_t)level);
}

// scan-only nodes still beacon once a second so they stay findable/controllable
void applyAdvertisingInterval() {
    BLEAdvertising* adv = BLEDevice::getAdvertising();
    uint16_t units = nodeMode == "scan" ? 0x640 : 0xA0; // 1000 ms : 100 ms (0.625 ms units)
    BLEDevice::stopAdvertising();
    adv->setMinInterval(units);
    adv->setMaxInterval(units);
    BLEDevice::startAdvertising();
}

class CmdCallbacks : public BLECharacteristicCallbacks {
    void onWrite(BLECharacteristic* c) override {
        pendingCmd = String(c->getValue().c_str());
        dropClient = true;
    }
};


// keep beaconing while a controller is connected (phones must never lose us),
// and hang up right after a command so the link doesn't linger
class ServerCallbacks : public BLEServerCallbacks {
    void onConnect(BLEServer*) override { restartAdvertising = true; }
    void onDisconnect(BLEServer*) override { restartAdvertising = true; }
};

void handleCommand(String line) {
    line.trim();
    if (line.isEmpty()) return;
    int sp = line.indexOf(' ');
    String cmd = sp < 0 ? line : line.substring(0, sp);
    String arg = sp < 0 ? "" : line.substring(sp + 1);
    arg.trim();

    if (cmd == "id" && arg.length()) {
        nodeId = arg.substring(0, 24);
        saveSetting("id", nodeId);
        printInfo();
        delay(100);
        ESP.restart(); // re-advertise under the new name
    } else if (cmd == "wifi" && arg.length()) {
        int sp2 = arg.indexOf(' ');
        wifiSsid = sp2 < 0 ? arg : arg.substring(0, sp2);
        wifiPass = sp2 < 0 ? "" : arg.substring(sp2 + 1);
        saveSetting("ssid", wifiSsid);
        saveSetting("pass", wifiPass);
        startWifi();
    } else if (cmd == "server" && arg.length()) {
        serverUrl = arg;
        saveSetting("server", serverUrl);
    } else if (cmd == "mode" && (arg == "beacon" || arg == "scan" || arg == "both" || arg == "wifi")) {
        bool reboot = (arg == "wifi") != wifiMode();
        nodeMode = arg;
        saveSetting("mode", nodeMode);
        if (reboot) {
            printInfo();
            delay(100);
            ESP.restart(); // Bluetooth is set up (or not) at boot
        }
        applyAdvertisingInterval();
    } else if (cmd == "wifipower" && arg.length()) {
        wifiPowerDbm = constrain(arg.toFloat(), 2.0f, 19.5f);
        prefs.begin("nav", false);
        prefs.putFloat("wifipwr", wifiPowerDbm);
        prefs.end();
        startWifi();
    } else if (cmd == "wifiscan") {
        // which networks can this board see? (pauses BLE for a few seconds)
        if (WiFi.getMode() == WIFI_OFF) WiFi.mode(WIFI_STA);
        int n = WiFi.scanNetworks();
        for (int i = 0; i < n; i++) {
            Serial.printf("@W {\"ssid\":\"%s\",\"rssi\":%d,\"channel\":%d}\n", WiFi.SSID(i).c_str(), WiFi.RSSI(i), WiFi.channel(i));
        }
        WiFi.scanDelete();
        startWifi();
    } else if (cmd == "txpower" && arg.length()) {
        setBeaconPower(arg.toInt());
    } else if (cmd == "reset") {
        prefs.begin("nav", false);
        prefs.clear();
        prefs.end();
        loadSettings();
        startWifi();
    } else if (cmd != "info") {
        Serial.println("@E unknown command: " + line);
        return;
    }
    printInfo();
}

void readSerial() {
    static String buf;
    while (Serial.available()) {
        char c = Serial.read();
        if (c == '\n' || c == '\r') {
            if (buf.length()) handleCommand(buf);
            buf = "";
        } else if (buf.length() < 120) {
            buf += c;
        }
    }
}

void setup() {
    Serial.begin(115200);
    delay(200);

    WiFi.mode(WIFI_STA); // needed before reading the MAC
    loadSettings();
    Serial.printf("\nnavDrosdick scanner %s (mode %s)\n", nodeId.c_str(), nodeMode.c_str());
    startWifi();
    if (wifiMode()) {
        printInfo();
        return; // no Bluetooth: the whole radio listens to Wi-Fi
    }

    String beaconName = "NAVNODE-" + nodeId;
    BLEDevice::init(beaconName.c_str());
    setBeaconPower(9); // fixed power = steadier RSSI at the phone

    // command channel over BLE (same text commands as serial)
    bleServer = BLEDevice::createServer();
    bleServer->setCallbacks(new ServerCallbacks());
    BLEService* svc = bleServer->createService(CMD_SERVICE_UUID);
    BLECharacteristic* cmdChar = svc->createCharacteristic(
        CMD_UUID, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
    cmdChar->setCallbacks(new CmdCallbacks());
    svc->start();

    // beacon: the name goes in the main advert so phones see it without a scan request
    BLEAdvertising* adv = BLEDevice::getAdvertising();
    BLEAdvertisementData data;
    data.setFlags(0x06);
    data.setName(beaconName.c_str());
    adv->setAdvertisementData(data);
    applyAdvertisingInterval();

    scan = BLEDevice::getScan();
    scan->setAdvertisedDeviceCallbacks(new Callbacks(), true); // true = report duplicates
    scan->setActiveScan(true);   // ask for scan response too (names are often there)
    scan->setInterval(100);
    scan->setWindow(90);         // leave the radio a little time for WiFi
    printInfo();
}

void wifiLoop() {
    manageSniffer();
    delay(WIFI_REPORT_MS);

    MacSeen copy[MAX_MACS];
    int n;
    portENTER_CRITICAL(&macMux);
    n = macCount;
    memcpy(copy, macs, sizeof(MacSeen) * n);
    macCount = 0;
    portEXIT_CRITICAL(&macMux);

    String body = String("{\"node\":\"") + nodeId + "\",\"readings\":[";
    for (int i = 0; i < n; i++) {
        int avg = copy[i].sum / (int)copy[i].count;
        int rssi = (avg + copy[i].best) / 2; // same as BLE: average nudged toward the best
        char tag[20];
        snprintf(tag, sizeof tag, "MAC:%02x%02x%02x%02x%02x%02x", copy[i].mac[0], copy[i].mac[1], copy[i].mac[2],
                 copy[i].mac[3], copy[i].mac[4], copy[i].mac[5]);
        if (i) body += ",";
        body += String("{\"tag\":\"") + tag + "\",\"rssi\":" + rssi + ",\"n\":" + copy[i].count + "}";
    }
    body += "]}";
    Serial.println("@R " + body);
    postReport(body);
}

void loop() {
    readSerial();
    manageWifi();
    if (wifiMode()) {
        if (pendingCmd.length()) {
            String c = pendingCmd;
            pendingCmd = "";
            handleCommand(c);
        }
        wifiLoop();
        return;
    }
    if (pendingCmd.length()) {
        String c = pendingCmd;
        pendingCmd = "";
        handleCommand(c);
    }
    if (dropClient && bleServer) {
        dropClient = false;
        delay(50); // let the write response go out first
        bleServer->disconnect(bleServer->getConnId());
    }
    if (restartAdvertising) {
        restartAdvertising = false;
        BLEDevice::startAdvertising();
    }

    seenCount = 0;
    if (nodeMode == "beacon") {
        delay(SCAN_MS); // radio stays free for advertising; still heartbeat below
    } else {
        scan->start(SCAN_MS / 1000, false); // blocks for one scan
        scan->clearResults();
    }

    // average of the samples, nudged toward the best one (reduces multipath dips)
    String body = String("{\"node\":\"") + nodeId + "\",\"readings\":[";
    for (int i = 0; i < seenCount; i++) {
        int avg = seen[i].sum / seen[i].count;
        int rssi = (avg + seen[i].best) / 2;
        if (i) body += ",";
        body += "{\"tag\":\"" + seen[i].name + "\",\"rssi\":" + rssi + ",\"n\":" + seen[i].count + "}";
    }
    body += "]}";

    Serial.println("@R " + body); // picked up by the USB bridge if one is listening

    if (WiFi.status() == WL_CONNECTED) {
        HTTPClient http;
        http.setTimeout(800);
        http.begin(serverUrl);
        http.addHeader("Content-Type", "application/json");
        int code = http.POST(body);
        if (code != 200) Serial.printf("@E POST %s -> %d\n", serverUrl.c_str(), code);
        http.end();
    }
}
