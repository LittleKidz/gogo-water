// GoGo Water — Node1 (ESP32-S3 N16R8): read TDS + turbidity, send NodeMsg v2 to the Gateway
//
// LINK (choose below with LINK_UART):
//   1 = wired UART (default): no Wi-Fi radio at all -> avoids the brownout this board hits when the radio starts
//   0 = ESP-NOW (original design, README §2)
// The message itself is the same NodeMsg v2 (40 bytes, firmware/common/node_msg.h) on both links.
//
// Wiring (both sensors on ADC1):
//   TDS SEN0244   : + -> 3V3, - -> GND, A -> GPIO1
//   TS-300B       : VCC -> 5V (board's IN-OUT pad bridged so the 5V pin outputs USB 5V), GND -> GND,
//                   OUT -> 10k -> GPIO2 -> 10k -> GND  (divider halves the signal: pin max ~2.5 V < 3.3 V)
//                   turb_mv = mV AT GPIO2 (after the divider) — never multiplied back (README §9.1)
//   UART link     : Node1 GPIO17 (TX) -> Gateway GPIO16 (RX2) · Node1 GND -> Gateway GND (must be shared)
//                   Both boards are 3.3 V logic, so TX can be wired straight to RX.
// Board: ESP32S3 Dev Module · Flash 16MB · PSRAM OPI · USB CDC On Boot = Disabled (use the COM port)
// Serial Monitor: 115200 baud
//
// UART frame (one per message, 43 bytes):  0xAA 0x55 | NodeMsg (40 bytes) | XOR of the 40 NodeMsg bytes
//   0xAA 0x55 lets the Gateway find the start of a message in the byte stream;
//   the XOR byte lets it drop a message that was corrupted on the wire.
//
// This folder needs:
//   node_msg.h  — unchanged copy of firmware/common/node_msg.h (the shared contract)
//   secrets.h   — only for ESP-NOW (LINK_UART 0), git-ignored, must define:
//       #define WIFI_SSID         "hotspot-name"                          // to find the hotspot's channel
//       #define GATEWAY_MAC_BYTES {0x28, 0x56, 0x2F, 0x49, 0xCD, 0xE4}    // Gateway MAC (README §13)

#define LINK_UART  1               // 1 = wired UART to the Gateway · 0 = ESP-NOW

#include <esp_random.h>
#include <bootloader_random.h>
#include "node_msg.h"

#if !LINK_UART
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#if !__has_include("secrets.h")
#error "secrets.h missing: create it in this folder with WIFI_SSID and GATEWAY_MAC_BYTES (see top of this file)"
#endif
#include "secrets.h"
#ifndef WIFI_SSID
#error "secrets.h must define WIFI_SSID"
#endif
#ifndef GATEWAY_MAC_BYTES
#error "secrets.h must define GATEWAY_MAC_BYTES, e.g. {0x28, 0x56, 0x2F, 0x49, 0xCD, 0xE4}"
#endif
#endif

// ---------------- settings ----------------
#define NODE_ID             1
#define SEND_EVERY_MS       2000   // one MSG_READING every 2 s (README §10)
#define TURB_ENABLED        1      // 0 = turbidity sensor not fitted -> send turb_mv = NO_MV

const int   TDS_PIN     = 1;       // ADC1_CH0
const int   TURB_PIN    = 2;       // ADC1_CH1
const int   SAMPLES     = 30;      // median of 30 readings (README §10)
const float TEMPERATURE = 25.0;    // °C — Node1 has no temperature sensor

// ADC floor of THIS S3 board, measured with Node1_ADC_Test (TDS probe connected, NOT in water):
//   dry probe median = 0–6 mV · bottled (RO) water ≈ 30 mV (~14 ppm)
// Below the floor the reading is noise -> report 0 ppm (README §14). 10 mV ≈ 4 ppm.
const int   ADC_FLOOR_MV = 10;

