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
//   core 1  loop()     : ultrasonic -> state machine -> servo · DS18B20 · OLED · uartPoll (Node1)
//   core 0  cloudTask  : WiFi + ESP-NOW · rx queue -> POST /api/ingest · POST /api/check · decides WHEN to sample
//   ESP-NOW callback --rxQueue--> cloudTask        loop uartPoll() --rxQueue--> cloudTask
//   cloudTask --sh.sampleReqId--> loop (please take a sample)   loop --checkQueue--> cloudTask (here is the sample)
//   Only loop moves the servo. Only cloudTask does HTTPS. Shared data in `sh`, guarded by a spinlock.
//
// Wired link (Node1 browns out when its Wi-Fi radio starts):
//   Node1 GPIO17 (TX) -> Gateway GPIO16 (RX2) · GND -> GND (must be shared) · 115200 8N1
//   frame: 0xAA 0x55 | NodeMsg (40 bytes) | XOR of the 40 NodeMsg bytes
//   bad XOR -> uart_bad++ · bad version/type/node_id -> rejected++ (same check as ESP-NOW)
//
// Why "sampling": the TDS/turbidity probes sit in a measuring chamber under the cup grid. The chamber has
// a drain hole, so it is dry most of the time -> Node1 values mean something ONLY right after we let some
// water run into it. Every check therefore starts with a sample:
//   SAMPLING : no cup -> servo open SAMPLE_OPEN_MS -> close -> wait SAMPLE_SETTLE_MS
//              -> sample = HIGHEST Node1 value from tap open to the end of the settle time: the chamber drains,
//                 so later values are read with the probe half dry and come out low
//                 (no Node1 value AFTER the servo closed -> sample failed)
//              ultrasonic ignored while sampling: the sample stream is in its view (a cup gets <= 2 s of sample water)
//              lid opens while the tap is open -> tap closes, sample cancelled, restarts after the lid closes
//   CHECKING : cloudTask POSTs /api/check with the sample -> result stored in sh
//   Triggers that sample: boot (5 s after boot, Wi-Fi up, lid state known: Node2 seen, or 15 s more without Node2)
//                         · periodic (DEMO 2 min / real 6 h) · lid_closed
//   Trigger without a sample: lid_open (lid open >= 60 s, uses the last sample's values, log/alert only)
//
// Water decision (decide(), when a cup is placed — no network call):
//   lid open >= LID_MIN_OPEN_S          -> no water ("lid open") until closed AND a new sample is checked
//   no result / older than RESULT_MAX_AGE_MS -> no water ("checking")
//   sampleTds > TDS_LIMIT or cloud unsafe    -> no water ("not safe")
//   cloud safe / warning                    -> water (warning shows "WARN")
//   cloud failed for that sample            -> local rule only: sampleTds <= TDS_LIMIT -> water ("AI OFF")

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
#define DEMO_MODE  1     // 1 = periodic sample+check every 2 min (demo) · 0 = every 6 h (real use)
#define TEST_MODE  1     // 1 = Serial commands: "tds <ppm>", "check", "cup", "help"

// ================= Sample / check settings =================
const uint32_t CHECK_INTERVAL_MS = DEMO_MODE ? 2UL * 60 * 1000 : 6UL * 60 * 60 * 1000;
// a result older than this -> no water. Real mode: must outlive the 6 h interval, or the tap would stay shut.
const uint32_t RESULT_MAX_AGE_MS = DEMO_MODE ? 5UL * 60 * 1000 : CHECK_INTERVAL_MS + 15UL * 60 * 1000;
const uint32_t SAMPLE_OPEN_MS    = 2000;               // servo open: water runs into the measuring chamber
const uint32_t SAMPLE_SETTLE_MS  = 6000;               // after closing: wait for a Node1 reading of the sample
const uint32_t BOOT_DELAY_MS     = 5000;               // first (boot) sample no earlier than this after boot
const uint32_t LID_WAIT_MS       = 15000;              // boot sample waits this much longer for Node2 (lid state)
const float    TDS_LIMIT         = 300.0;              // local rule (ppm) — keep equal to TDS_LIMIT_PPM in web/lib/checkValidate.ts
                                                       // stricter than ประกาศ สธ. ฉบับที่ 61 (≤ 500 มก./ล.): our probe reads low
