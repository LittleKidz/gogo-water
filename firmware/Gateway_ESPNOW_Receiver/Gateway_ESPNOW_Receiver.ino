// GoGo Water — Gateway (DOIT ESP32 DEVKIT V1)
//   tap: ultrasonic cup detection -> servo, 8 s timeout, DS18B20 water temp, OLED
//   cloud: Node1 over UART2 (GPIO16) + Node2 over ESP-NOW -> HTTPS POST /api/ingest · water check via POST /api/check
// Board: "DOIT ESP32 DEVKIT V1" (esp32:esp32:esp32doit-devkit-v1) · Serial Monitor 115200 baud
//
// Setup: copy ../secrets.example.h to THIS folder as secrets.h and fill in the values.
//        node_msg.h is a copy of ../common/node_msg.h — keep them identical.
// The hotspot must be 2.4 GHz (iPhone: "Maximize Compatibility" on).
//
// Two tasks — the tap NEVER waits for the network:
//   core 1  loop()     : ultrasonic -> state machine -> servo / 8 s timeout · DS18B20 · OLED
//   core 0  cloudTask  : WiFi + ESP-NOW · rx queue -> POST /api/ingest · POST /api/check
//   ESP-NOW callback --rxQueue--> cloudTask        loop --checkQueue--> cloudTask
//   loop uartPoll()  --rxQueue--> cloudTask        (both links feed the same queue -> same handling)
//
// Wired link (Node1 browns out when its Wi-Fi radio starts):
//   Node1 GPIO17 (TX) -> Gateway GPIO16 (RX2) · GND -> GND (must be shared) · 115200 8N1
//   frame: 0xAA 0x55 | NodeMsg (40 bytes) | XOR of the 40 NodeMsg bytes
//   bad XOR -> uart_bad++ · bad version/type/node_id -> rejected++ (same check as ESP-NOW)
//   cloudTask writes results into `sh` (shared struct, guarded by a spinlock); loop only reads it.
//
// Water decision (waterSafe):
//   cloud result unsafe -> false · safe / warning -> true (warning shows "WARN")
//   AND live guard: needs a FRESH Node1 TDS (< TDS_STALE_MS old) that is <= TDS_LIMIT
//   no cloud result yet, or last /api/check failed -> local rule only (fail-safe):
//   fresh TDS <= TDS_LIMIT -> true, otherwise false.

#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ESP32Servo.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

#if !__has_include("secrets.h")
#error "secrets.h missing: copy firmware/secrets.example.h into this sketch folder as secrets.h"
#endif
#include "secrets.h"     // WIFI_SSID, WIFI_PASSWORD, API_URL, DEVICE_TOKEN (git-ignored)
#include "ca_cert.h"     // ROOT_CA (public root certificates)
#include "node_msg.h"    // NodeMsg v2 (copy of firmware/common/node_msg.h)

// ================= Modes =================
#define DEMO_MODE  1     // 1 = periodic check every 5 min (demo) · 0 = every 6 h (real use)
#define TEST_MODE  1     // 1 = Serial commands: "tds <ppm>", "check", "cup", "help"

// ================= Cloud check settings =================
const uint32_t CHECK_INTERVAL_MS = DEMO_MODE ? 5UL * 60 * 1000 : 6UL * 60 * 60 * 1000;
const float    TDS_DELTA         = 50.0;               // ppm change since last check -> trigger "delta"
const float    TDS_LIMIT         = 1000.0;             // local rule / live guard (ppm)
const uint32_t CHECK_WAIT_MS     = 6000;               // CHECKING: max wait for the cloud answer
const uint32_t RESULT_MAX_AGE_MS = 10UL * 60 * 1000;   // CHECKING fallback: reuse last result if younger
const uint32_t TDS_STALE_MS      = 60000;              // Node1 value older than this = no value
const uint32_t BOOT_WAIT_TDS_MS  = 15000;              // boot check waits this long for a first TDS
const uint32_t CHECK_RETRY_MS    = 60000;              // after a failed check, retry sooner than the interval
const uint32_t DELTA_MIN_GAP_MS  = 20000;              // at most one "delta" check per 20 s
const uint32_t LID_MIN_OPEN_S    = 2;                  // lid must have been open this long to trigger "lid_closed"
const uint32_t LID_CHECK_GAP_MS  = 30000;              // at most one "lid_closed" check per 30 s
const uint32_t HTTP_TIMEOUT_MS   = 10000;
#define RX_QUEUE_LEN    32
#define BATCH_MAX       10
#define STATS_EVERY_MS  30000
#define SIM_CUP_MS      15000                          // TEST_MODE "cup": pretend a cup is there this long

