// GoGo Water — Node2 (ESP32-S3): lid (Hall KY-003, interrupt) + light (BH1750) -> Gateway via ESP-NOW
//
// Wiring:
//   KY-003 Hall : + -> 3V3, - -> GND, S -> GPIO5   (output LOW when a magnet is near)
//   BH1750      : VCC -> 3V3, GND -> GND, SDA -> GPIO8, SCL -> GPIO9, ADDR -> GND (address 0x23)
// Board: ESP32S3 Dev Module · Flash 16MB · PSRAM OPI · USB CDC On Boot = Disabled (use the COM port)
// Serial Monitor: 115200 baud
//
// This folder needs:
//   node_msg.h — unchanged copy of firmware/common/node_msg.h
//   secrets.h  — git-ignored, same as Node1: WIFI_SSID and GATEWAY_MAC_BYTES
//
// Sends (README §11):
//   MSG_LID_EVENT immediately when the lid opens/closes (on close: lid_open_s = seconds it was open)
//   MSG_READING every 5 s: lux + lid state in flags
//
// E2 (interrupt): the ISR only records "the pin changed" — debounce, reading and sending happen in loop().

#include <WiFi.h>
#include <Wire.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_random.h>
#include "node_msg.h"

#if !__has_include("secrets.h")
#error "secrets.h missing: copy it from Node1 (WIFI_SSID + GATEWAY_MAC_BYTES)"
#endif
#include "secrets.h"
#ifndef WIFI_SSID
#error "secrets.h must define WIFI_SSID"
#endif
#ifndef GATEWAY_MAC_BYTES
#error "secrets.h must define GATEWAY_MAC_BYTES, e.g. {0x28, 0x56, 0x2F, 0x49, 0xCD, 0xE4}"
#endif

// ---------------- settings ----------------
#define NODE_ID             2
#define READ_EVERY_MS       5000   // MSG_READING period (README §11)
#define DEBOUNCE_MS         300    // pin must stay the same this long before we accept a lid change
#define RESCAN_AFTER_FAILS  5
// 1 = magnet near the sensor (pin LOW) means the lid is CLOSED (magnet on the lid, sensor on the neck).
// If the test shows the opposite, change to 0.
#define MAGNET_MEANS_CLOSED 1

const int HALL_PIN = 5;
const int SDA_PIN  = 8;
const int SCL_PIN  = 9;
const uint8_t BH1750_ADDR = 0x23;

uint8_t GATEWAY_MAC[6] = GATEWAY_MAC_BYTES;

// ---------------- state ----------------
volatile bool     hallChanged = false;   // set by the ISR
volatile uint32_t hallChangedAt = 0;     // millis() of the last edge (for debounce)

bool     lidOpen = false;                // accepted (debounced) lid state
uint32_t lidOpenedAt = 0;                // millis() when the lid opened
bool     lightOk = false;

uint32_t bootId = 0;
uint32_t seq = 0;
uint32_t lastReadAt = 0;
int      failStreak = 0;
volatile int lastSendOk = -1;

// ---------------- ISR (E2) ----------------
// Keep it tiny: no Serial, no I2C, no esp_now_send here.
void IRAM_ATTR onHallEdge() {
  hallChanged = true;
  hallChangedAt = millis();
}