const uint32_t CHECK_WAIT_MS     = 30000;              // CHECKING: loop shows CHECKING at most this long
const uint32_t CHECK_RETRY_MS    = 60000;              // after a failed sample/check, retry sooner than the interval
const uint32_t LID_MIN_OPEN_S    = 2;                  // shorter = lid bounce -> ignored completely
const uint32_t LID_LONG_OPEN_S   = 60;                 // open this long -> check with trigger "lid_open"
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

enum State { WAIT_CUP, SAMPLING, CHECKING, OPEN, WAIT_REMOVE };
const char* NAMES[] = { "WAIT CUP", "SAMPLING", "CHECKING", "OPEN", "REMOVE CUP" };
State st = WAIT_CUP;

Servo s;
OneWire ow(DS_PIN);
DallasTemperature ds(&ow);
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
bool oledOk = false;

bool waterSafe = false;                 // decided every tick by decide()
const char* safeLabel = "NO DATA";      // OLED top line: SAFE / WARN / UNSAFE / AI OFF / LID / NO DATA
const char* noWhy = "checking";         // why there is no water: "not safe" / "checking" / "lid open"
const char* removeNote = "";            // OLED line in WAIT_REMOVE
float tempC = NAN, lastCm = -1;
unsigned long tRead = 0, tMove = 0, tOpen = 0, tTemp = 0, tOled = 0, tCheck = 0, tPhase = 0;
int hits = 0; uint16_t hist = 0;
uint32_t simCupUntil = 0;

// sampling round as seen by the loop
uint8_t  samplePhase = 0;               // 0 = servo open · 1 = settle
uint32_t curReqId = 0, sentReqId = 0, curEpoch = 0, servoClosedAt = 0;
const char* curTrig = "";
float fakeTds = NAN;                    // TEST_MODE "tds <ppm>": replaces the next sample's TDS (one shot)

// ================= Shared between loop (core 1) and cloudTask (core 0) =================
enum Verdict : int8_t { V_NONE = -1, V_SAFE = 0, V_WARN = 1, V_UNSAFE = 2 };
struct Decision { bool safe; const char* label; const char* why; };   // result of decide()

struct Shared {
  // latest Node1 values + millis() when received (UART: uartPoll on core 1 · ESP-NOW: handleRx)
  float    tdsPpm  = NAN;
  float    turbMv  = NAN;
  uint32_t tdsAt   = 0;        // 0 = never
  // highest Node1 TDS since the current sample's tap opened (+ turbidity of that reading).
  // The chamber drains through its hole, so the LAST reading is taken with the probe half dry and reads low.
  bool     peakOn   = false;
  float    peakTds  = NAN;
  float    peakTurb = NAN;
  // gateway water temperature (written by loop)
  float    tempC   = NAN;
  // last sample result (written by cloudTask when a round finishes; cleared when the lid opens >= 2 s)
  bool     resultValid = false;
  float    sampleTds   = NAN;
  float    sampleTurb  = NAN;
  uint32_t sampleAt    = 0;
  int8_t   cloud   = V_NONE;   // V_NONE = /api/check failed for this sample -> local rule only
  bool     cloudAi = false;    // false = server answered with source "rule_only"
  // lid (written by cloudTask)
  bool     lidOpen    = false; // open right now (any time)
  bool     lidBlocked = false; // open >= LID_MIN_OPEN_S and still open
  uint32_t lidEpoch   = 0;     // +1 every time the lid has been open >= LID_MIN_OPEN_S
  // cloudTask -> loop: please take a sample
  uint32_t    sampleReqId = 0;
  const char* sampleTrig  = "";
  // cloudTask -> loop: round finished
  uint32_t doneId = 0;
  // loop -> cloudTask: TEST_MODE asks for a sample+check
  bool     testReq = false;
};
Shared sh;
portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;

// viaUart = came over the wire (no RSSI -> "rssi":null)
struct RxItem { NodeMsg msg; int8_t rssi; bool viaUart; };
// loop -> cloudTask: the sample of round `id` (sampleOk false = no Node1 value after closing the tap)
struct CheckReq { uint32_t id; const char* trigger; float tds; float turb; uint32_t epoch; bool sampleOk; };