#if LINK_UART
const int     LINK_TX_PIN  = 17;   // -> Gateway GPIO16 (RX2)
const int     LINK_RX_PIN  = 18;   // not used (one-way link), but Serial1 needs a pin number
const uint32_t LINK_BAUD   = 115200;
const uint8_t FRAME_START1 = 0xAA, FRAME_START2 = 0x55;
#else
#define RESCAN_AFTER_FAILS  5      // N failed sends in a row -> hotspot channel may have changed
uint8_t GATEWAY_MAC[6] = GATEWAY_MAC_BYTES;
int      failStreak = 0;
volatile int lastSendOk = -1;      // set by the send callback: -1 = no result yet, 1 = ok, 0 = fail
#endif

// ---------------- state ----------------
uint32_t bootId = 0;               // random once per boot
uint32_t seq    = 0;               // +1 per message, starts at 0 every boot
uint32_t lastSendAt = 0;

// ---------------- sensors ----------------
// Read a pin SAMPLES times (calibrated mV), sort, return the median.
// The median ignores the occasional spike that would pull an average off.
int readMedianMv(int pin) {
  int buf[SAMPLES];
  for (int i = 0; i < SAMPLES; i++) {
    buf[i] = analogReadMilliVolts(pin);
    delay(10);
  }
  for (int i = 1; i < SAMPLES; i++) {            // insertion sort
    int v = buf[i], j = i - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
    buf[j + 1] = v;
  }
  return (buf[SAMPLES / 2 - 1] + buf[SAMPLES / 2]) / 2;   // even count -> mean of the middle two
}

// DFRobot SEN0244 formula: temperature compensation, then cubic polynomial × 0.5 -> ppm
float voltageToTds(float volts, float tempC) {
  float v = volts / (1.0 + 0.02 * (tempC - 25.0));
  return (133.42 * v * v * v - 255.86 * v * v + 857.39 * v) * 0.5;
}

#if LINK_UART
// ---------------- UART link ----------------
// Write one frame; return true if all 43 bytes went into the UART buffer.
bool sendFrame(const NodeMsg &m) {
  const uint8_t *p = (const uint8_t *)&m;
  uint8_t x = 0;
  for (size_t i = 0; i < sizeof(NodeMsg); i++) x ^= p[i];
  size_t n = 0;
  n += Serial1.write(FRAME_START1);
  n += Serial1.write(FRAME_START2);
  n += Serial1.write(p, sizeof(NodeMsg));
  n += Serial1.write(x);
  return n == sizeof(NodeMsg) + 3;
}
#else
// ---------------- ESP-NOW link ----------------
// Send callback (runs in the Wi-Fi task). Signature changed in Arduino-ESP32 core 3.3.
#if ESP_ARDUINO_VERSION >= ESP_ARDUINO_VERSION_VAL(3, 3, 0)
void onSent(const wifi_tx_info_t *info, esp_now_send_status_t status) {
#else
void onSent(const uint8_t *mac, esp_now_send_status_t status) {
#endif
  lastSendOk = (status == ESP_NOW_SEND_SUCCESS) ? 1 : 0;
}

// Scan until WIFI_SSID is found; return its channel (strongest if several APs share the name)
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
#endif

// ---------------- setup ----------------
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.printf("GoGo Water Node1 — sizeof(NodeMsg)=%u · link=%s\n",
                (unsigned)sizeof(NodeMsg), LINK_UART ? "UART" : "ESP-NOW");

#if LINK_UART
  // No radio -> esp_random() alone is only pseudo-random. bootloader_random_enable() feeds the RNG
  // with ADC noise; it borrows the ADC, so do it BEFORE configuring the ADC pins and turn it off again.
  bootloader_random_enable();
  bootId = esp_random();
  bootloader_random_disable();
#endif

  analogReadResolution(12);
  analogSetPinAttenuation(TDS_PIN,  ADC_11db);   // ~0–3.1 V input range
  analogSetPinAttenuation(TURB_PIN, ADC_11db);

#if LINK_UART
  Serial1.begin(LINK_BAUD, SERIAL_8N1, LINK_RX_PIN, LINK_TX_PIN);
  Serial.printf("boot_id = %lu\n", (unsigned long)bootId);
  Serial.printf("Node1 ready — UART TX GPIO%d @ %lu baud, every %d ms\n",
                LINK_TX_PIN, (unsigned long)LINK_BAUD, SEND_EVERY_MS);
#else
  WiFi.mode(WIFI_STA);             // radio on (needed for ESP-NOW and for true randomness)
  WiFi.disconnect();               // don't join any network
  bootId = esp_random();           // hardware RNG is truly random while the radio is on
  Serial.printf("boot_id = %lu\n", (unsigned long)bootId);

  useHotspotChannel();             // same channel as the Gateway

  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED");
    while (true) delay(1000);
  }
  esp_now_register_send_cb(onSent);

  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, GATEWAY_MAC, 6);
  peer.channel = 0;                // 0 = whatever channel the radio is on now
  peer.encrypt = false;
  if (esp_now_add_peer(&peer) != ESP_OK) {
    Serial.println("Add peer FAILED — check GATEWAY_MAC_BYTES");
    while (true) delay(1000);
  }
  Serial.printf("Node1 ready — sending to %02X:%02X:%02X:%02X:%02X:%02X every %d ms\n",
                GATEWAY_MAC[0], GATEWAY_MAC[1], GATEWAY_MAC[2],
                GATEWAY_MAC[3], GATEWAY_MAC[4], GATEWAY_MAC[5], SEND_EVERY_MS);