// ================= Tap (from embedded_project/Gateway — pins, distances, timeout unchanged) =================
const int TRIG = 26, ECHO = 27, SERVO_PIN = 13, LED = 2, DS_PIN = 4;
const int UART_RX_PIN = 16, UART_TX_PIN = 17;   // Serial2 from Node1 (TX pin unused: one-way link)
const uint32_t UART_BAUD = 115200;
const uint32_t UART_GAP_MS = 100;               // frame stalled this long mid-way -> resync
const int CLOSE_DEG = 30, OPEN_DEG = 180;
const float OPEN_CM = 10.0, CLOSE_CM = 15.0;
const int NEED_OPEN = 3;
const unsigned long TIMEOUT_MS = 8000;

enum State { WAIT_CUP, CHECKING, OPEN, WAIT_REMOVE };
const char* NAMES[] = { "WAIT CUP", "CHECKING", "OPEN", "REMOVE CUP" };
State st = WAIT_CUP;

Servo s;
OneWire ow(DS_PIN);
DallasTemperature ds(&ow);
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
bool oledOk = false;

bool waterSafe = false;                 // decided every tick by decide()
const char* safeLabel = "AI OFF";       // OLED top line: SAFE / WARN / UNSAFE / AI OFF
float tempC = NAN, lastCm = -1;
unsigned long tRead = 0, tMove = 0, tOpen = 0, tTemp = 0, tOled = 0, tCheck = 0;
int hits = 0; uint16_t hist = 0;
uint32_t simCupUntil = 0;

// ================= Shared between loop (core 1) and cloudTask (core 0) =================
enum Verdict : int8_t { V_NONE = -1, V_SAFE = 0, V_WARN = 1, V_UNSAFE = 2 };
struct Decision { bool safe; const char* label; };        // result of decide()

struct Shared {
  // latest Node1 values (written by cloudTask)
  float    tdsPpm  = NAN;
  float    turbMv  = NAN;
  uint32_t tdsAt   = 0;        // millis() when received, 0 = never
  // gateway water temperature (written by loop)
  float    tempC   = NAN;
  // last SUCCESSFUL /api/check (written by cloudTask)
  int8_t   cloud   = V_NONE;
  bool     cloudAi = false;    // false = server answered with source "rule_only"
  uint32_t cloudAt = 0;
  bool     lastCheckFailed = false;
  // answer to the loop's request
  uint32_t doneId  = 0;
  bool     doneOk  = false;
};
Shared sh;
portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;

// fake = TEST_MODE "tds" (never uploaded) · viaUart = came over the wire (no RSSI -> "rssi":null)
struct RxItem { NodeMsg msg; int8_t rssi; bool fake; bool viaUart; };
struct CheckReq { uint32_t id; const char* trigger; };     // id 0 = nobody waits for the answer

QueueHandle_t rxQueue, checkQueue;
volatile uint32_t dropped = 0, rejected = 0, uartBad = 0;
portMUX_TYPE cntMux = portMUX_INITIALIZER_UNLOCKED;        // counters are bumped from core 0 AND core 1
void countUp(volatile uint32_t &c) { portENTER_CRITICAL(&cntMux); c = c + 1; portEXIT_CRITICAL(&cntMux); }

// Same contract check for both links (README §9.1)
bool msgValid(const NodeMsg &m) {
  return m.version == NODE_MSG_VERSION &&
         (m.type == MSG_READING || m.type == MSG_LID_EVENT) &&
         m.node_id >= 1 && m.node_id <= 32;
}
uint32_t reqId = 0;                                        // loop's last CHECKING request

// ======================================================================
//                              TAP (loop, core 1)
// ======================================================================
float readCM() {
  digitalWrite(TRIG, LOW); delayMicroseconds(2);
  digitalWrite(TRIG, HIGH); delayMicroseconds(10); digitalWrite(TRIG, LOW);
  unsigned long us = pulseIn(ECHO, HIGH, 25000);
  return us ? us / 58.0 : -1;
}

float readDist() {                        // TEST_MODE "cup" overrides the sensor for a while
  if (simCupUntil && (int32_t)(millis() - simCupUntil) < 0) return 5.0;
  simCupUntil = 0;
  return readCM();
}