// One Node1 reading (call inside portENTER_CRITICAL): latest value, and the sample's peak while sampling.
// Below the structs on purpose: Arduino puts its auto-prototypes before the first function.
void noteNode1(float tds, float turb, uint32_t now) {
  if (!isnan(tds)) {
    sh.tdsPpm = tds; sh.tdsAt = now;
    if (sh.peakOn && (isnan(sh.peakTds) || tds > sh.peakTds)) { sh.peakTds = tds; sh.peakTurb = turb; }
  }
  if (!isnan(turb)) sh.turbMv = turb;
}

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

// ======================================================================
//                              TAP (loop, core 1)
// ======================================================================
float readCM() {
  digitalWrite(TRIG, LOW); delayMicroseconds(2);
  digitalWrite(TRIG, HIGH); delayMicroseconds(10); digitalWrite(TRIG, LOW);
  unsigned long us = pulseIn(ECHO, HIGH, 25000);
  float cm = us / 58.0;
  return (us && cm >= 2.0) ? cm : -1;   // < 2 cm = noise (HC-SR04 min range ~2 cm)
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

// May a cup get water right now? Uses ONLY the last sample result — never the live (dry-chamber) Node1 value.
Decision decide(uint32_t now) {
  portENTER_CRITICAL(&mux);
  bool blocked = sh.lidBlocked, valid = sh.resultValid, ai = sh.cloudAi;
  float tds = sh.sampleTds; uint32_t at = sh.sampleAt; int8_t cloud = sh.cloud;
  portEXIT_CRITICAL(&mux);

  if (blocked) return { false, "LID", "lid open" };
  if (!valid || now - at >= RESULT_MAX_AGE_MS) return { false, "NO DATA", "checking" };
  if (isnan(tds) || tds > TDS_LIMIT) return { false, "UNSAFE", "not safe" };   // local rule
  if (cloud == V_NONE) return { true, "AI OFF", "" };                          // cloud failed -> local rule only
  if (cloud == V_UNSAFE) return { false, "UNSAFE", "not safe" };
  if (!ai) return { true, "AI OFF", "" };                                      // server fell back to its rule
  return { true, cloud == V_WARN ? "WARN" : "SAFE", "" };
}

// cup placed in WAIT_CUP: open if the last sample says so, otherwise show why and wait for the cup to go
void cupPlaced() {
  Decision d = decide(millis());
  waterSafe = d.safe; safeLabel = d.label; noWhy = d.why;
  if (d.safe) {
    s.write(OPEN_DEG); tMove = tOpen = millis(); hits = 0; hist = 0; st = OPEN;
    Serial.printf("CUP -> OPEN (%s)\n", d.label);
  } else {
    hits = 0; hist = 0; st = WAIT_REMOVE; removeNote = d.why;
    Serial.printf("CUP -> NO WATER: %s\n", d.why);
  }
}

// WAIT_CUP, no cup: start the requested sample unless the lid is open (it would spoil the sample)
void maybeStartSampling() {
  portENTER_CRITICAL(&mux);
  uint32_t id = sh.sampleReqId, epoch = sh.lidEpoch; const char* trig = sh.sampleTrig; bool lid = sh.lidOpen;
  portEXIT_CRITICAL(&mux);
  if (id == sentReqId || lid) return;
  curReqId = id; curTrig = trig; curEpoch = epoch;
  portENTER_CRITICAL(&mux); sh.peakOn = true; sh.peakTds = NAN; sh.peakTurb = NAN; portEXIT_CRITICAL(&mux);
  s.write(OPEN_DEG); tMove = tPhase = millis(); samplePhase = 0; hits = 0; hist = 0; st = SAMPLING;
  Serial.printf("SAMPLING (%s) req=%lu: tap open %lu ms\n", trig, (unsigned long)id, (unsigned long)SAMPLE_OPEN_MS);
}

// settle time is over: pick the sample and hand it to cloudTask
void finishSample() {
  portENTER_CRITICAL(&mux);
  float tds = sh.peakTds, turb = sh.peakTurb; uint32_t at = sh.tdsAt;   // peak, not the last (half-drained) value
  sh.peakOn = false;
  portEXIT_CRITICAL(&mux);
  bool ok = at && (int32_t)(at - servoClosedAt) >= 0 && !isnan(tds);   // Node1 still sending AFTER the tap closed
  if (!ok) { tds = NAN; turb = NAN; }
  bool fake = !isnan(fakeTds);
  if (fake) { tds = fakeTds; ok = true; fakeTds = NAN; }

  CheckReq r = { curReqId, curTrig, tds, turb, curEpoch, ok };
  hits = 0; hist = 0;
  if (xQueueSend(checkQueue, &r, 0) != pdTRUE) {          // should not happen; request stays -> sample again
    st = WAIT_CUP;
    Serial.println("SAMPLE lost (check queue full) -> will sample again");
    return;
  }
  sentReqId = curReqId; tCheck = millis(); st = CHECKING;
  if (ok) Serial.printf("SAMPLE tds=%.1f ppm turb=%.0f mV%s -> CHECKING\n", tds, turb, fake ? " (fake)" : "");
  else    Serial.println("SAMPLE FAILED: no Node1 value after the tap closed");
}

// SAMPLING timers. Returns true when the state changed to CHECKING.
bool samplingTick() {
  uint32_t now = millis();
  if (samplePhase == 0 && now - tPhase >= SAMPLE_OPEN_MS) {
    s.write(CLOSE_DEG); tMove = tPhase = servoClosedAt = now; samplePhase = 1;
    Serial.printf("SAMPLING: tap closed, settle %lu ms\n", (unsigned long)SAMPLE_SETTLE_MS);
  } else if (samplePhase == 1 && now - tPhase >= SAMPLE_SETTLE_MS) {
    finishSample();
    return true;
  }
  return false;
}

// CHECKING: back to WAIT_CUP when cloudTask has stored the result (or after CHECK_WAIT_MS — it may still arrive)
bool checkingTick() {
  portENTER_CRITICAL(&mux); bool got = sh.doneId == curReqId; portEXIT_CRITICAL(&mux);
  bool timeout = millis() - tCheck >= CHECK_WAIT_MS;
  if (!got && !timeout) return false;
  hits = 0; hist = 0; st = WAIT_CUP;
  Decision d = decide(millis());
  waterSafe = d.safe; safeLabel = d.label; noWhy = d.why;
  Serial.printf("CHECK %s -> %s (%s)\n", got ? "done" : "still waiting (timeout)", d.safe ? "water OK" : d.why, d.label);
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
  else if (st == SAMPLING) oled.print(samplePhase == 0 ? "Taking sample..." : "Measuring...");
  else if (st == CHECKING) oled.print("Checking...");
  else if (st == WAIT_REMOVE && removeNote[0]) oled.printf("No water: %s", removeNote);
  else if (st == WAIT_CUP && !waterSafe) oled.printf("No water: %s", noWhy);
  oled.display();
}

// Node1 over UART2: byte-by-byte state machine. Only reads what is already buffered -> never waits.
//   WAIT_AA -> WAIT_55 -> PAYLOAD (40 bytes) -> CHECKSUM -> back to WAIT_AA
// A Node1 reading also updates sh right here with the ARRIVAL time: SAMPLING must know whether the value
// came after the tap closed, and this keeps working when Wi-Fi is down (cloudTask then holds the queue).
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
        if (it.msg.node_id == 1 && it.msg.type == MSG_READING) {
          portENTER_CRITICAL(&mux);
          noteNode1(it.msg.tds_ppm, it.msg.turb_mv != NO_MV ? (float)it.msg.turb_mv : NAN, millis());
          portEXIT_CRITICAL(&mux);
        }
        it.viaUart = true;
        if (xQueueSend(rxQueue, &it, 0) != pdTRUE) countUp(dropped);
        break;
      }
    }
  }
}

