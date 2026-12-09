// navDrosdick light controller (final-demo Goal 3): takes route commands from
// the Raspberry Pi over Wi-Fi instead of Bluetooth.
//
// Joins the Pi's "navDrosdick" network, checks in with the Pi every 5 s
// (POST /api/lights/hello with its IP), and runs a tiny web server:
//   GET /cmd?c=<command>&seq=<n>   ->  {"ok":true,"cmd":"route 1","seq":n,"ms":<time to start>}
// The reply goes out only after the new pattern's first frame is on the
// strip, so the Pi's measured round trip is an upper bound on "command sent
// -> lights start" (the Goal 3 limit is 500 ms).
//
// Commands (same over USB serial, 115200 baud):
//   route <n>   blue chase along the whole strip toward the destination
//   zone <k>    the walker is in zone k (1-4): that quarter of the strip glows,
//               the chase runs on ahead of them
//   arrived     green pulse, then off
//   clear       off
//   pin <gpio> / leds <count>   strip wiring, saved to flash (reboots)
//   info
// Every command is logged on serial as "@L <millis> <command> seq=<n>" (the
// ESP32 serial log in the test plan).
//
// LED strip: WS2812/NeoPixel. Install "Adafruit NeoPixel" in the Arduino IDE
// (Library Manager) or: arduino-cli lib install "Adafruit NeoPixel"
// Without the library it still builds and runs: the pattern goes to serial
// and the board's LED blinks, so the Wi-Fi command path can be tested before
// the strip is built.
//
// Flash:  .\tracking\esp32\flash.ps1 -Sketch lights

#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <Preferences.h>

#if __has_include(<Adafruit_NeoPixel.h>)
#include <Adafruit_NeoPixel.h>
#define HAVE_STRIP 1
#else
#define HAVE_STRIP 0
#endif

const char* SSID = "navDrosdick";
const char* PASS = "drosdick";
const char* PI_HELLO = "http://10.42.0.1/api/lights/hello";
const float WIFI_DBM = 15; // our small C3 boards can't join at full power
const int ZONES = 4;
#ifndef LED_BUILTIN
#define LED_BUILTIN 8      // ESP32-C3 SuperMini blue LED (active low)
#endif

Preferences prefs;
WebServer server(80);
int ledPin = 4, ledCount = 60;
#if HAVE_STRIP
Adafruit_NeoPixel* strip = nullptr;
#endif

enum Mode { OFF, ROUTE, ZONE, ARRIVED };
Mode mode = OFF;
int routeId = 0, zoneK = 0;
uint32_t modeSince = 0, lastHello = 0;
String lastCmd = "clear";

// ---- drawing ----
void setPx(int i, uint8_t r, uint8_t g, uint8_t b) {
#if HAVE_STRIP
    if (strip && i >= 0 && i < ledCount) strip->setPixelColor(i, strip->Color(r, g, b));
#endif
}

void show() {
#if HAVE_STRIP
    if (strip) strip->show();
#endif
}

// one frame of the current pattern; cheap enough to call every 20 ms
void render() {
    uint32_t t = millis() - modeSince;
    int seg = max(1, ledCount / ZONES);
    for (int i = 0; i < ledCount; i++) setPx(i, 0, 0, 0);
    bool onboard = false;

    if (mode == ROUTE || mode == ZONE) {
        int from = mode == ZONE ? (zoneK - 1) * seg : 0;
        from = constrain(from, 0, ledCount - 1);
        // dim path ahead
        for (int i = from; i < ledCount; i++) setPx(i, 0, 0, 25);
        // the walker's zone glows
        if (mode == ZONE) for (int i = from; i < min(ledCount, from + seg); i++) setPx(i, 40, 60, 120);
        // chase: 5-LED comet, 40 LEDs/s, from the walker toward the destination
        int span = max(1, ledCount - from);
        int head = from + (int)((t * 40 / 1000) % (span + 6));
        for (int k = 0; k < 6; k++) {
            int i = head - k;
            if (i >= from && i < ledCount) setPx(i, 0, 80 - k * 12, 255 - k * 40);
        }
        onboard = (t / 250) % 2;
    } else if (mode == ARRIVED) {
        float f = 0.5f - 0.5f * cosf(t / 1000.0f * 2 * PI); // 1 Hz pulse
        uint8_t g = 20 + (uint8_t)(200 * f);
        for (int i = 0; i < ledCount; i++) setPx(i, 0, g, 20);
        onboard = f > 0.5f;
        if (t > 6000) { mode = OFF; lastCmd = "clear"; }
    }
    digitalWrite(LED_BUILTIN, onboard ? LOW : HIGH);
    show();
}