void closeTap(State next, const char* why) {
  s.write(CLOSE_DEG); tMove = millis(); hits = 0; hist = 0; st = next;
  Serial.printf("CLOSE (%s)\n", why);
}

void updateTemp() {                       // อ่านผลรอบก่อน แล้วสั่งวัดรอบใหม่
  if (millis() - tTemp < 1000) return;
  float t = ds.getTempCByIndex(0);
  tempC = (t == DEVICE_DISCONNECTED_C) ? NAN : t;
  ds.requestTemperatures(); tTemp = millis();
  Serial.printf("temp %.2f C\n", tempC);
  portENTER_CRITICAL(&mux); sh.tempC = tempC; portEXIT_CRITICAL(&mux);
}

// fallback = true when the cloud did not answer in time / failed: reuse a result younger than RESULT_MAX_AGE_MS
Decision decide(uint32_t now, bool fallback) {
  portENTER_CRITICAL(&mux);
  Shared v = sh;
  portEXIT_CRITICAL(&mux);

  bool tdsFresh = v.tdsAt && (now - v.tdsAt < TDS_STALE_MS) && !isnan(v.tdsPpm);
  bool localOk  = tdsFresh && v.tdsPpm <= TDS_LIMIT;           // local rule = live guard

  bool useCloud = v.cloud != V_NONE &&
                  (fallback ? (now - v.cloudAt < RESULT_MAX_AGE_MS) : !v.lastCheckFailed);
  if (!useCloud) return { localOk, "AI OFF" };

  bool safe = (v.cloud != V_UNSAFE) && localOk;
  if (!safe) return { false, "UNSAFE" };
  if (!v.cloudAi) return { true, "AI OFF" };                     // server fell back to its rule
  return { true, v.cloud == V_WARN ? "WARN" : "SAFE" };
}

void startCheck() {
  CheckReq r = { ++reqId, "cup" };
  tCheck = millis(); hits = 0; hist = 0; st = CHECKING;
  if (xQueueSend(checkQueue, &r, 0) != pdTRUE) tCheck -= CHECK_WAIT_MS;   // queue full -> decide now
  Serial.printf("CHECKING (cup) req=%lu\n", (unsigned long)reqId);
}

// CHECKING: returns true when the state changed (answer arrived or waited too long)
bool checkFinished() {
  portENTER_CRITICAL(&mux);
  bool got = sh.doneId == reqId, ok = sh.doneOk;
  portEXIT_CRITICAL(&mux);
  bool timeout = millis() - tCheck >= CHECK_WAIT_MS;
  if (!got && !timeout) return false;

  bool fresh = got && ok;
  Decision d = decide(millis(), !fresh);
  waterSafe = d.safe; safeLabel = d.label;
  Serial.printf("CHECK %s -> %s (%s)\n", fresh ? "answer" : (got ? "failed" : "timeout"),
                d.safe ? "OPEN" : "NO WATER", d.label);
  if (d.safe) {
    s.write(OPEN_DEG); tMove = tOpen = millis(); hits = 0; hist = 0; st = OPEN;
    Serial.println("OPEN");
  } else {
    hits = 0; hist = 0; st = WAIT_REMOVE;                       // tap stays closed
  }
  return true;
}

void updateOled() {
  if (!oledOk || millis() - tOled < 250) return; tOled = millis();
  oled.clearDisplay();
  oled.setTextSize(1); oled.setCursor(0, 0);
  oled.print("GoGo Water  "); oled.println(safeLabel);
  oled.setTextSize(2); oled.setCursor(0, 14); oled.println(NAMES[st]);
  oled.setTextSize(1); oled.setCursor(0, 38);
  oled.printf("Temp: %.1f C\n", tempC);
  oled.printf("Cup : %.1f cm\n", lastCm);
  if (st == OPEN) oled.printf("Close in %lus", (TIMEOUT_MS - (millis() - tOpen)) / 1000 + 1);
  else if (st == CHECKING) oled.print("Checking...");
  else if (st == WAIT_CUP && !waterSafe) oled.print("No water: not safe");
  oled.display();
}