#if TEST_MODE
void testRequest() { portENTER_CRITICAL(&mux); sh.testReq = true; portEXIT_CRITICAL(&mux); }

void handleCommand(char *cmd) {
  if (!strncmp(cmd, "tds ", 4)) {                 // fake TDS for the next sample (one shot) + sample now
    fakeTds = atof(cmd + 4);
    testRequest();
    Serial.printf("[TEST] next sample uses fake TDS %.1f ppm -> sample+check requested\n", fakeTds);
  } else if (!strcmp(cmd, "check")) {             // force a sample + check now
    testRequest();
    Serial.println("[TEST] sample+check requested");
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

float lastCheckedTds = NAN, lastCheckedTurb = NAN;   // sample sent in the last successful check (-> d_tds, d_turb)
float lastSampleTds = NAN, lastSampleTurb = NAN;     // last good sample (lid_open check re-sends it)

// sampling rounds (one at a time): request -> loop samples -> CheckReq -> finishRound
uint32_t nextReqId = 0;
bool roundBusy = false, bootRequested = false;
const char* roundTrig = ""; float roundLidS = NAN;
uint32_t lastRoundEnd = 0; bool lastRoundFailed = false;
const char* retryTrig = "periodic"; float retryLidS = NAN;

// lid (Node2)
uint32_t lidOpenAt = 0;               // millis() when the lid opened, 0 = closed
bool lidKnown = false;                // any message from Node2 since boot -> lid state is known
bool lidCleared = false;              // open >= LID_MIN_OPEN_S -> result cleared
bool lidLongFired = false;            // "lid_open" check already sent for this opening
bool lidDirty = false;                // lid closed (or spoiled a sample) while a round was busy -> one more round
uint32_t lidLongS = 0;                // > 0 = "lid_open" check pending with this many seconds
float lastLidOpenS = NAN;

#if 0
// Trigger "delta" (|ΔTDS| > 50 ppm since the last check) is OFF: the measuring chamber drains dry between
// samples, so live Node1 TDS outside a sample is air / leftover drops and a jump means nothing.
// d_tds / d_turb are still sent: they compare this sample with the previous sample.
const float    TDS_DELTA        = 50.0;
const uint32_t DELTA_MIN_GAP_MS = 20000;
#endif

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

// POST /api/check with the given sample. Returns true on a valid answer (*verdict, *ai filled in).
// Does NOT touch sh — the caller decides whether the answer may be used to dispense.
bool doCheck(const char *trigger, float tds, float turb, float lidS, int8_t *verdict, bool *ai) {
  uint32_t now = millis();
  portENTER_CRITICAL(&mux); float temp = sh.tempC; portEXIT_CRITICAL(&mux);

  char a[16], b[16], c[16], d[16], e[16], f[16];
  float dTds  = (!isnan(tds)  && !isnan(lastCheckedTds))  ? tds  - lastCheckedTds  : NAN;
  float dTurb = (!isnan(turb) && !isnan(lastCheckedTurb)) ? turb - lastCheckedTurb : NAN;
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
      if (v != V_NONE) { ok = true; *verdict = v; *ai = !strcmp(source, "ai"); }
    }
  }
  ok ? checkOk++ : checkFail++;
  Serial.printf("[CHECK] trigger=%s tds=%s lid_open_s=%s -> HTTP %d %s %s (%lu ms) %s\n", trigger, a, f, code,
                ok ? status : "FAILED", ok ? source : "", (unsigned long)(millis() - now), reason);
  return ok;
}