#endif
}

// ---------------- loop ----------------
void loop() {
  // Fixed 2 s period measured from the start of the last send (reading takes ~0.6 s)
  if (lastSendAt != 0 && millis() - lastSendAt < SEND_EVERY_MS) { delay(5); return; }
  lastSendAt = millis();

  // 1) measure
  int   tdsMv  = readMedianMv(TDS_PIN);
  float tdsPpm = (tdsMv < ADC_FLOOR_MV) ? 0.0f : voltageToTds(tdsMv / 1000.0f, TEMPERATURE);
#if TURB_ENABLED
  uint16_t turbMv = (uint16_t)readMedianMv(TURB_PIN);   // mV AT THE PIN, never scaled back (README §9.1)
#else
  uint16_t turbMv = NO_MV;
#endif

  // 2) build the message — nodeMsgInit sets version=2, zeroes flags/lid_open_s/hmac,
  //    and sets every value to "no data" (NO_MV / NAN, incl. lux) before we fill ours in
  NodeMsg m;
  nodeMsgInit(&m, NODE_ID, MSG_READING, bootId, seq++, millis());
  m.tds_mv  = (uint16_t)tdsMv;
  m.tds_ppm = tdsPpm;
  m.turb_mv = turbMv;

  // 3) send
#if LINK_UART
  // UART is one-way: we can only know the bytes left this board, not that the Gateway got them.
  // The Gateway's [RX] node=1 line / [STATS] node1 rx= is the receive-side proof.
  const char *result = sendFrame(m) ? "UART sent 43 B" : "UART short write";
#else
  lastSendOk = -1;
  esp_err_t r = esp_now_send(GATEWAY_MAC, (uint8_t *)&m, sizeof(m));
  uint32_t t0 = millis();
  while (r == ESP_OK && lastSendOk == -1 && millis() - t0 < 100) delay(1);   // wait for the ACK callback
  const char *result = (r != ESP_OK)       ? "send error"
                     : (lastSendOk == 1)   ? "OK"
                     : (lastSendOk == 0)   ? "FAIL"
                                           : "no callback";
#endif

  if (turbMv == NO_MV)
    Serial.printf("[TX] seq=%lu tds_mv=%d tds_ppm=%.1f turb_mv=none -> %s\n",
                  (unsigned long)m.seq, tdsMv, tdsPpm, result);
  else
    Serial.printf("[TX] seq=%lu tds_mv=%d tds_ppm=%.1f turb_mv=%u -> %s\n",
                  (unsigned long)m.seq, tdsMv, tdsPpm, turbMv, result);

#if !LINK_UART
  // 4) many failures in a row: the hotspot (and so the Gateway) may have moved channel
  failStreak = (r == ESP_OK && lastSendOk == 1) ? 0 : failStreak + 1;
  if (failStreak >= RESCAN_AFTER_FAILS) {
    Serial.printf("%d failed sends in a row — rescanning hotspot channel\n", failStreak);
    useHotspotChannel();
    failStreak = 0;
  }
#endif
}