// Node1 over UART2: byte-by-byte state machine. Only reads what is already buffered -> never waits.
//   WAIT_AA -> WAIT_55 -> PAYLOAD (40 bytes) -> CHECKSUM -> back to WAIT_AA
void uartPoll() {
  enum { WAIT_AA, WAIT_55, PAYLOAD, CHECKSUM };
  static uint8_t state = WAIT_AA, buf[sizeof(NodeMsg)], x = 0;
  static size_t n = 0;
  static uint32_t tLast = 0;

  if (state != WAIT_AA && millis() - tLast > UART_GAP_MS) state = WAIT_AA;   // half a frame, then silence
  while (Serial2.available()) {
    uint8_t b = Serial2.read();
    tLast = millis();
    switch (state) {
      case WAIT_AA:
        if (b == 0xAA) state = WAIT_55;
        break;
      case WAIT_55:
        state = (b == 0x55) ? PAYLOAD : (b == 0xAA ? WAIT_55 : WAIT_AA);
        n = 0; x = 0;
        break;
      case PAYLOAD:
        buf[n++] = b; x ^= b;
        if (n == sizeof(NodeMsg)) state = CHECKSUM;
        break;
      case CHECKSUM: {
        state = WAIT_AA;
        if (b != x) { countUp(uartBad); break; }
        RxItem it = {};
        memcpy(&it.msg, buf, sizeof(NodeMsg));
        if (!msgValid(it.msg)) { countUp(rejected); break; }
        it.viaUart = true;
        if (xQueueSend(rxQueue, &it, 0) != pdTRUE) countUp(dropped);
        break;
      }
    }
  }
}

#if TEST_MODE
void handleCommand(char *cmd) {
  if (!strncmp(cmd, "tds ", 4)) {                 // fake Node1 reading (not uploaded)
    RxItem it = {};
    nodeMsgInit(&it.msg, 1, MSG_READING, 0, 0, millis());
    it.msg.tds_ppm = atof(cmd + 4);
    it.fake = true;
    xQueueSend(rxQueue, &it, 0);
    Serial.printf("[TEST] fake TDS %.1f ppm\n", it.msg.tds_ppm);
  } else if (!strcmp(cmd, "check")) {             // force a check now
    CheckReq r = { 0, "periodic" };
    xQueueSend(checkQueue, &r, 0);
    Serial.println("[TEST] check requested");
  } else if (!strcmp(cmd, "cup")) {               // pretend a cup is under the tap
    simCupUntil = millis() + SIM_CUP_MS;
    Serial.printf("[TEST] simulated cup for %d s\n", SIM_CUP_MS / 1000);
  } else {
    Serial.println("[TEST] commands: tds <ppm> | check | cup");
  }
}

void testCommands() {                             // non-blocking line reader
  static char buf[32]; static uint8_t n = 0;
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c != '\n') { if (n < sizeof(buf) - 1) buf[n++] = c; continue; }
    buf[n] = '\0'; n = 0;
    if (buf[0]) handleCommand(buf);
  }
}
#endif

// ======================================================================
//                            CLOUD (cloudTask, core 0)
// ======================================================================
WiFiClientSecure tls;                 // reused between POSTs -> TLS session reuse
String checkUrl;                      // API_URL with /api/ingest -> /api/check

// per-node stats, keyed by boot_id (node_id 1..8)
uint32_t bootOf[9] = {0}, lastSeq[9] = {0}, received[9] = {0}, lost[9] = {0};
uint32_t postOk = 0, postFail = 0, checkOk = 0, checkFail = 0;

float lastCheckedTds = NAN, lastCheckedTurb = NAN;   // values sent in the last successful check
uint32_t lastCheckAttempt = 0, lastDeltaCheck = 0, lastLidOpenS = 0;
bool bootChecked = false, haveLid = false;
uint32_t lastLidCheck = 0; bool lidChecked = false;  // cooldown for "lid_closed" (lidChecked: first one after boot always passes)
const char* pendingTrigger = nullptr;                // delta / lid_closed

// ESP-NOW receive callback — runs in the WiFi task. Validate, copy, enqueue. Never block.
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len != sizeof(NodeMsg)) { countUp(rejected); return; }
  RxItem it = {};
  memcpy(&it.msg, data, sizeof(NodeMsg));
  if (!msgValid(it.msg)) { countUp(rejected); return; }
  it.rssi = info->rx_ctrl ? info->rx_ctrl->rssi : 0;
  if (xQueueSend(rxQueue, &it, 0) != pdTRUE) countUp(dropped);
}