void publishDone(uint32_t id) {
  portENTER_CRITICAL(&mux); sh.doneId = id; portEXIT_CRITICAL(&mux);
}

// ask the loop for a sample (one round at a time; the caller checks roundBusy)
void requestSample(const char *trig, float lidS) {
  roundBusy = true; roundTrig = trig; roundLidS = lidS;
  portENTER_CRITICAL(&mux); sh.sampleTrig = trig; sh.sampleReqId = ++nextReqId; portEXIT_CRITICAL(&mux);
  Serial.printf("[SAMPLE] requested trigger=%s req=%lu\n", trig, (unsigned long)nextReqId);
}

// the loop sent the sample of the current round -> /api/check -> store the result (unless the lid spoiled it)
void finishRound(const CheckReq &r) {
  portENTER_CRITICAL(&mux); bool spoiled = sh.lidEpoch != r.epoch; portEXIT_CRITICAL(&mux);
  bool failed = !r.sampleOk;

  if (!r.sampleOk) {
    Serial.printf("[SAMPLE] failed (no Node1 value after the tap closed) -> retry in %lu s\n",
                  (unsigned long)(CHECK_RETRY_MS / 1000));
  } else if (!spoiled) {
    lastSampleTds = r.tds; lastSampleTurb = r.turb;
    int8_t v = V_NONE; bool ai = false;
    bool ok = doCheck(r.trigger, r.tds, r.turb, roundLidS, &v, &ai);   // Wi-Fi down -> fails at once
    if (ok) { lastCheckedTds = r.tds; lastCheckedTurb = r.turb; }
    portENTER_CRITICAL(&mux);
    spoiled = sh.lidEpoch != r.epoch;                                  // lid may have opened during the POST
    if (!spoiled) {
      sh.resultValid = true; sh.sampleTds = r.tds; sh.sampleTurb = r.turb; sh.sampleAt = millis();
      sh.cloud = ok ? v : V_NONE; sh.cloudAi = ok && ai;
    }
    portEXIT_CRITICAL(&mux);
    failed = !ok;                                                      // cloud failed -> local rule, retry sooner
  }

  if (spoiled) {
    Serial.println("[SAMPLE] discarded: lid was open >= 2 s during this round -> new sample once the lid is closed");
    lidDirty = true;
  } else if (r.sampleOk) {
    lidDirty = false;               // this sample was taken with the lid closed -> it already covers the lid close
  }
  lastRoundFailed = failed;
  if (failed) { retryTrig = r.trigger; retryLidS = roundLidS; }
  roundBusy = false; lastRoundEnd = millis();
  publishDone(r.id);
}