// ---- commands ----
bool applyCommand(String line) {
    line.trim();
    int sp = line.indexOf(' ');
    String verb = sp < 0 ? line : line.substring(0, sp);
    int arg = sp < 0 ? 0 : line.substring(sp + 1).toInt();
    if (verb == "route") { mode = ROUTE; routeId = arg; }
    else if (verb == "zone" && arg >= 1 && arg <= ZONES) { mode = ZONE; zoneK = arg; }
    else if (verb == "arrived") mode = ARRIVED;
    else if (verb == "clear") mode = OFF;
    else return false;
    modeSince = millis();
    lastCmd = line;
    render(); // first frame is out before we answer
    return true;
}

void handleCmd() {
    uint32_t t0 = micros();
    String c = server.arg("c");
    String seq = server.arg("seq");
    bool ok = applyCommand(c);
    uint32_t us = micros() - t0;
    Serial.printf("@L %lu %s seq=%s ok=%d us=%lu\n", (unsigned long)millis(), c.c_str(), seq.c_str(), ok, (unsigned long)us);
    String body = String("{\"ok\":") + (ok ? "true" : "false") + ",\"cmd\":\"" + c + "\",\"seq\":" +
                  (seq.length() ? seq : "0") + ",\"ms\":" + String(us / 1000.0, 2) + "}";
    server.sendHeader("Access-Control-Allow-Origin", "*");
    server.send(ok ? 200 : 400, "application/json", body);
}

void handleInfo() {
    String body = String("{\"id\":\"L1\",\"ip\":\"") + WiFi.localIP().toString() + "\",\"cmd\":\"" + lastCmd +
                  "\",\"leds\":" + ledCount + ",\"pin\":" + ledPin + ",\"strip\":" + (HAVE_STRIP ? "true" : "false") +
                  ",\"rssi\":" + WiFi.RSSI() + "}";
    server.send(200, "application/json", body);
}

void hello() {
    if (WiFi.status() != WL_CONNECTED) return;
    HTTPClient http;
    http.setTimeout(800);
    http.begin(PI_HELLO);
    http.addHeader("Content-Type", "application/json");
    String body = String("{\"id\":\"L1\",\"ip\":\"") + WiFi.localIP().toString() + "\",\"leds\":" + ledCount +
                  ",\"strip\":" + (HAVE_STRIP ? "true" : "false") + "}";
    int code = http.POST(body);
    if (code != 200) Serial.printf("@E hello -> %d\n", code);
    http.end();
}

void readSerial() {
    static String buf;
    while (Serial.available()) {
        char ch = Serial.read();
        if (ch != '\n' && ch != '\r') { if (buf.length() < 80) buf += ch; continue; }
        buf.trim();
        if (buf.startsWith("pin ") || buf.startsWith("leds ")) {
            prefs.begin("lights", false);
            prefs.putInt(buf.startsWith("pin ") ? "pin" : "leds", buf.substring(buf.indexOf(' ') + 1).toInt());
            prefs.end();
            Serial.println("@I saved, rebooting");
            delay(100);
            ESP.restart();
        } else if (buf == "info") {
            Serial.printf("@I {\"ip\":\"%s\",\"wifiStatus\":%d,\"pin\":%d,\"leds\":%d,\"strip\":%s,\"cmd\":\"%s\"}\n",
                          WiFi.localIP().toString().c_str(), (int)WiFi.status(), ledPin, ledCount,
                          HAVE_STRIP ? "true" : "false", lastCmd.c_str());
        } else if (buf.length()) {
            bool ok = applyCommand(buf);
            Serial.printf("@L %lu %s seq=serial ok=%d\n", (unsigned long)millis(), buf.c_str(), ok);
        }
        buf = "";
    }
}

uint32_t wifiStarted = 0;
void startWifi() {
    WiFi.disconnect(true);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(SSID, PASS);
    WiFi.setTxPower((wifi_power_t)(WIFI_DBM * 4));
    WiFi.setSleep(false); // answer commands right away, no modem-sleep wake-up delay
    wifiStarted = millis();
}

void setup() {
    Serial.begin(115200);
    delay(200);
    pinMode(LED_BUILTIN, OUTPUT);
    prefs.begin("lights", true);
    ledPin = prefs.getInt("pin", ledPin);
    ledCount = constrain(prefs.getInt("leds", ledCount), 4, 600);
    prefs.end();
#if HAVE_STRIP
    strip = new Adafruit_NeoPixel(ledCount, ledPin, NEO_GRB + NEO_KHZ800);
    strip->begin();
    strip->setBrightness(120);
    strip->show();
#endif
    Serial.printf("\nnavDrosdick lights: %d LEDs on GPIO %d (strip library %s)\n", ledCount, ledPin, HAVE_STRIP ? "yes" : "NO");
    startWifi();
    server.on("/cmd", handleCmd);
    server.on("/info", handleInfo);
    server.begin();
}

void loop() {
    readSerial();
    server.handleClient();
    if (WiFi.status() == WL_CONNECTED) {
        if (millis() - lastHello > 5000) { lastHello = millis(); hello(); }
    } else if (millis() - wifiStarted > 15000) {
        startWifi();
    }
    static uint32_t lastFrame = 0;
    if (millis() - lastFrame >= 20) { lastFrame = millis(); render(); }
}