void printMac() {
  uint8_t mac[6];
  esp_wifi_get_mac(WIFI_IF_STA, mac);
  Serial.printf("Gateway MAC = %02X:%02X:%02X:%02X:%02X:%02X  (put this in GATEWAY_MAC of every node)\n",
                mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

void connectWiFi() {
  Serial.printf("Connecting to WiFi \"%s\"", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED) {
    vTaskDelay(pdMS_TO_TICKS(500));
    Serial.print(".");
    if (millis() - t0 > 20000) {                 // retry from scratch every 20 s
      Serial.println(" retry");
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
      t0 = millis();
    }
  }
  Serial.printf("\nWiFi connected  IP=%s  channel=%d  RSSI=%d dBm\n",
                WiFi.localIP().toString().c_str(), WiFi.channel(), WiFi.RSSI());
}

// "null" for NaN / out of range, otherwise the number
const char* num(char *out, size_t cap, float v, int dec, float lo, float hi) {
  if (isnan(v) || v < lo || v > hi) snprintf(out, cap, "null");
  else snprintf(out, cap, "%.*f", dec, v);
  return out;
}

// POST JSON. Returns HTTP status (<0 = connection/TLS error). Response body copied to *resp if given.
int httpPost(const char *url, const char *body, size_t len, String *resp) {
  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(tls, url)) return -100;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
  int code = http.POST((uint8_t *)body, len);
  if (code > 0) {
    String r = http.getString();
    if (code != 200) Serial.printf("[HTTP] %d response: %s\n", code, r.c_str());
    if (resp) *resp = r;
  }
  http.end();
  return code;
}

// value of "key":"..." in a flat JSON object (enough for our own API's response)
bool jsonStr(const String &s, const char *key, char *out, size_t cap) {
  String k = String("\"") + key + "\":\"";
  int i = s.indexOf(k);
  if (i < 0) return false;
  i += k.length();
  size_t n = 0;
  for (int j = i; j < (int)s.length() && s[j] != '"'; j++) {
    if (s[j] == '\\' && j + 1 < (int)s.length()) j++;
    if (n < cap - 1) out[n++] = s[j];
  }
  out[n] = '\0';
  return true;
}

// POST /api/check with the latest values. Updates sh on success. Returns true on a valid answer.
bool doCheck(const char *trigger) {
  uint32_t now = millis();
  lastCheckAttempt = now;
  portENTER_CRITICAL(&mux);
  float tds = (sh.tdsAt && now - sh.tdsAt < TDS_STALE_MS) ? sh.tdsPpm : NAN;
  float turb = (sh.tdsAt && now - sh.tdsAt < TDS_STALE_MS) ? sh.turbMv : NAN;
  float temp = sh.tempC;
  portEXIT_CRITICAL(&mux);

  char a[16], b[16], c[16], d[16], e[16], f[16];
  float dTds  = (!isnan(tds)  && !isnan(lastCheckedTds))  ? tds  - lastCheckedTds  : NAN;
  float dTurb = (!isnan(turb) && !isnan(lastCheckedTurb)) ? turb - lastCheckedTurb : NAN;
  float lidS  = (haveLid && !strcmp(trigger, "lid_closed")) ? (float)lastLidOpenS : NAN;
  char body[320];
  int len = snprintf(body, sizeof(body),
    "{\"node_id\":1,\"tds_ppm\":%s,\"turbidity\":%s,\"temp_c\":%s,\"d_tds\":%s,\"d_turb\":%s,"
    "\"water_age_h\":null,\"lid_open_s\":%s,\"light_lux_h\":null,\"trigger\":\"%s\"}",
    num(a, 16, tds, 1, 0, 5000), num(b, 16, turb, 0, 0, 5000), num(c, 16, temp, 2, -10, 100),
    num(d, 16, dTds, 1, -5000, 5000), num(e, 16, dTurb, 0, -5000, 5000),
    num(f, 16, lidS, 0, 0, 604800), trigger);

  bool ok = false;
  char status[12] = "", source[12] = "", reason[200] = "";
  int code = -1;
  if (checkUrl.length() && WiFi.status() == WL_CONNECTED) {
    String resp;
    code = httpPost(checkUrl.c_str(), body, len, &resp);
    if (code == 200 && jsonStr(resp, "status", status, sizeof(status)) && jsonStr(resp, "source", source, sizeof(source))) {
      jsonStr(resp, "reason", reason, sizeof(reason));
      int8_t v = !strcmp(status, "safe") ? V_SAFE : !strcmp(status, "warning") ? V_WARN
               : !strcmp(status, "unsafe") ? V_UNSAFE : V_NONE;
      if (v != V_NONE) {
        ok = true;
        portENTER_CRITICAL(&mux);
        sh.cloud = v; sh.cloudAi = !strcmp(source, "ai"); sh.cloudAt = millis(); sh.lastCheckFailed = false;
        portEXIT_CRITICAL(&mux);
        lastCheckedTds = tds; lastCheckedTurb = turb;
      }
    }
  }
  if (!ok) { portENTER_CRITICAL(&mux); sh.lastCheckFailed = true; portEXIT_CRITICAL(&mux); }
  ok ? checkOk++ : checkFail++;
  Serial.printf("[CHECK] trigger=%s tds=%s -> HTTP %d %s %s (%lu ms) %s\n", trigger, a, code,
                ok ? status : "FAILED", ok ? source : "", (unsigned long)(millis() - now), reason);
  return ok;
}

void publishDone(uint32_t id, bool ok) {
  if (!id) return;
  portENTER_CRITICAL(&mux); sh.doneId = id; sh.doneOk = ok; portEXIT_CRITICAL(&mux);
}

// one RxItem: stats, latest values, triggers; append to the ingest batch unless fake
void handleRx(const RxItem &it, char *body, size_t cap, size_t &len, int &nBatch) {
  const NodeMsg &m = it.msg;
  uint32_t now = millis();

  if (!it.fake && m.node_id <= 8) {               // packet delivery stats per (node, boot)
    uint8_t id = m.node_id;
    if (bootOf[id] != m.boot_id || received[id] == 0) { bootOf[id] = m.boot_id; received[id] = lost[id] = 0; }
    else if (m.seq > lastSeq[id] + 1) lost[id] += m.seq - lastSeq[id] - 1;
    lastSeq[id] = m.seq;
    received[id]++;
  }

  if (m.node_id == 1 && m.type == MSG_READING) {
    portENTER_CRITICAL(&mux);
    if (!isnan(m.tds_ppm)) { sh.tdsPpm = m.tds_ppm; sh.tdsAt = now; }
    if (m.turb_mv != NO_MV) sh.turbMv = m.turb_mv;
    portEXIT_CRITICAL(&mux);
    if (!isnan(m.tds_ppm) && !isnan(lastCheckedTds) && fabsf(m.tds_ppm - lastCheckedTds) > TDS_DELTA &&
        now - lastDeltaCheck > DELTA_MIN_GAP_MS) {
      pendingTrigger = "delta"; lastDeltaCheck = now;
    }
  }
  if (m.node_id == 2 && m.type == MSG_LID_EVENT && !(m.flags & FLAG_LID_OPEN)) {
    if (m.lid_open_s < LID_MIN_OPEN_S) {
      Serial.printf("[LID] skip lid_closed: open %lus < %lus\n",
                    (unsigned long)m.lid_open_s, (unsigned long)LID_MIN_OPEN_S);
    } else if (lidChecked && now - lastLidCheck < LID_CHECK_GAP_MS) {
      Serial.printf("[LID] skip lid_closed: cooldown, %lus left\n",
                    (unsigned long)((LID_CHECK_GAP_MS - (now - lastLidCheck)) / 1000));
    } else {
      haveLid = true; lastLidOpenS = m.lid_open_s;
      pendingTrigger = "lid_closed";              // TODO: self-test dispense when Node2 arrives
      lastLidCheck = now; lidChecked = true;
    }
  }

  char r[8];                                      // UART has no RSSI -> "-" in the log, null in JSON
  if (it.viaUart) snprintf(r, sizeof(r), "-"); else snprintf(r, sizeof(r), "%d", it.rssi);
  Serial.printf("[RX] node=%u type=%u boot=%08lX seq=%lu TDS=%.1f ppm turb=%u mV lux=%.1f lid=%u/%lus RSSI=%s via=%s%s\n",
                m.node_id, m.type, (unsigned long)m.boot_id, (unsigned long)m.seq, m.tds_ppm,
                m.turb_mv, m.lux, m.flags & FLAG_LID_OPEN, (unsigned long)m.lid_open_s, r,
                it.viaUart ? "uart" : "espnow", it.fake ? " (fake)" : "");
  if (it.fake) return;
  if (it.viaUart) snprintf(r, sizeof(r), "null");
  else snprintf(r, sizeof(r), "%d", constrain(it.rssi, -127, 0));

  portENTER_CRITICAL(&mux); float temp = sh.tempC; portEXIT_CRITICAL(&mux);
  char a[16], b[16], c[16], d[16], e[16], f[8], g[16];
  bool node2 = m.node_id == 2;
  snprintf(f, sizeof(f), "%s", node2 ? ((m.flags & FLAG_LID_OPEN) ? "true" : "false") : "null");
  len += snprintf(body + len, cap - len,
    "%s{\"node_id\":%u,\"type\":\"%s\",\"boot_id\":%lu,\"seq\":%lu,\"node_ts\":%lu,"
    "\"tds_mv\":%s,\"tds_ppm\":%s,\"turb_mv\":%s,\"lux\":%s,\"lid_open\":%s,\"lid_open_s\":%s,"
    "\"temp_c\":%s,\"rssi\":%s}",
    nBatch ? "," : "", m.node_id, m.type == MSG_LID_EVENT ? "lid_event" : "reading",
    (unsigned long)m.boot_id, (unsigned long)m.seq, (unsigned long)m.ts_ms,
    num(a, 16, m.tds_mv == NO_MV ? NAN : m.tds_mv, 0, 0, 3300),
    num(b, 16, m.tds_ppm, 2, 0, 5000),
    num(c, 16, m.turb_mv == NO_MV ? NAN : m.turb_mv, 0, 0, 5000),
    num(d, 16, m.lux, 1, 0, 200000),
    f,
    num(e, 16, (m.type == MSG_LID_EVENT && !(m.flags & FLAG_LID_OPEN)) ? (float)m.lid_open_s : NAN, 0, 0, 4e9),
    num(g, 16, temp, 2, -10, 100),
    r);
  nBatch++;
}

void cloudTask(void *) {
  connectWiFi();
  WiFi.setSleep(false);                           // modem sleep would make ESP-NOW miss packets
  tls.setCACert(ROOT_CA);                         // verify the server certificate (no setInsecure)
  tls.setHandshakeTimeout(15);
  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED — no node data; tap stays on the local rule (closed)");
  } else {
    esp_now_register_recv_cb(onRecv);
  }
  printMac();
  Serial.printf("Gateway ready — ESP-NOW on channel %d · ingest %s · check %s\n",
                WiFi.channel(), API_URL, checkUrl.length() ? checkUrl.c_str() : "(disabled)");

  static char body[BATCH_MAX * 330 + 8];
  uint32_t lastStats = 0;
  for (;;) {
    uint32_t now = millis();
    if (now - lastStats > STATS_EVERY_MS) {
      lastStats = now;
      Serial.printf("[STATS] node1 rx=%lu lost=%lu · node2 rx=%lu lost=%lu · dropped=%lu rejected=%lu uart_bad=%lu · "
                    "post ok=%lu fail=%lu · check ok=%lu fail=%lu · ch=%d heap=%lu\n",
                    (unsigned long)received[1], (unsigned long)lost[1], (unsigned long)received[2],
                    (unsigned long)lost[2], (unsigned long)dropped, (unsigned long)rejected, (unsigned long)uartBad,
                    (unsigned long)postOk, (unsigned long)postFail, (unsigned long)checkOk,
                    (unsigned long)checkFail, WiFi.channel(), (unsigned long)ESP.getFreeHeap());
    }

    CheckReq r;
    if (WiFi.status() != WL_CONNECTED) {          // keep node data queued; answer check requests at once
      while (xQueueReceive(checkQueue, &r, 0) == pdTRUE) publishDone(r.id, false);
      vTaskDelay(pdMS_TO_TICKS(200));
      continue;
    }

    // 1) the loop is waiting (cup) -> highest priority
    if (xQueueReceive(checkQueue, &r, 0) == pdTRUE) { publishDone(r.id, doCheck(r.trigger)); continue; }

    // 2) our own triggers: boot -> delta / lid_closed -> periodic (or retry after a failure)
    const char *trig = nullptr;
    portENTER_CRITICAL(&mux); bool haveTds = sh.tdsAt != 0, failed = sh.lastCheckFailed; portEXIT_CRITICAL(&mux);
    if (!bootChecked) {
      if (haveTds || now > BOOT_WAIT_TDS_MS) { trig = "boot"; bootChecked = true; }
    } else if (pendingTrigger) {
      trig = pendingTrigger; pendingTrigger = nullptr;
    } else if (now - lastCheckAttempt >= (failed ? CHECK_RETRY_MS : CHECK_INTERVAL_MS)) {
      trig = "periodic";
    }
    if (trig) { doCheck(trig); continue; }

    // 3) node data -> one batched POST /api/ingest
    RxItem it;
    if (xQueueReceive(rxQueue, &it, pdMS_TO_TICKS(50)) != pdTRUE) continue;
    size_t len = 0; int n = 0;
    body[len++] = '[';
    handleRx(it, body, sizeof(body) - 1, len, n);
    while (n < BATCH_MAX && xQueueReceive(rxQueue, &it, 0) == pdTRUE) handleRx(it, body, sizeof(body) - 1, len, n);
    if (n == 0) continue;                         // only fake (TEST_MODE) items
    body[len++] = ']';
    body[len] = '\0';
    uint32_t t0 = millis();
    int code = httpPost(API_URL, body, len, nullptr);
    if (code == 200) postOk += n; else postFail += n;
    Serial.printf("[POST] %d message(s) -> HTTP %d (%lu ms)%s\n", n, code,
                  (unsigned long)(millis() - t0), code < 0 ? "  (connection/TLS error)" : "");
  }
}