// lid closed (event, or a reading when the close event was lost)
void lidClosed(uint32_t openS) {
  bool wasCleared = lidCleared;
  lidOpenAt = 0; lidCleared = false; lidLongFired = false; lidLongS = 0;
  portENTER_CRITICAL(&mux); sh.lidOpen = false; sh.lidBlocked = false; portEXIT_CRITICAL(&mux);
  if (openS < LID_MIN_OPEN_S && !wasCleared) {
    Serial.printf("[LID] closed after %lus < %lus (bounce) -> ignored\n", (unsigned long)openS, (unsigned long)LID_MIN_OPEN_S);
    return;
  }
  lastLidOpenS = openS;
  if (roundBusy) {
    lidDirty = true;
    Serial.printf("[LID] closed after %lus, round busy -> one more sample after it\n", (unsigned long)openS);
  } else {
    lidDirty = false;
    Serial.printf("[LID] closed after %lus -> sample + check\n", (unsigned long)openS);
    requestSample("lid_closed", openS);
  }
}

void lidOpened(uint32_t now) {
  lidOpenAt = now ? now : 1; lidCleared = false; lidLongFired = false; lidLongS = 0;
  portENTER_CRITICAL(&mux); sh.lidOpen = true; portEXIT_CRITICAL(&mux);
  Serial.println("[LID] open");
}

// lid timers, every cloudTask pass: open >= 2 s -> clear the result · open >= 60 s -> "lid_open" check
void lidTick(uint32_t now) {
  if (!lidOpenAt) return;
  uint32_t openMs = now - lidOpenAt;
  if (!lidCleared && openMs >= LID_MIN_OPEN_S * 1000) {
    lidCleared = true;
    portENTER_CRITICAL(&mux); sh.resultValid = false; sh.lidBlocked = true; sh.lidEpoch++; portEXIT_CRITICAL(&mux);
    Serial.println("[LID] open >= 2 s -> last result cleared (no water until closed + new sample)");
  }
  if (!lidLongFired && openMs >= LID_LONG_OPEN_S * 1000) {
    lidLongFired = true; lidLongS = openMs / 1000;
    Serial.printf("[LID] open too long: %lus\n", (unsigned long)lidLongS);
  }
}