#if ESP_ARDUINO_VERSION >= ESP_ARDUINO_VERSION_VAL(3, 3, 0)
void onSent(const wifi_tx_info_t *info, esp_now_send_status_t status) {
#else
void onSent(const uint8_t *mac, esp_now_send_status_t status) {
#endif
  lastSendOk = (status == ESP_NOW_SEND_SUCCESS) ? 1 : 0;
}

// ---------------- sensors ----------------
bool readLidOpen() {
  bool magnetNear = (digitalRead(HALL_PIN) == LOW);
  return MAGNET_MEANS_CLOSED ? !magnetNear : magnetNear;
}

// BH1750 without a library: power on, continuous high-resolution mode (1 lx, ~120 ms per reading)
bool bh1750Begin() {
  Wire.beginTransmission(BH1750_ADDR);
  Wire.write(0x01);                          // power on
  if (Wire.endTransmission() != 0) return false;
  Wire.beginTransmission(BH1750_ADDR);
  Wire.write(0x10);                          // continuous H-resolution mode
  return Wire.endTransmission() == 0;
}

float bh1750ReadLux() {
  if (Wire.requestFrom(BH1750_ADDR, (uint8_t)2) != 2) return NAN;
  uint8_t hi = Wire.read();                  // MSB first (BH1750 sends high byte, then low byte)
  uint8_t lo = Wire.read();
  uint16_t raw = ((uint16_t)hi << 8) | lo;
  return raw / 1.2f;                         // datasheet: lux = count / 1.2
}

// ---------------- Wi-Fi channel (same as Node1) ----------------
int findHotspotChannel() {
  while (true) {
    Serial.printf("Scanning for hotspot \"%s\" ...\n", WIFI_SSID);
    int n = WiFi.scanNetworks();
    int ch = 0, bestRssi = -127;
    for (int i = 0; i < n; i++) {
      if (WiFi.SSID(i) == WIFI_SSID && WiFi.RSSI(i) > bestRssi) {
        bestRssi = WiFi.RSSI(i);
        ch = WiFi.channel(i);
      }
    }
    WiFi.scanDelete();
    if (ch > 0) {
      Serial.printf("Hotspot channel = %d (RSSI %d dBm)\n", ch, bestRssi);
      return ch;
    }
    Serial.println("Hotspot not found (is it on, and 2.4 GHz?) — retry in 3 s");
    delay(3000);
  }
}

void useHotspotChannel() {
  esp_wifi_set_channel(findHotspotChannel(), WIFI_SECOND_CHAN_NONE);
}

// ---------------- send ----------------
// Build + send one message, wait up to 100 ms for the MAC-layer ACK, rescan channel after many fails
void sendMsg(uint8_t type, float lux, uint32_t openSeconds) {
  NodeMsg m;
  nodeMsgInit(&m, NODE_ID, type, bootId, seq++, millis());   // TDS/turbidity stay "no data"
  if (lidOpen) m.flags |= FLAG_LID_OPEN;
  m.lux = lux;
  m.lid_open_s = openSeconds;

  lastSendOk = -1;
  esp_err_t r = esp_now_send(GATEWAY_MAC, (uint8_t *)&m, sizeof(m));
  uint32_t t0 = millis();
  while (r == ESP_OK && lastSendOk == -1 && millis() - t0 < 100) delay(1);

  const char *result = (r != ESP_OK) ? "send error"
                     : (lastSendOk == 1) ? "OK"
                     : (lastSendOk == 0) ? "FAIL" : "no callback";

  if (type == MSG_LID_EVENT) {
    if (lidOpen) Serial.printf("[TX] seq=%lu LID OPEN -> %s\n", (unsigned long)m.seq, result);
    else         Serial.printf("[TX] seq=%lu LID CLOSED open_s=%lu -> %s\n",
                               (unsigned long)m.seq, (unsigned long)openSeconds, result);
  } else {
    Serial.printf("[TX] seq=%lu lux=%.1f lid=%s -> %s\n", (unsigned long)m.seq, lux,
                  lidOpen ? "open" : "closed", result);
  }

  failStreak = (r == ESP_OK && lastSendOk == 1) ? 0 : failStreak + 1;
  if (failStreak >= RESCAN_AFTER_FAILS) {
    Serial.printf("%d failed sends in a row — rescanning hotspot channel\n", failStreak);
    useHotspotChannel();
    failStreak = 0;
  }
}

// ---------------- setup ----------------
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.printf("GoGo Water Node2 — sizeof(NodeMsg)=%u\n", (unsigned)sizeof(NodeMsg));

  Wire.begin(SDA_PIN, SCL_PIN);
  lightOk = bh1750Begin();
  Serial.println(lightOk ? "BH1750 OK (0x23)" : "BH1750 not found — check wiring / ADDR->GND (lux = none)");

  pinMode(HALL_PIN, INPUT_PULLUP);
  lidOpen = readLidOpen();
  if (lidOpen) lidOpenedAt = millis();
  Serial.printf("Lid at boot: %s\n", lidOpen ? "open" : "closed");
  attachInterrupt(digitalPinToInterrupt(HALL_PIN), onHallEdge, CHANGE);

  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  bootId = esp_random();
  Serial.printf("boot_id = %lu\n", (unsigned long)bootId);

  useHotspotChannel();

  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED");
    while (true) delay(1000);
  }
  esp_now_register_send_cb(onSent);

  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, GATEWAY_MAC, 6);
  peer.channel = 0;
  peer.encrypt = false;
  if (esp_now_add_peer(&peer) != ESP_OK) {
    Serial.println("Add peer FAILED — check GATEWAY_MAC_BYTES");
    while (true) delay(1000);
  }
  Serial.println("Node2 ready");
}

// ---------------- loop ----------------
void loop() {
  // 1) lid: the ISR saw an edge -> wait until the pin has been quiet for DEBOUNCE_MS, then decide
  if (hallChanged && millis() - hallChangedAt >= DEBOUNCE_MS) {
    hallChanged = false;
    bool nowOpen = readLidOpen();
    if (nowOpen != lidOpen) {                   // a real change, not bounce
      lidOpen = nowOpen;
      uint32_t openSeconds = 0;
      if (lidOpen) lidOpenedAt = millis();
      else         openSeconds = (millis() - lidOpenedAt) / 1000;
      sendMsg(MSG_LID_EVENT, lightOk ? bh1750ReadLux() : NAN, openSeconds);
    }
  }

  // 2) every 5 s: light + lid state
  if (lastReadAt == 0 || millis() - lastReadAt >= READ_EVERY_MS) {
    lastReadAt = millis();
    sendMsg(MSG_READING, lightOk ? bh1750ReadLux() : NAN, 0);
  }

  delay(5);
}
