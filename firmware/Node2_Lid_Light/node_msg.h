// GoGo Water — ESP-NOW message format v2, shared by Node1, Node2 and the Gateway.
//
// THIS FILE IS THE SINGLE SOURCE OF TRUTH. Arduino can't include files outside the sketch
// folder, so copy it unchanged into every sketch folder that uses it:
//   firmware/Gateway_ESPNOW_Receiver/node_msg.h
//   firmware/<Node1 sketch>/node_msg.h
//   firmware/<Node2 sketch>/node_msg.h
// If you change it, bump NODE_MSG_VERSION and re-copy to ALL boards.
//
// Rules:
//   - Fixed size (40 bytes), packed. Gateway drops anything with len != sizeof(NodeMsg)
//     or version != NODE_MSG_VERSION or an unknown type.
//   - One struct for every node and type; fields a node doesn't have are set to
//     NO_MV (uint16) or NAN (float). Use nodeMsgInit() so nothing is left uninitialised.
#pragma once
#include <stdint.h>
#include <string.h>
#include <math.h>

#define NODE_MSG_VERSION 2

enum : uint8_t {
  MSG_READING   = 1,   // periodic sensor values
  MSG_LID_EVENT = 2,   // Node2: sent immediately when the lid opens or closes
};

#define NO_MV          0xFFFF   // "no value" for uint16 fields (sensor absent / not this node)
#define FLAG_LID_OPEN  0x01     // Node2: lid is open at the time of sending

typedef struct __attribute__((packed)) {
  uint8_t  version;     // = NODE_MSG_VERSION
  uint8_t  node_id;     // 1 = Node1 (water quality), 2 = Node2 (lid / light)
  uint8_t  type;        // MSG_READING | MSG_LID_EVENT
  uint8_t  flags;       // FLAG_LID_OPEN
  uint32_t boot_id;     // esp_random() once at boot -> tells reboots apart (PDR, replay check later)
  uint32_t seq;         // +1 per message, starts at 0 on every boot
  uint32_t ts_ms;       // node millis() when measured

  // ---- Node1 (water) ----
  uint16_t tds_mv;      // voltage AT THE ESP32 ADC PIN, in mV (analogReadMilliVolts). NO_MV if absent
  uint16_t turb_mv;     // turbidity, RELATIVE value: voltage AT THE ESP32 ADC PIN in mV,
                        //   ALWAYS the pin voltage — whether the sensor runs on 3V3 directly or on
                        //   5V through a voltage divider. Do NOT scale back to the sensor's 5V output.
                        //   (pin max ~3300 mV; server accepts 0–5000 as headroom). NO_MV if absent
  float    tds_ppm;     // TDS after conversion/temperature compensation. NAN if absent

  // ---- Node2 (lid / light) ----
  float    lux;         // BH1750 illuminance. NAN if absent
  uint32_t lid_open_s;  // MSG_LID_EVENT on close: how long the lid was open (s). Otherwise 0

  // ---- reserved: ESP-NOW security commit (HMAC-SHA256 truncated to 8 bytes) ----
  uint8_t  hmac[8];     // all zero until then
} NodeMsg;

static_assert(sizeof(NodeMsg) == 40, "NodeMsg v2 must be exactly 40 bytes");

// Fill a message with "no value" everywhere; then set only the fields this node has.
static inline void nodeMsgInit(NodeMsg *m, uint8_t nodeId, uint8_t type,
                               uint32_t bootId, uint32_t seq, uint32_t tsMs) {
  memset(m, 0, sizeof(*m));
  m->version = NODE_MSG_VERSION;
  m->node_id = nodeId;
  m->type    = type;
  m->boot_id = bootId;
  m->seq     = seq;
  m->ts_ms   = tsMs;
  m->tds_mv  = NO_MV;
  m->turb_mv = NO_MV;
  m->tds_ppm = NAN;
  m->lux     = NAN;
}

/* Example (Node1):
     NodeMsg m;
     nodeMsgInit(&m, 1, MSG_READING, bootId, seq++, millis());
     m.tds_mv = tdsMv;  m.tds_ppm = tdsPpm;  m.turb_mv = turbMv;
     esp_now_send(GATEWAY_MAC, (uint8_t *)&m, sizeof(m));
*/