// one RxItem: stats, lid tracking; append to the ingest batch
void handleRx(const RxItem &it, char *body, size_t cap, size_t &len, int &nBatch) {
  const NodeMsg &m = it.msg;
  uint32_t now = millis();

  if (m.node_id <= 8) {                           // packet delivery stats per (node, boot)
    uint8_t id = m.node_id;
    if (bootOf[id] != m.boot_id || received[id] == 0) { bootOf[id] = m.boot_id; received[id] = lost[id] = 0; }
    else if (m.seq > lastSeq[id] + 1) lost[id] += m.seq - lastSeq[id] - 1;
    lastSeq[id] = m.seq;
    received[id]++;
  }

  if (m.node_id == 1 && m.type == MSG_READING && !it.viaUart) {   // Node1 over ESP-NOW (UART: done in uartPoll)
    portENTER_CRITICAL(&mux);
    noteNode1(m.tds_ppm, m.turb_mv != NO_MV ? (float)m.turb_mv : NAN, now);
    portEXIT_CRITICAL(&mux);
  }
  if (m.node_id == 2) {
    lidKnown = true;
    bool open = m.flags & FLAG_LID_OPEN;
    if (m.type == MSG_LID_EVENT) {
      if (open) lidOpened(now);
      else lidClosed(m.lid_open_s);
    } else if (open && !lidOpenAt) {              // missed the open event
      lidOpened(now);
    } else if (!open && lidOpenAt) {              // missed the close event
      lidClosed((now - lidOpenAt) / 1000);
    }
  }

  char r[8];                                      // UART has no RSSI -> "-" in the log, null in JSON
  if (it.viaUart) snprintf(r, sizeof(r), "-"); else snprintf(r, sizeof(r), "%d", it.rssi);
  Serial.printf("[RX] node=%u type=%u boot=%08lX seq=%lu TDS=%.1f ppm turb=%u mV lux=%.1f lid=%u/%lus RSSI=%s via=%s\n",
                m.node_id, m.type, (unsigned long)m.boot_id, (unsigned long)m.seq, m.tds_ppm,
                m.turb_mv, m.lux, m.flags & FLAG_LID_OPEN, (unsigned long)m.lid_open_s, r,
                it.viaUart ? "uart" : "espnow");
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

// what should be sampled next? (only when no round is busy)
void scheduleRound(uint32_t now, bool wifi) {
  if (roundBusy) return;
  portENTER_CRITICAL(&mux); bool test = sh.testReq; sh.testReq = false; portEXIT_CRITICAL(&mux);
  if (test) { requestSample("periodic", NAN); return; }              // TEST_MODE "check" / "tds"
  if (!bootRequested) {
    if (wifi && now >= BOOT_DELAY_MS && (lidKnown || now >= BOOT_DELAY_MS + LID_WAIT_MS)) {
      if (!lidKnown) Serial.println("[LID] unknown (no Node2) -> sampling anyway");
      bootRequested = true; requestSample("boot", NAN);   // lid open -> maybeStartSampling() waits
    }
    return;
  }
  if (lidDirty && !lidOpenAt) { lidDirty = false; requestSample("lid_closed", lastLidOpenS); return; }
  if (now - lastRoundEnd >= (lastRoundFailed ? CHECK_RETRY_MS : CHECK_INTERVAL_MS)) {
    if (lastRoundFailed) requestSample(retryTrig, retryLidS);
    else requestSample("periodic", NAN);
  }
}

void cloudTask(void *) {
  connectWiFi();
  WiFi.setSleep(false);                           // modem sleep would make ESP-NOW miss packets
  tls.setCACert(ROOT_CA);                         // verify the server certificate (no setInsecure)
  tls.setHandshakeTimeout(15);
  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED — no Node2 data (Node1 over UART still works)");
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
    bool wifi = WiFi.status() == WL_CONNECTED;
    if (now - lastStats > STATS_EVERY_MS) {
      lastStats = now;
      Serial.printf("[STATS] node1 rx=%lu lost=%lu · node2 rx=%lu lost=%lu · dropped=%lu rejected=%lu uart_bad=%lu · "
                    "post ok=%lu fail=%lu · check ok=%lu fail=%lu · ch=%d heap=%lu\n",
                    (unsigned long)received[1], (unsigned long)lost[1], (unsigned long)received[2],
                    (unsigned long)lost[2], (unsigned long)dropped, (unsigned long)rejected, (unsigned long)uartBad,
                    (unsigned long)postOk, (unsigned long)postFail, (unsigned long)checkOk,
                    (unsigned long)checkFail, WiFi.channel(), (unsigned long)ESP.getFreeHeap());
    }

    // 1) the loop finished a sample -> check it (works offline too: result = local rule)
    CheckReq r;
    if (xQueueReceive(checkQueue, &r, 0) == pdTRUE) { finishRound(r); continue; }

    // 2) lid timers, then maybe start the next round
    lidTick(now);
    scheduleRound(now, wifi);

    // 3) lid open too long -> "lid_open" check with the last sample (log/alert only, never re-enables water)
    if (lidLongS && wifi) {
      int8_t v; bool ai;
      doCheck("lid_open", lastSampleTds, lastSampleTurb, (float)lidLongS, &v, &ai);
      lidLongS = 0;
      continue;
    }

    if (!wifi) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }   // keep node data queued

    // 4) node data -> one batched POST /api/ingest
    RxItem it;
    if (xQueueReceive(rxQueue, &it, pdMS_TO_TICKS(50)) != pdTRUE) continue;
    size_t len = 0; int n = 0;
    body[len++] = '[';
    handleRx(it, body, sizeof(body) - 1, len, n);
    while (n < BATCH_MAX && xQueueReceive(rxQueue, &it, 0) == pdTRUE) handleRx(it, body, sizeof(body) - 1, len, n);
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

  Wire.begin(21, 22); Wire.setClock(400000);
  delay(200);   // let the OLED power up (wall charger rises slowly)
  for (int i = 0; i < 5 && !(oledOk = oled.begin(SSD1306_SWITCHCAPVCC, 0x3C)); i++) delay(200);
  Serial.println(oledOk ? "OLED OK" : "OLED not found (skip)");
  if (oledOk) oled.setTextColor(SSD1306_WHITE);

  s.attach(SERVO_PIN, 500, 2400); s.write(CLOSE_DEG);

  ds.begin(); ds.setWaitForConversion(false);
  ds.requestTemperatures(); tTemp = millis();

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
  Serial.printf("DEMO_MODE=%d (sample+check every %lu s, result valid %lu s) TEST_MODE=%d · NodeMsg v%d (%u bytes)\n",
                DEMO_MODE, (unsigned long)(CHECK_INTERVAL_MS / 1000), (unsigned long)(RESULT_MAX_AGE_MS / 1000),
                TEST_MODE, NODE_MSG_VERSION, (unsigned)sizeof(NodeMsg));
  xTaskCreatePinnedToCore(cloudTask, "cloud", 12288, nullptr, 1, nullptr, 0);   // network on core 0
}