// ======================================================================
void setup() {
  Serial.begin(115200);
  pinMode(TRIG, OUTPUT); pinMode(ECHO, INPUT); pinMode(LED, OUTPUT);
  s.attach(SERVO_PIN, 500, 2400); s.write(CLOSE_DEG);

  ds.begin(); ds.setWaitForConversion(false);
  ds.requestTemperatures(); tTemp = millis();

  Wire.begin(21, 22); Wire.setClock(400000);
  oledOk = oled.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  Serial.println(oledOk ? "OLED OK" : "OLED not found (skip)");
  if (oledOk) oled.setTextColor(SSD1306_WHITE);

  checkUrl = API_URL;
  if (checkUrl.endsWith("/api/ingest")) checkUrl.replace("/api/ingest", "/api/check");
  else { Serial.println("API_URL does not end with /api/ingest — /api/check disabled (local rule only)"); checkUrl = ""; }

  rxQueue = xQueueCreate(RX_QUEUE_LEN, sizeof(RxItem));
  checkQueue = xQueueCreate(2, sizeof(CheckReq));
  Serial2.begin(UART_BAUD, SERIAL_8N1, UART_RX_PIN, UART_TX_PIN);   // after rxQueue exists (uartPoll uses it)
  Serial.printf("UART2 from Node1: RX GPIO%d @ %lu baud\n", UART_RX_PIN, (unsigned long)UART_BAUD);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  printMac();                                     // also printed again with the channel once WiFi is up
  Serial.printf("DEMO_MODE=%d (check every %lu s) TEST_MODE=%d · NodeMsg v%d (%u bytes)\n",
                DEMO_MODE, (unsigned long)(CHECK_INTERVAL_MS / 1000), TEST_MODE, NODE_MSG_VERSION,
                (unsigned)sizeof(NodeMsg));
  xTaskCreatePinnedToCore(cloudTask, "cloud", 12288, nullptr, 1, nullptr, 0);   // network on core 0
}

