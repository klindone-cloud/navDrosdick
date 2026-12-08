// navDrosdick tag: the thing being tracked.
//
// Flash this onto a spare ESP32 (battery/USB power bank) and carry it around.
// It just advertises the name below over BLE ~10 times a second; the scanner
// nodes pick it up and the map shows where it is.
//
// Flash with:  .\tracking\esp32\flash.ps1 -Sketch tag
//
// A phone can stand in, less reliably: the scanners only need to hear a BLE
// advertisement whose name starts with NAVTAG. On Android, set the Bluetooth
// device name to "NAVTAG-phone" and advertise it with nRF Connect (Advertiser,
// include the device name). iPhones only advertise while an app like that is
// open in the foreground.

#include <BLEDevice.h>
#include <BLEAdvertising.h>

const char* TAG_NAME = "NAVTAG-1"; // must start with NAVTAG; make each tag unique

void setup() {
    Serial.begin(115200);
    BLEDevice::init(TAG_NAME);
    BLEDevice::setPower(ESP_PWR_LVL_P9); // fixed, max power = steadier RSSI

    BLEAdvertising* adv = BLEDevice::getAdvertising();
    BLEAdvertisementData data;
    data.setFlags(0x06);   // general discoverable, BLE only
    data.setName(TAG_NAME); // put the name in the main advert, not just scan response
    adv->setAdvertisementData(data);
    adv->setMinInterval(0xA0); // 100 ms (units of 0.625 ms)
    adv->setMaxInterval(0xA0);
    BLEDevice::startAdvertising();

    Serial.printf("Advertising as %s\n", TAG_NAME);
}

void loop() {
    delay(1000);
}