void loop() {
  uartPoll();                                     // Node1 frames -> sh + rxQueue (non-blocking)
  updateTemp();
#if TEST_MODE
  testCommands();
#endif
  updateOled();

  if (millis() - tRead < 60) return; tRead = millis();
  if (st != CHECKING) { Decision dd = decide(tRead); waterSafe = dd.safe; safeLabel = dd.label; noWhy = dd.why; }
  if (st == OPEN && millis() - tOpen >= TIMEOUT_MS) { removeNote = ""; closeTap(WAIT_REMOVE, "timeout 8s"); return; }
  if (st == SAMPLING && samplePhase == 0) {      // lid opened while the tap runs -> stop, sample again after close
    portENTER_CRITICAL(&mux); bool lid = sh.lidOpen; portEXIT_CRITICAL(&mux);
    if (lid) {                                    // sentReqId not set -> maybeStartSampling() restarts this request
      s.write(CLOSE_DEG); tMove = millis(); hits = 0; hist = 0; st = WAIT_CUP;
      Serial.println("SAMPLING cancelled: lid opened");
      return;
    }
  }
  if (st == SAMPLING && samplingTick()) return;
  if (st == CHECKING && checkingTick()) return;

  float d = readDist(); if (d < 0) return;
  lastCm = d;
  digitalWrite(LED, d < CLOSE_CM);
  if (millis() - tMove < 500) return;

  bool far = d > CLOSE_CM;
  switch (st) {
    case WAIT_CUP:
      hits = (d < OPEN_CM) ? hits + 1 : 0;
      if (hits >= NEED_OPEN) cupPlaced();             // no network call: last sample result decides
      else if (hits == 0 && far) maybeStartSampling();
      break;
    case SAMPLING:   // ignore ultrasonic: the sample stream falls exactly where a cup stands (2 s only)
      break;
    case CHECKING:                                    // tap is closed; a cup waits for the result in WAIT_CUP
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