void loop() {
  uartPoll();                                     // Node1 frames -> rxQueue (non-blocking)
  updateTemp();
#if TEST_MODE
  testCommands();
#endif
  updateOled();

  if (millis() - tRead < 60) return; tRead = millis();
  if (st != CHECKING) { Decision d = decide(tRead, false); waterSafe = d.safe; safeLabel = d.label; }
  if (st == OPEN && millis() - tOpen >= TIMEOUT_MS) { closeTap(WAIT_REMOVE, "timeout 8s"); return; }
  if (st == CHECKING && checkFinished()) return;

  float d = readDist(); if (d < 0) return;
  lastCm = d;
  digitalWrite(LED, d < CLOSE_CM);
  if (millis() - tMove < 500) return;

  bool far = d > CLOSE_CM;
  switch (st) {
    case WAIT_CUP:
      hits = (d < OPEN_CM) ? hits + 1 : 0;
      if (hits >= NEED_OPEN) startCheck();          // was: open right away if waterSafe
      break;
    case CHECKING:                                  // cup removed while waiting -> cancel
      hist = ((hist << 1) | far) & 0x3FF;
      if (__builtin_popcount(hist) >= 7) { hits = 0; hist = 0; st = WAIT_CUP; Serial.println("CHECK cancelled (cup removed)"); }
      break;
    case OPEN:
      hist = ((hist << 1) | far) & 0x3FF;
      if (__builtin_popcount(hist) >= 7) closeTap(WAIT_CUP, "cup removed");
      break;
    case WAIT_REMOVE:
      hist = ((hist << 1) | far) & 0x3FF;
      if (__builtin_popcount(hist) >= 7) { hist = 0; st = WAIT_CUP; Serial.println("READY"); }
      break;
  }
}
