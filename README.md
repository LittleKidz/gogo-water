# GoGo Water

ถังน้ำดื่มอัจฉริยะ — วิชา Embedded System (CEDT, จุฬาฯ) Final Project 2026 "Smart Devices" · กลุ่ม 5 คน · ส่ง **8 ธ.ค. 2026**

**Dashboard (live):** https://gogo-water.vercel.app

---

## สารบัญ
1. [ภาพรวม](#1-ภาพรวม)
2. [สถาปัตยกรรม + data flow](#2-สถาปัตยกรรม--data-flow)
3. [บอร์ด / เซนเซอร์ / ขา](#3-บอร์ด--เซนเซอร์--ขา)
4. [โครงสร้างโฟลเดอร์](#4-โครงสร้างโฟลเดอร์)
5. [ตั้งค่า Arduino IDE + library](#5-ตั้งค่า-arduino-ide--library)
6. [สร้าง secrets.h](#6-สร้าง-secretsh)
7. [ทำงานร่วมกันใน Git](#7-ทำงานร่วมกันใน-git)
8. [แบ่งงาน](#8-แบ่งงาน)
9. [สัญญาร่วม (contract) — ห้ามแก้เองโดยไม่บอก Gateway](#9-สัญญาร่วม-contract--ห้ามแก้เองโดยไม่บอก-gateway)
10. [เริ่มทำงาน: Node1](#10-เริ่มทำงาน-node1--คุณภาพน้ำ)
11. [เริ่มทำงาน: Node2](#11-เริ่มทำงาน-node2--ฝา--แสง)
12. [เริ่มทำงาน: Dashboard + LINE](#12-เริ่มทำงาน-dashboard--line)
13. [Gateway (อ้างอิง)](#13-gateway-อ้างอิง)
14. [Troubleshooting](#14-troubleshooting)
15. [กติกาทีม](#15-กติกาทีม)
16. [Security](#16-security)
17. [อ้างอิง + การใช้ AI](#17-อ้างอิง--การใช้-ai)

---

## 1. ภาพรวม

GoGo Water เป็น**ระบบคัดกรองน้ำดื่มเบื้องต้น** — ไม่ได้ตรวจเชื้อโรคหรือโลหะหนัก

- ตรวจ**น้ำตัวอย่างใน "ห้องวัด" ที่แยกออกมา** — เซนเซอร์ไม่ได้แช่อยู่ในน้ำที่คนดื่ม
- วัด TDS (สารละลายรวม), ความขุ่น, อุณหภูมิ + ดูว่าฝาถังเปิดนานไหม / โดนแสงแค่ไหน
- ส่งค่าขึ้น cloud → **กฎตายตัว + AI** ตัดสินว่า `safe` / `warning` / `unsafe`
- ก๊อก (servo ดึงเชือก) **เปิดให้เฉพาะเมื่อปลอดภัย** และปิดเองเมื่อยกแก้วออกหรือครบ 8 วินาที
- ทุกค่าเก็บใน Supabase และแสดงบน dashboard แบบ realtime

## 2. สถาปัตยกรรม + data flow

```
 Node1 (ESP32-S3)                 Gateway (ESP32 DevKit V1)                  Cloud
 TDS + ความขุ่น   ──ESP-NOW──┐     ┌─────────────────────────────┐
                            ├──►  │ core 0: cloudTask            │ ─HTTPS + Bearer token─► Vercel (Next.js)
 Node2 (ESP32-S3)            │     │   รับ ESP-NOW → /api/ingest   │                         ├─ POST /api/ingest → Supabase.readings
 Hall (ฝา) + BH1750 ──ESP-NOW┘     │   ถาม /api/check              │ ◄── {status, reason} ── ├─ POST /api/check  → กฎ + AI → Supabase.checks
                                  │ core 1: loop()               │                         └─ Dashboard (realtime จาก Supabase)
                                  │   HC-SR04P → servo → ก๊อก     │
                                  │   DS18B20 · OLED             │
                                  └─────────────────────────────┘
```

- **Node → Gateway:** ESP-NOW, ข้อความแบบ `NodeMsg v2` (40 byte) จาก [`firmware/common/node_msg.h`](firmware/common/node_msg.h)
- **ESP-NOW ต้องอยู่ channel เดียวกับ hotspot 2.4 GHz** ที่ Gateway ต่ออยู่ → Node ต้อง scan หา SSID ของ hotspot แล้วใช้ channel นั้น
- **Gateway → Cloud:** HTTPS (ตรวจ certificate ด้วย root CA) + `Authorization: Bearer <DEVICE_TOKEN>`
- **`/api/check`** = กฎ (TDS > 300 ppm → unsafe · เข้มกว่าประกาศ สธ. ฉบับที่ 61 + มอก.257-2549 ที่ ≤ 500 มก./ล. เพราะหัววัดในห้องวัดอ่านค่าต่ำกว่าจริง) + AI → ผลสุดท้าย = **อันที่แย่กว่า** (AI เข้มขึ้นได้ แต่ผ่อนกฎไม่ได้)
- **ห้องวัด:** เซนเซอร์ TDS/ความขุ่นอยู่ในห้องวัดใต้ตะแกรงวางแก้ว (มีรูก้น น้ำไหลออกจนแห้ง) → ค่าจาก Node1 มีความหมายเฉพาะช่วงหลังปล่อยน้ำตัวอย่างลงมา → **ทุกการตรวจต้องเก็บตัวอย่างก่อน** (servo เปิด 2 วิ → ปิด → รอ 6 วิ → ใช้ค่า Node1 ที่มาหลังปิด servo)
- **ตรวจเมื่อ (trigger):** `boot` (5 วิหลังบูต + Wi-Fi ต่อได้ + รู้สถานะฝาจาก Node2 แล้ว — Node2 ไม่มาใน 15 วิ → เก็บเลย, log `[LID] unknown (no Node2)`) · `periodic` (DEMO 2 นาที / จริง 6 ชม.) · `lid_closed` (ปิดฝาหลังเปิด ≥ 2 วิ) — 3 อันนี้**เก็บตัวอย่างก่อน** · `lid_open` (ฝาเปิดค้าง ≥ 60 วิ, ไม่เก็บตัวอย่าง ใช้ค่าตัวอย่างล่าสุด) · `dashboard` (ภายหลัง) · `cup` / `delta` เลิกใช้แล้ว (ดู §13) · ฝาเปิดระหว่างก๊อกปล่อยน้ำตัวอย่าง → ปิดก๊อกทันที ยกเลิกรอบนั้น แล้วเก็บใหม่หลังปิดฝา
- Gateway เปิดก๊อกเมื่อวางแก้ว (ไม่ถาม cloud ตอนวางแก้ว): ผลตัวอย่างล่าสุดอายุ < 5 นาที **และ** ไม่ใช่ `unsafe` **และ** TDS ของตัวอย่าง ≤ 300 ppm **และ** ฝาไม่ได้เปิดค้าง · cloud ล่มตอนตรวจตัวอย่าง → ใช้กฎในเครื่องกับ TDS ของตัวอย่าง (ไม่มีตัวอย่าง = ไม่เปิด)

## 3. บอร์ด / เซนเซอร์ / ขา

| บอร์ด | อุปกรณ์ | ขา | หมายเหตุ |
|---|---|---|---|
| **Node1** ESP32-S3 (N16R8) | TDS DFRobot SEN0244 | GPIO1 | ADC1 · median 30 ค่า |
| | ความขุ่น TS-300B | GPIO2 | ADC1 · ส่งเป็น mV ที่ขา ADC (ดู §9.1) |
| **Node2** ESP32-S3 | Hall KY-003 (ฝาเปิด/ปิด) | GPIO5 | ISR · `INPUT_PULLUP` · active LOW (เจอแม่เหล็ก = LOW) |
| | BH1750 (แสง) | SDA 8 / SCL 9 | I²C address `0x23` |
| **Gateway** ESP32 DevKit V1 | HC-SR04P (ตรวจแก้ว) | Trig 26 / Echo 27 | VCC **3V3** |
| | DS18B20 (อุณหภูมิน้ำ) | GPIO4 | OneWire (ต้องมี pull-up 4.7 kΩ) |
| | Servo MG90S (ดึงเชือกเปิดก๊อก) | GPIO13 | ปิด 30° / เปิด 180° · timeout 8 วิ |
| | OLED SSD1306 128×64 | SDA 21 / SCL 22 | `0x3C` |
| | LED บนบอร์ด | GPIO2 | ใช้เป็นไฟบอกว่าเห็นแก้ว (ดูข้อยกเว้นด้านล่าง) |

**ขาที่ห้ามใช้**
- **ESP32-S3:** 0, 3, 45, 46 (strapping) · 19, 20 (USB) · 35–37 (OPI PSRAM ของ N16R8) · อ่านค่า analog ใช้ **ADC1 เท่านั้น (GPIO1–10, ยกเว้น GPIO3)** เพราะ ADC2 ใช้ไม่ได้ตอนเปิด WiFi/ESP-NOW
- **ESP32 DevKit V1:** 6–11 (ต่อกับ flash) · strapping 0, 2, 5, 12, 15
  - ข้อยกเว้น: Gateway ใช้ GPIO2 เป็น output ของ LED บนบอร์ด (มีอยู่บนบอร์ดแล้ว) — ห้ามต่ออุปกรณ์ภายนอกเพิ่มที่ขานี้

## 4. โครงสร้างโฟลเดอร์

```
firmware/
  common/
    node_msg.h                  ★ สัญญา NodeMsg v2 (ต้นฉบับ) — copy ไปไว้ในทุก sketch ที่ใช้
  Gateway_ESPNOW_Receiver/      Gateway: ก๊อก + ESP-NOW + HTTPS  (เจ้าของ: Gateway)
    Gateway_ESPNOW_Receiver.ino
    node_msg.h                    copy ของ common/node_msg.h
    ca_cert.h                     root CA สาธารณะ (ใช้ตรวจ HTTPS)
  Node1_ESPNOW_Sender/          Node1 (เจ้าของ: Node1) — ตอนนี้ยังเป็นเวอร์ชันเก่า, รอเขียนใหม่เป็น v2
  Node2_Lid_Light/              Node2: ฝา (Hall ISR) + แสง BH1750 (เจ้าของ: Node2)
  secrets.example.h             แม่แบบ secrets.h (ดู §6)
supabase/migrations/            SQL ของตาราง readings, checks (เจ้าของ: Gateway/backend)
web/                            Next.js: API + dashboard → deploy อัตโนมัติขึ้น Vercel เมื่อ push เข้า main
  app/api/ingest/route.ts         รับข้อมูลจาก Gateway → readings
  app/api/check/route.ts          กฎ + AI → checks
  lib/                            validate, checkRules (กฎในโค้ด), auth, ai (OpenRouter + รุ่นสำรอง), supabase client, ฟังก์ชันของ dashboard
  hooks/useDashboardData.ts       ดึงข้อมูล + realtime ของ dashboard
  components/dashboard/           การ์ด/กราฟของ dashboard
docs/design/dashboard-mockup.dc.html   mockup ของ dashboard (อ้างอิงดีไซน์)
```

## 5. ตั้งค่า Arduino IDE + library

1. **Boards Manager** → ติดตั้ง **"esp32" by Espressif** เวอร์ชัน **3.3.x** (ทีมทดสอบกับ 3.3.12 — อย่าอัปเป็น 4.x กลางโปรเจกต์)
2. ตั้งค่าบอร์ด (Tools):

   | | ESP32-S3 (Node1, Node2) | ESP32 DevKit V1 (Gateway) |
   |---|---|---|
   | Board | **ESP32S3 Dev Module** | **DOIT ESP32 DEVKIT V1** |
   | Flash Size | 16MB (128Mb) | ค่าเริ่มต้น |
   | PSRAM | **OPI PSRAM** | — |
   | USB CDC On Boot | **Disabled** → เสียบสายที่ช่อง **COM** (ไม่ใช่ช่อง USB) | — |
   | อัปโหลด | ปกติ | **กดปุ่ม BOOT ค้าง** ตอนขึ้น `Connecting....` |
   | Serial Monitor | 115200 baud | 115200 baud |

3. **Library Manager** — ติดตั้งตามบอร์ดที่ตัวเองทำ:

   | Library (ชื่อใน Library Manager) | ใช้ที่ |
   |---|---|
   | ESP32Servo | Gateway |
   | OneWire, DallasTemperature | Gateway |
   | Adafruit SSD1306, Adafruit GFX Library (+ Adafruit BusIO) | Gateway |
   | — (ใช้แค่ core: `Wire.h` อ่าน BH1750 เอง ไม่ต้องลง library) | Node2 |
   | — (ใช้แค่ core: `WiFi.h`, `esp_now.h`) | Node1 |

## 6. สร้าง secrets.h

`secrets.h` เก็บรหัส Wi-Fi / token — **git-ignore แล้ว ห้าม commit เด็ดขาด** · แม่แบบคือ [`firmware/secrets.example.h`](firmware/secrets.example.h)

```bash
cp firmware/secrets.example.h firmware/Gateway_ESPNOW_Receiver/secrets.h
cp firmware/secrets.example.h firmware/Node1_ESPNOW_Sender/secrets.h
cp firmware/secrets.example.h firmware/Node2_Lid_Light/secrets.h
```

| ค่า | Gateway | Node1 | Node2 |
|---|---|---|---|
| `WIFI_SSID` — ชื่อ hotspot (ตรงทุกตัวอักษร) — Node ใช้หา channel | ✓ | ✓ | ✓ |
| `WIFI_PASSWORD` | ✓ | | |
| `API_URL` — ต้องลงท้ายด้วย `/api/ingest` (Gateway หา `/api/check` จากค่านี้) | ✓ | | |
| `DEVICE_TOKEN` — ค่าเดียวกับบน Vercel (ขอจากเจ้าของ Gateway ทางแชทส่วนตัว) | ✓ | | |

- Hotspot ต้องเป็น **2.4 GHz** (ESP32 ไม่รองรับ 5 GHz · iPhone เปิด "Maximize Compatibility")
- Node1/Node2 **ไม่ต้องมี** password หรือ token — ใช้แค่ `WIFI_SSID` เพื่อหา channel

## 7. ทำงานร่วมกันใน Git

```bash
# ครั้งแรก — email ต้องตรงกับบัญชี GitHub ของตัวเอง ไม่งั้น commit ไม่นับเป็นของคุณ
git config --global user.name  "ชื่อ GitHub ของคุณ"
git config --global user.email "อีเมลที่ผูกกับ GitHub"
git clone https://github.com/LittleKidz/gogo-water.git

# ทุกครั้งก่อนเริ่มงาน
git pull

# หลังทำงาน
git status                       # เช็คว่าไม่มี secrets.h / .env* โผล่มา
git add <ไฟล์ในโฟลเดอร์ของตัวเอง>
git commit -m "feat(node2): ..."
git pull --rebase && git push
```

- **โจทย์บังคับให้มี commit จากทุกคน** → push งานของตัวเองด้วยบัญชีตัวเอง
- **แก้เฉพาะโฟลเดอร์ของตัวเอง** (ดู §8) · ต้องแก้ของคนอื่นหรือสัญญาร่วม (§9) → บอกเจ้าของก่อน
- **ห้าม commit secret:** `secrets.h`, `.env.local`, token, รหัส Wi-Fi · ถ้าเผลอ commit → บอกทีมทันที (ต้องเปลี่ยน key)
- `main` deploy ขึ้น production อัตโนมัติ → push เฉพาะโค้ดที่ build ผ่านแล้ว

## 8. แบ่งงาน

| บทบาท | รับผิดชอบ | โฟลเดอร์ |
|---|---|---|
| **Gateway + Backend** | Gateway firmware · `/api/ingest`, `/api/check` · Supabase migration · Vercel env | `firmware/Gateway_ESPNOW_Receiver/`, `firmware/common/`, `web/app/api/`, `web/lib/` (ยกเว้นส่วน dashboard), `supabase/` |
| **Node1** | อ่าน TDS + ความขุ่น → ส่ง NodeMsg v2 | `firmware/Node1_ESPNOW_Sender/` |
| **Node2** | Hall (ฝา) + BH1750 → ส่ง NodeMsg v2 | `firmware/Node2_Lid_Light/` |
| **Dashboard / UI** | หน้า dashboard | `web/components/dashboard/`, `web/hooks/`, `web/lib/dashboard.ts`, `web/app/page.tsx` |
| **LINE** | แจ้งเตือนผ่าน LINE Messaging API | `web/lib/line.ts` — ต่อเข้า `/api/check` แล้ว (ดู §12) |

---

## 9. สัญญาร่วม (contract) — ห้ามแก้เองโดยไม่บอก Gateway

> สิ่งในหัวข้อนี้ทุกบอร์ดและ cloud ใช้ร่วมกัน ถ้าเปลี่ยนฝั่งเดียว ระบบจะพังเงียบ ๆ (Gateway ทิ้งข้อความ / API ตอบ 400)

### 9.1 NodeMsg v2 (ESP-NOW / UART) — `firmware/common/node_msg.h`

`packed`, **40 byte คงที่**, little-endian (ESP32)

| offset | field | type | byte | ความหมาย | "ไม่มีข้อมูล" |
|---|---|---|---|---|---|
| 0 | `version` | uint8 | 1 | ต้องเป็น `2` (`NODE_MSG_VERSION`) | — |
| 1 | `node_id` | uint8 | 1 | `1` = Node1, `2` = Node2 | — |
| 2 | `type` | uint8 | 1 | `1` = `MSG_READING` (ค่าตามรอบ), `2` = `MSG_LID_EVENT` (ฝาเปิด/ปิด ส่งทันที) | — |
| 3 | `flags` | uint8 | 1 | bit0 `FLAG_LID_OPEN` = ฝาเปิดอยู่ (Node2) | 0 |
| 4 | `boot_id` | uint32 | 4 | `esp_random()` ครั้งเดียวตอนบูต — แยกรอบ reboot | — |
| 8 | `seq` | uint32 | 4 | +1 ทุกข้อความ, เริ่ม 0 ใหม่ทุกบูต (ใช้คิด packet delivery) | — |
| 12 | `ts_ms` | uint32 | 4 | `millis()` ของ node ตอนวัด | — |
| 16 | `tds_mv` | uint16 | 2 | แรงดันที่ขา ADC ของ TDS (mV) | `NO_MV` = `0xFFFF` |
| 18 | `turb_mv` | uint16 | 2 | **ความขุ่นแบบสัมพัทธ์ = แรงดันที่ขา ADC ของ ESP32 (mV) เสมอ** — ไม่ว่าเลี้ยงเซนเซอร์ 3V3 หรือ 5V + วงจรแบ่งแรงดัน · ห้ามคูณกลับเป็นแรงดันของเซนเซอร์ | `NO_MV` |
| 20 | `tds_ppm` | float | 4 | TDS หลังแปลงค่า (ppm) | `NAN` |
| 24 | `lux` | float | 4 | ความสว่างจาก BH1750 (lux) | `NAN` |
| 28 | `lid_open_s` | uint32 | 4 | `MSG_LID_EVENT` ตอน**ปิด**ฝา = ฝาเปิดไปนานกี่วินาที · กรณีอื่น = 0 | 0 |
| 32 | `hmac[8]` | uint8×8 | 8 | จองไว้สำหรับ HMAC (งาน security ภายหลัง) — ตอนนี้ใส่ 0 | 0 |

- สร้างข้อความด้วย **`nodeMsgInit(&m, nodeId, type, bootId, seq, millis())`** เสมอ → field ที่ไม่ได้ตั้ง = "ไม่มีข้อมูล" อัตโนมัติ แล้วค่อยใส่เฉพาะค่าที่ node ตัวเองมี
- Gateway **ทิ้ง**ข้อความทันทีถ้า: ขนาดไม่ใช่ 40 byte · `version ≠ 2` · `type` ไม่ใช่ 1/2 · `node_id` ไม่อยู่ใน 1–32 (นับใน `[STATS] rejected=`)
- **Node1 ส่งผ่านสาย UART** (บอร์ด Node1 brownout ตอนเปิด Wi-Fi) — ข้อความ 40 byte เดียวกัน ห่อเป็น frame 43 byte:
  `0xAA 0x55` | NodeMsg 40 byte | XOR ของ 40 byte นั้น · Node1 GPIO17 (TX) → Gateway GPIO16 (RX2) · GND ร่วม · 115200 8N1
  - Gateway: XOR ผิด → ทิ้ง นับใน `[STATS] uart_bad=` · version/type/node_id ไม่ผ่าน → นับใน `rejected=` เหมือน ESP-NOW
  - UART ไม่มี RSSI → Gateway ส่ง `"rssi": null` ไป `/api/ingest` · Serial ขึ้น `[RX] … RSSI=- via=uart` (ESP-NOW = `via=espnow`)
- ห้ามแก้ `node_msg.h` ใน sketch ตัวเอง — ถ้าต้องเปลี่ยน ให้ Gateway แก้ที่ `common/` แล้ว bump `NODE_MSG_VERSION` และทุกคน copy ใหม่

### 9.2 Gateway → `POST /api/ingest`

Header: `Authorization: Bearer <DEVICE_TOKEN>` · `Content-Type: application/json` · body ≤ 32 KB
Body: object เดียว หรือ **array ≤ 100 รายการ** (Gateway ส่งเป็น array ทีละ ≤ 10)

```json
[{ "node_id": 1, "type": "reading", "boot_id": 3735928559, "seq": 12, "node_ts": 123456,
   "tds_mv": 350, "tds_ppm": 150.2, "turb_mv": 1200, "lux": null,
   "lid_open": null, "lid_open_s": null, "temp_c": 27.5, "rssi": -40 }]
```

| field | ต้องมี | ช่วงที่รับ | ที่มา |
|---|---|---|---|
| `node_id` | ✓ | int 1–32 | NodeMsg |
| `seq` | ✓ | int ≥ 0 | NodeMsg |
| `node_ts` | ✓ | int ≥ 0 | NodeMsg `ts_ms` |
| `type` | | `"reading"` \| `"lid_event"` | NodeMsg `type` |
| `boot_id` | | uint32 | NodeMsg |
| `tds_mv` | | int 0–3300 หรือ null | NodeMsg (`NO_MV` → null) |
| `tds_ppm` | | 0–5000 หรือ null | NodeMsg (`NAN` → null) |
| `turb_mv` | | int 0–5000 หรือ null | NodeMsg (`NO_MV` → null) |
| `lux` | | 0–200000 หรือ null | NodeMsg |
| `lid_open` | | boolean หรือ null | Node2 = `flags & FLAG_LID_OPEN` · node อื่น = null |
| `lid_open_s` | | int ≥ 0 หรือ null | เฉพาะ `lid_event` ตอนปิดฝา |
| `temp_c` | | −10–100 หรือ null | DS18B20 ของ **Gateway** ตอนรับข้อความ |
| `rssi` | | int −127–0 | ความแรงสัญญาณ ESP-NOW ที่ Gateway |

ตอบ: `200 {"ok":true,"inserted":n}` · `401` token ผิด/ไม่มี · `400` ข้อมูลผิด (มีข้อความบอก field) · `413` ใหญ่เกิน · `415` ไม่ใช่ JSON · field ที่ไม่รู้จัก = 400

### 9.3 Gateway → `POST /api/check`

Header เหมือน `/api/ingest` · ทุกค่าตัวเลขเป็น `null` ได้ (= ไม่มีข้อมูล)

```json
{ "node_id": 1, "tds_ppm": 150.2, "turbidity": 1200, "temp_c": 27.5, "d_tds": 3.1, "d_turb": null,
  "water_age_h": null, "lid_open_s": null, "light_lux_h": null, "trigger": "cup" }
```

| field | ช่วง | ความหมาย |
|---|---|---|
| `node_id` | 1–32 (ต้องมี) | node ของน้ำ (1) |
| `tds_ppm` | 0–5000 | TDS ของน้ำตัวอย่าง (`lid_open` = ของตัวอย่างล่าสุด) |
| `turbidity` | 0–5000 | ความขุ่นสัมพัทธ์ = `turb_mv` |
| `temp_c` | −10–100 | อุณหภูมิน้ำ |
| `d_tds`, `d_turb` | ±5000 | เปลี่ยนไปเท่าไรจากการตรวจครั้งก่อน |
| `water_age_h` | 0–8760 | ชั่วโมงตั้งแต่เติมน้ำ (ยังไม่ใช้) |
| `lid_open_s` | 0–604800 | `lid_closed`: ฝาเปิดไปกี่วินาทีก่อนปิด · `lid_open`: ฝายังเปิดค้างมากี่วินาที · อื่น ๆ null |
| `light_lux_h` | 0–10⁷ | แสงสะสม lux·ชม. (ยังไม่ใช้) |
| `trigger` | ต้องมี | `boot` \| `periodic` \| `lid_closed` \| `lid_open` \| `dashboard` (`cup` \| `delta` ยังรับได้ แต่ Gateway ไม่ส่งแล้ว) |

ตอบ `200`:
```json
{ "status": "safe", "reason": "ข้อความภาษาไทยสั้น ๆ", "source": "ai", "check_id": 42 }
```
- `status`: `safe` \| `warning` \| `unsafe` — **Gateway: `unsafe` → ไม่เปิดน้ำ · `safe`/`warning` → เปิดได้** (warning ขึ้นเตือนบน OLED)
- `source`: `ai` (AI ตอบ) \| `rule_only` (AI ทุกตัวใน chain ล่ม/รวมเกิน 5 วิ → ใช้กฎในโค้ดอย่างเดียว ซึ่งยังเตือนเรื่องฝา แสง ความขุ่น แนวโน้มได้ · `reason` = `AI offline: ` + เหตุผลของกฎ เตือนหลายข้อต่อกันด้วย ` · `)
- **AI chain** (`lib/ai.ts`): ถามทีละตัวจนได้คำตอบที่ถูกรูปแบบ ภายในเวลารวม 5 วิ (ตัวละ ≤ 3 วิ ยกเว้นตัวสุดท้ายที่เหลือได้เวลาที่เหลือทั้งหมด) → ① `OPENROUTER_MODEL` (default `nvidia/nemotron-3.5-super-vl:free`) → ② `google/gemma-4-31b-it:free` → ③ `nvidia/nemotron-3.5-lightning:free` → ④ `google/gemma-4-26b-a4b-it:free` → ⑤ `stealth/tinsel-alpha` (ราคา 0 แต่ไม่ใช่ `:free` → ไม่ใช้โควตาฟรี · stealth = ชั่วคราว ผู้ให้บริการเก็บ prompt · บังคับ reasoning ใช้ ~5 วิ ในงบ 5 วิ ตอบทันราว 1 ใน 3) · OpenRouter อย่างเดียว (เลิกใช้ Gemini แล้ว) · ตอบผิดรูปแบบ / 429 / ค้าง → ตัวถัดไป · โควตา `:free` หมด → ข้าม `:free` ที่เหลือทั้งหมด (ใช้โควตาร่วมกัน) ไป ⑤ ทันที ได้เวลาที่เหลือทั้งหมด · รุ่นที่ปิด reasoning ไม่ได้ (`REASONING_MANDATORY` ใน `ai.ts`, ดูจาก `GET /api/v1/models` → `reasoning.mandatory`) ไม่ส่ง "ปิด reasoning" และให้ `max_tokens` มากขึ้น · server คำนวณ "กระโดดผิดปกติ" กับ "ขึ้นต่อเนื่อง" ให้เป็น ใช่/ไม่ใช่ ทุกโมเดลจึงใช้กฎเดียวกัน · Vercel log บอกว่าโมเดลไหนตอบ: `[check] AI answered by …`
- **กฎในโค้ด** (`lib/checkRules.ts` · ทำงานทุกครั้ง ไม่ต้องพึ่ง AI): `tds_ppm > 300` → unsafe (เข้มกว่าประกาศ สธ. ฉบับที่ 61 ที่ 500 · ทางเดียวที่จะ unsafe) · warning เมื่อ: ฝาเปิดค้าง · แสง > 1000 lux · `tds_ppm` เป็น null · TDS กระโดดเทียบ baseline · TDS ขึ้นติดกัน ≥ 3 ครั้ง · `d_turb` เกิน ±300 mV · ไม่เข้าข้อไหน → safe · prompt ของ AI ใช้เกณฑ์ชุดเดียวกัน (import จากไฟล์นี้) · ผลสุดท้าย = แย่กว่าระหว่าง AI กับกฎ (AI เตือนเพิ่มได้ แต่ลบคำเตือนของกฎไม่ได้) · **AI ตอบ unsafe ได้เฉพาะตอนกฎก็ unsafe** (TDS เกิน 300) ไม่งั้นนับเป็น warning (`ai_status` ยังเก็บคำตอบเดิมของ AI)
- **ประวัติและค่าปกติ:** ก่อนถาม AI, server ดึงจาก `checks` ของ node เดียวกัน (`tds_ppm` ไม่ null, ไม่รวม trigger `lid_open`, timeout 1.5 วิ · error → ว่าง แล้วตรวจต่อ) 2 ชุด
  - **ประวัติ** = 5 แถวล่าสุดทุกสถานะ → ส่งเป็นตาราง (เก่า→ใหม่) ใช้ดูว่า TDS ขึ้นติดกันไหม
  - **`baseline_tds`** = median ของ TDS จาก 20 แถวล่าสุดที่ `status = safe` **และ** `source = ai` ภายใน 7 วัน → ค่าปกติมาจากน้ำที่ผ่านการตรวจเท่านั้น น้ำที่เคยได้ warning/unsafe ไม่ถูกนับ (แถว `rule_only` ไม่นับ เพราะ AI ไม่ได้ดูแถวนั้น) · server คำนวณผลต่างกับค่าปัจจุบันให้ AI ด้วย · ไม่มีแถวเลย = null (ข้ามกฎกระโดด)
  - TDS **สูงกว่า** baseline เกิน 50% **และ** เกิน 100 ppm หรือขึ้นติดกัน ≥ 3 ครั้ง → warning พร้อมตัวเลข (กฎในโค้ด · AI offline ก็ยังเตือน) · ต่ำกว่า baseline (เช่น เพิ่งเปลี่ยนน้ำ) ไม่เตือน — ไม่มีวัน unsafe เพราะแนวโน้ม · เกณฑ์เป็นค่าตั้งต้น ปรับตาม noise จริงของ Node1
  - น้ำเพี้ยนแล้วจะเตือนต่อจนกว่า TDS กลับมาใกล้ค่าปกติ · ถ้าตั้งใจเปลี่ยนแหล่งน้ำจริง จะเตือนจนกว่าแถว safe เก่าจะเกิน 7 วัน
- **ค่าจาก Node2 ที่ server หาเอง** (Gateway ไม่ต้องส่ง, ห้ามส่งมาใน body): ก่อนถาม AI, server อ่านตาราง `readings` ของ `node_id = 2` (timeout 1.5 วิ · error = null แล้วตรวจต่อ)
  - `light_lux` = lux ล่าสุดที่ไม่เก่ากว่า 60 วิ · เกิน 1000 → warning (แสงแรง · กฎในโค้ด) — ไม่มีวัน unsafe เพราะแสง
- **ฝา:** Gateway จับเวลาเอง แล้วส่ง trigger `lid_open` + `lid_open_s` (ส่งค่า TDS ของตัวอย่างล่าสุดซ้ำ ไม่ได้วัดใหม่) · `lid_open_s` **ตั้งแต่** `LID_OPEN_WARN_S` (env, default 60 = เท่ากับที่ Gateway ส่ง `lid_open` จึงเตือนทุกครั้ง) → warning "ฝาเปิดค้าง … วินาที" (กฎในโค้ด · AI offline ก็ยังเตือน) — ไม่มีวัน unsafe เพราะฝา · `lid_closed` ตัดสินจากตัวอย่างหลังปิดฝา ไม่เตือนเพราะฝาอย่างเดียว
- error: `401` / `400` / `413` / `415` เหมือน ingest · `500` = บันทึกไม่สำเร็จ (Gateway ใช้กฎในเครื่องแทน)

### 9.4 ตารางใน Supabase (สำหรับ Dashboard)

ทั้งสองตาราง: เบราว์เซอร์**อ่านได้อย่างเดียว** (RLS + publishable key) · เขียนได้เฉพาะ API ฝั่ง server · อยู่ใน **realtime publication** (subscribe event `INSERT` ได้)

**`readings`** — 1 แถว = 1 ข้อความจาก node

| คอลัมน์ | type | ความหมาย |
|---|---|---|
| `id` | bigint | primary key |
| `received_at` | timestamptz | เวลาที่ server บันทึก (**ใช้เวลานี้บนกราฟ**) |
| `node_id` | smallint | 1 = Node1, 2 = Node2 |
| `type` | text | `reading` \| `lid_event` (แถวเก่าก่อน v2 = null) |
| `boot_id` | bigint | รอบบูตของ node |
| `seq` | bigint | ลำดับข้อความ (เริ่มใหม่ทุกบูต) |
| `node_ts` | bigint | `millis()` ของ node — **ไม่ใช่เวลาจริง** |
| `tds_mv` | integer | mV ที่ขา ADC ของ TDS |
| `tds_ppm` | real | TDS (ppm) |
| `turb_mv` | integer | ความขุ่นสัมพัทธ์ (mV ที่ขา ADC) |
| `lux` | real | ความสว่าง (Node2) |
| `lid_open` | boolean | ฝาเปิดอยู่ไหม (Node2) |
| `lid_open_s` | bigint | ฝาเปิดไปกี่วินาที (Node2, ตอนปิดฝา) |
| `temp_c` | real | อุณหภูมิน้ำจาก DS18B20 ของ Gateway |
| `rssi` | smallint | ความแรงสัญญาณ ESP-NOW (dBm) |

**`checks`** — 1 แถว = 1 ครั้งที่ `/api/check` ตัดสิน

| คอลัมน์ | type | ความหมาย |
|---|---|---|
| `id` | bigint | primary key (= `check_id`) |
| `created_at` | timestamptz | เวลาที่ตรวจ |
| `node_id` | smallint | node ของน้ำ |
| `tds_ppm`, `turbidity`, `temp_c`, `d_tds`, `d_turb`, `water_age_h`, `lid_open_s`, `light_lux_h` | real | ค่าที่ส่งมาตรวจ (null = ไม่มี) |
| `light_lux` | real | lux ของ Node2 ตอนตรวจ (≤ 60 วิ, server หาเอง · null = ไม่มี) |
| `lid_open_now_s` | integer | ฝายังเปิดค้างกี่วินาที = `lid_open_s` เมื่อ trigger = `lid_open` · trigger อื่น = null |
| `trigger` | text | เหตุที่ตรวจ (ดู §9.3) |
| `status` | text | ผลสุดท้าย `safe` \| `warning` \| `unsafe` |
| `reason` | text | เหตุผลภาษาไทย |
| `source` | text | `ai` \| `rule_only` |
| `ai_status` | text | คำตอบของ AI ก่อนรวมกับกฎ (null ถ้า AI ล่ม) |
| `rule_status` | text | ผลของกฎในโค้ด (`lib/checkRules.ts`: TDS, ฝา, แสง, ความขุ่น, แนวโน้ม) |
| `ai_latency_ms` | integer | AI ใช้เวลากี่ ms |

RPC: `readings_bucketed(p_node_id, p_from, p_bucket_s)` → ค่าเฉลี่ย TDS ตามช่วงเวลา (ใช้ทำกราฟ, ย้อนหลังได้ ≤ 8 วัน)

---

## 10. เริ่มทำงาน: Node1 — คุณภาพน้ำ

- **โฟลเดอร์:** `firmware/Node1_ESPNOW_Sender/` (S3 + NodeMsg v2) · `#define LINK_UART 1` = ส่งผ่านสาย (ค่าเริ่มต้น) · `0` = ESP-NOW
- **ส่งผ่าน UART:** Node1 GPIO17 (TX) → Gateway GPIO16 (RX2) · **GND ต่อร่วมกัน** · ไม่เปิดวิทยุเลย (กัน brownout) · frame ดู §9.1
- **บอร์ด:** ESP32-S3 N16R8 · TDS SEN0244 → **GPIO1** · TS-300B → **GPIO2** · ทั้งคู่ ADC1
  - ถ้าเลี้ยงเซนเซอร์ 5V ต้องใช้วงจรแบ่งแรงดันให้ขา ADC ไม่เกิน 3.3V
- **ต้องส่ง:** `MSG_READING` ทุก **2 วินาที**
  - `node_id = 1` · `tds_mv` · `tds_ppm` · `turb_mv` (mV ที่ขา ADC)
  - อ่านแต่ละค่าด้วย `analogReadMilliVolts()` 30 ครั้ง แล้วใช้ **median**
  - แปลง TDS ตามสูตรของ DFRobot (ชดเชยอุณหภูมิที่ 25 °C เพราะ Node1 ไม่มีเซนเซอร์อุณหภูมิ)
  - `boot_id = esp_random()` ครั้งเดียวใน `setup()` · `seq` +1 ทุกข้อความ
- **channel (เฉพาะ `LINK_UART 0`):** scan หา `WIFI_SSID` → ใช้ channel ของ hotspot (ดูโค้ดเก่าใน sketch เป็นตัวอย่าง) · ถ้าส่งไม่ผ่านติดกันหลายครั้งให้ scan ใหม่
- **ปลายทาง (เฉพาะ `LINK_UART 0`):** `GATEWAY_MAC` = MAC ของ Gateway (ดู §13)
- **ทดสอบเอง (ไม่มี Gateway ก็ได้):**
  - Serial ควรเห็น `sizeof(NodeMsg)=40`, ค่า mV / ppm ทุก 2 วิ, `Hotspot channel = N`
  - ไม่มี Gateway → สถานะการส่งของ ESP-NOW จะเป็น FAIL (ไม่มีคนตอบรับ) — ปกติ ให้ดูค่าที่อ่านได้ก่อน
  - จุ่มน้ำเปล่า vs น้ำเกลือ → ppm ต้องต่างกันชัด · น้ำใส vs น้ำขุ่น → `turb_mv` เปลี่ยน
- **เสร็จเมื่อ:** Serial ของ Gateway ขึ้น `[RX] node=1 type=1 … TDS=… turb=… via=uart` และ `[POST] … HTTP 200` · บน dashboard มีค่า TDS เข้าทุก ~2 วิ · `[STATS] rejected=0 uart_bad=0`

## 11. เริ่มทำงาน: Node2 — ฝา + แสง

- ✅ **สถานะ:** เสร็จ + ทดสอบบนบอร์ดแล้ว (2026-12-07) · ถ้าฝาเปิด/ปิดกลับด้าน → แก้ `MAGNET_MEANS_CLOSED` (1 = เจอแม่เหล็ก = ฝาปิด, 0 = กลับกัน)
- **โฟลเดอร์:** `firmware/Node2_Lid_Light/` (copy `common/node_msg.h` และ `secrets.h`)
- **บอร์ด:** ESP32-S3 · Hall KY-003 → **GPIO5** (`INPUT_PULLUP`, active LOW, ใช้ interrupt) · BH1750 → **SDA 8 / SCL 9**, `0x23`
- **ต้องส่ง:**
  - `MSG_LID_EVENT` **ทันที**ที่ฝาเปลี่ยนสถานะ (debounce ~300 ms กันมือสั่น)
    - เปิด: `flags |= FLAG_LID_OPEN`
    - ปิด: `flags` ไม่มี bit นี้ + `lid_open_s` = เปิดไปกี่วินาที → ถ้า `lid_open_s` ≥ 2 Gateway จะเก็บตัวอย่าง + ตรวจน้ำ (trigger `lid_closed`) **ทุกครั้ง** · ถ้ากำลังมีรอบตรวจอยู่ จะรวมเป็นอีก 1 รอบหลังรอบนั้นจบ (ไม่ยิงรัว) · เปิด < 2 วิ = ฝาเด้ง → Gateway พิมพ์ `[LID] closed after …s < 2s (bounce) -> ignored` (ปรับได้ที่ `LID_MIN_OPEN_S`)
  - `MSG_READING` ทุก **5 วินาที**: `lux` + สถานะฝาใน `flags`
  - `node_id = 2` · TDS/ความขุ่นปล่อยเป็นค่า "ไม่มีข้อมูล" (`nodeMsgInit` ทำให้แล้ว)
- **Hall:** ใน ISR แค่ตั้ง flag (`volatile bool`) แล้วไปอ่าน/ส่งใน `loop()` — **ห้าม** `Serial.print` หรือ `esp_now_send` ใน ISR
  - ต้องเช็คกับของจริงว่า "เจอแม่เหล็ก (LOW)" = ฝาปิดหรือฝาเปิด ตามตำแหน่งที่ติดแม่เหล็ก
- **channel / MAC:** เหมือน Node1 (scan `WIFI_SSID`, `GATEWAY_MAC`)
- **ทดสอบเอง:** Serial ขึ้น `lux=…` ทุก 5 วิ (เอามือบัง → ค่าลด) · เอาแม่เหล็กเข้า-ออก → ขึ้น `LID OPEN` / `LID CLOSED open_s=…` ครั้งเดียวต่อการเปลี่ยน (ไม่เด้งหลายครั้ง)
- **เสร็จเมื่อ:** Gateway ขึ้น `[RX] node=2 type=2 … lid=0/…s` แล้วตามด้วย `[SAMPLE] requested trigger=lid_closed` → `SAMPLING` → `[CHECK] trigger=lid_closed … HTTP 200` (เปิดฝาค้าง ≥ 2 วิ ก่อนปิด) · ในตาราง `readings` มีแถว `node_id=2` ที่มี `lux` / `lid_open`

## 12. เริ่มทำงาน: Dashboard + LINE

### รันในเครื่อง
```bash
cd web
npm install
cp .env.example .env.local
npm run dev          # http://localhost:3000
```
- ใน `.env.local` **ใส่แค่ 2 ค่า**: `NEXT_PUBLIC_SUPABASE_URL` และ `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
  - ขอค่าจากเจ้าของ Backend **ทางแชทส่วนตัว** · **ห้ามขอ/ใช้ secret key** — dashboard ไม่ต้องใช้
  - ค่าอื่นใน `.env.example` เว้นว่างไว้ได้ (ใช้เฉพาะ API ฝั่ง server)
- ก่อน push: `npm run lint` และ `npm run build` ต้องผ่าน (push เข้า `main` = ขึ้น production)

### ข้อมูลที่ dashboard ใช้
- อ่าน `readings` + `checks` ด้วย publishable key · subscribe realtime `INSERT` ของทั้งสองตาราง
- `hooks/useDashboardData.ts` ดึง**แยกตาม node** (กัน Node2 ที่ส่งบ่อยดันแถวของ Node1 หลุด): Node1 300 แถว · Node2 100 แถว · แถวล่าสุดที่มี `temp_c` · `checks` 20 แถว
  - realtime: `readings` INSERT (แยกเก็บตาม `node_id`) + `checks` INSERT → การ์ดผลตรวจเปลี่ยนเองไม่ต้องรีเฟรช
  - กราฟย้อนหลังใช้ `checks` (TDS / ความขุ่น / อุณหภูมิ · ไม่รวม trigger `lid_open` · สูงสุด 1000 แถวล่าสุดของช่วง) · RPC `readings_bucketed` ไม่ได้ใช้แล้ว
- **TDS / ความขุ่นบนการ์ด = ค่าของน้ำตัวอย่าง** จาก `checks` แถวล่าสุด ไม่ใช่ `readings` (ห้องวัดแห้งระหว่างรอบ → ค่าใน `readings` มีความหมายแค่ตอนเก็บตัวอย่าง)
- หน้าเดียว ไม่มี sidebar · ไม่มีค่า → แสดง "ไม่มีข้อมูล"

### การ์ดแต่ละใบใช้ข้อมูลอะไร
| การ์ด/กราฟ | ใช้ข้อมูล | กรอง |
|---|---|---|
| สถานะน้ำ | `checks` แถวล่าสุด: `status`, `reason`, `source` (`ai` → "AI", `rule_only` → "ตามเกณฑ์"), `trigger` (ภาษาไทย), อายุผล (นับจาก `created_at`) | — |
| TDS card (ตัวเลข) | `checks.tds_ppm` แถวล่าสุด | — |
| TDS sparkline | `checks.tds_ppm` 12 ครั้งล่าสุด | `tds_ppm` ไม่ null, ไม่รวม `lid_open` |
| กราฟผลตรวจย้อนหลัง (3 แท็บ) | `checks`: `tds_ppm` (เส้นเกณฑ์ 300), `turbidity` (mV สัมพัทธ์), `temp_c` · จุดสีตาม `status` · null = เส้นขาด | ช่วงที่เลือก, ไม่รวม `lid_open` |
| ความขุ่น | `checks.turbidity` แถวล่าสุด — **mV สัมพัทธ์** (ยังไม่ได้ปรับเทียบเป็น NTU) | — |
| อุณหภูมิน้ำ | `readings.temp_c` ล่าสุด | ทุก node (Gateway ใส่ให้) และ `temp_c` ไม่ null |
| ฝาถัง · แสง | `readings.lid_open`, `lux` ล่าสุด · `lid_open_s` ของ `lid_event` ปิดฝาล่าสุด | `node_id = 2` |
| อุปกรณ์: online | `received_at` ล่าสุดของ node นั้น (< 30 วิ = online) · Gateway = แถวล่าสุดของทุก node | แยกตาม `node_id` |
| อุปกรณ์: RSSI | `readings.rssi` · Node1 = `null` → "UART (สาย)" | แยกตาม `node_id` |
| PDR (`packetDelivery`) | `seq` นับแยกกลุ่มตาม **(`node_id`, `boot_id`)** (seq เริ่มใหม่ทุกบูต) · แถวเก่าไม่มี `boot_id` → seq ลด = บูตใหม่ | ต่อ node + รวม Node1 + Node2 |
| เหตุการณ์ล่าสุด | ผลตรวจจาก `checks` · ฝาเปิด/ปิดจาก `lid_event` · Node1 กลับมาออนไลน์ / รีบูต (`boot_id` เปลี่ยน) | — |

✅ ทำแล้ว (2026-12-07, ativitch): ดึงแยกตาม node · PDR แยกตาม `boot_id` · การ์ดทุกใบต่อข้อมูลจริง (ไม่มี "รอเชื่อม") · realtime `checks` · ตัดไซด์บาร์เป็นหน้าเดียว
- ดีไซน์อ้างอิง: `docs/design/dashboard-mockup.dc.html` (โทนกรมท่า + ฟ้า, ฟอนต์ IBM Plex Sans Thai / Space Grotesk)

### LINE
- ใช้ **LINE Messaging API** (push message) — LINE Notify ปิดบริการไปแล้ว
- ส่งเมื่อ: `/api/check` ได้ผล **`unsafe`** (แนะนำส่งเฉพาะตอนเปลี่ยนจากไม่ unsafe → unsafe กันสแปม) พร้อม `reason`, ค่า TDS, เวลา
- **token เก็บใน Vercel env เท่านั้น** (เช่น `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_TO`) — ห้ามใส่ในโค้ด/README/แชทกลุ่ม · ขอให้เจ้าของ Backend เพิ่มใน Vercel
- เขียนเป็นฟังก์ชันใน `web/lib/line.ts` → Backend จะเรียกจาก `/api/check` · ต้องไม่ทำให้ `/api/check` ช้า/ล่ม (timeout สั้น, error แล้วข้าม)

✅ ทำแล้ว (2026-12-07, Njch): `web/lib/line.ts` · ทดสอบส่งจริงแล้ว (ข้อความเข้า LINE ครบ 3 แบบ)

| ฟังก์ชัน | ข้อความ |
|---|---|
| `pushLine(text)` | ส่งข้อความดิบ → `POST https://api.line.me/v2/bot/message/push` |
| `notifyUnsafe({tds_ppm, reason, source, check_id})` | ⚠️ น้ำไม่ปลอดภัย + TDS + เหตุผล + ที่มา (`ai`/`rule_only`) |
| `notifyLight({lux, check_id})` | ☀️ ถังน้ำโดนแสงแรง (x lux) กรุณาย้ายถังออกจากแดด |
| `notifyLidOpen({seconds, check_id})` | 🔓 ฝาถังเปิดค้างไว้ n วินาที กรุณาปิดฝา |

- ทุกตัวคืน `Promise<boolean>` (ส่งสำเร็จ = `true`) · **ไม่ throw** · timeout 3 วิ · ไม่มี env / HTTP error → `console.warn` แล้วคืน `false`
- ทุกข้อความมีเวลา (Asia/Bangkok), `check_id` และลิงก์ https://gogo-water.vercel.app
- ✅ ต่อเข้า `/api/check` แล้ว (2026-12-07, Backend) + เพิ่ม `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_TO` ใน Vercel แล้ว
  - ส่งด้วย `after()` จาก `next/server` → ส่งหลังตอบ Gateway แล้ว ไม่ทำให้ช้า และ LINE ล่มก็ยังตอบ 200 เหมือนเดิม
  - ส่งเฉพาะตอนเปลี่ยน (เทียบกับ check ก่อนหน้าของ node เดียวกัน) กันสแปม:

| แจ้ง | เมื่อไร |
|---|---|
| ⚠️ unsafe | check นี้ `unsafe` และ check ก่อนหน้าไม่ใช่ `unsafe` (หรือไม่มี) |
| ☀️ แสงแรง | `light_lux` ของ check นี้ > 1000 และของก่อนหน้าเป็น null หรือ ≤ 1000 |
| 🔓 ฝาเปิดค้าง | trigger `lid_open` — Gateway ส่งครั้งเดียวต่อการเปิดฝา 1 ครั้ง เมื่อเปิดค้าง ≥ 60 วิ (เปิดสั้นกว่านั้น/ตอนปิดฝา ไม่แจ้ง) |

- ดูผลใน Vercel runtime logs: `[check] LINE: x/y sent`
- ⬜ ทดสอบบน production: `tds 1500` → LINE 1 ครั้ง (ส่งซ้ำ → ไม่เด้ง) · ไฟฉายส่อง BH1750 → แสงแรง · เปิดฝา ≥ 60 วิ → ฝาเปิดค้าง

## 13. Gateway (อ้างอิง)

- Sketch: `firmware/Gateway_ESPNOW_Receiver/` · บอร์ด DOIT ESP32 DEVKIT V1
- รับข้อมูล 2 ทาง: **Node1 ผ่าน UART2** (GPIO16 = RX2, 115200, frame §9.1) · **Node2 ผ่าน ESP-NOW** — ทั้งคู่เข้าคิวเดียวกัน (PDR / TDS / `/api/ingest` เหมือนกัน)
- **MAC ของ Gateway:** `28:56:2F:49:CD:E4` → ใน Node: `uint8_t GATEWAY_MAC[6] = {0x28, 0x56, 0x2F, 0x49, 0xCD, 0xE4};`
  - หาเอง: เปิด Serial Monitor 115200 ตอน Gateway บูต → บรรทัด `Gateway MAC = …`
  - ใส่ใน `GATEWAY_MAC` ของ Node1/Node2 เป็น `{0x.., 0x.., …}`
- Serial ตอนบูต: `Gateway MAC = …` → `WiFi connected … channel=N` → `Gateway ready — ESP-NOW on channel N …`
- บรรทัดที่ควรเห็นระหว่างทำงาน: `[RX] node=… via=uart|espnow` · `[POST] n message(s) -> HTTP 200` · `[CHECK] trigger=… -> HTTP 200 safe ai` · `[STATS] … uart_bad=…` ทุก 30 วิ
- ค่าปรับได้ในหัวไฟล์: `DEMO_MODE` (เก็บตัวอย่าง+ตรวจทุก 2 นาที / 6 ชม.) · `RESULT_MAX_AGE_MS` (ผลใช้ได้ 5 นาที / โหมดจริง 6 ชม. 15 นาที) · `SAMPLE_OPEN_MS` 2000 · `SAMPLE_SETTLE_MS` 6000 (ตัวอย่าง = ค่า TDS **สูงสุด** ตั้งแต่เปิดก๊อกจนจบช่วงรอ เพราะห้องวัดมีรูระบาย ค่าท้าย ๆ หัววัดพ้นน้ำแล้วต่ำเกินจริง) · `BOOT_DELAY_MS` 5000 · `CHECK_RETRY_MS` 60000 · `LID_MIN_OPEN_S` 2 · `LID_LONG_OPEN_S` 60
- `TEST_MODE` (คำสั่ง Serial): `tds <ppm>` = ตัวอย่างถัดไปใช้ TDS ปลอมค่านี้ (ครั้งเดียว) แล้วเก็บตัวอย่าง+ตรวจทันที · `check` = บังคับเก็บตัวอย่าง+ตรวจ · `cup` = แกล้งว่ามีแก้ว 15 วิ

**State machine ของก๊อก (loop, core 1 — เป็นตัวเดียวที่ขยับ servo):**

```
WAIT CUP ──(มีคำขอตัวอย่าง + ไม่มีแก้ว + ฝาปิด)──► SAMPLING: servo เปิด 2 วิ → ปิด → รอ 6 วิ
   ▲                                                  ├─ เห็นแก้วตอน servo เปิด → ปิดทันที → REMOVE CUP (ยกแก้วออกแล้วเริ่มใหม่)
   │                                                  └─ ครบ 6 วิ → CHECKING (cloudTask ยิง /api/check ด้วยค่าตัวอย่าง)
   │◄────────────── ได้ผล (หรือรอเกิน 30 วิ) ──────────┘
WAIT CUP ──(เห็นแก้ว 3 ครั้ง)──► decide() จากผลตัวอย่างล่าสุด
   ├─ ผ่าน → OPEN (≤ 8 วิ) → ยกแก้ว / หมดเวลา → ปิด
   └─ ไม่ผ่าน → REMOVE CUP + OLED "No water: not safe | checking | lid open"
```

- ใครสั่งเก็บตัวอย่าง: cloudTask (core 0) ตัดสินว่า "ถึงเวลา" (boot / periodic / lid_closed / retry) แล้วตั้งคำขอใน `sh` → loop เก็บตัวอย่างเมื่อพร้อม → ส่งค่ากลับทาง `checkQueue` → cloudTask ยิง HTTPS → เก็บผลใน `sh` · ทีละ 1 รอบเท่านั้น
- ตัวอย่างล้มเหลว (ไม่มีค่า Node1 ใหม่หลังปิด servo) → ไม่ยิง cloud · retry ใน 60 วิ · cloud ล่ม → เก็บผลเป็น "กฎในเครื่อง" (OLED `AI OFF`) แล้ว retry ใน 60 วิ
- **ฝา:** เปิด < 2 วิ = ฝาเด้ง ไม่ทำอะไร · เปิดครบ 2 วิ → **ล้างผลตัวอย่างล่าสุดทันที** (วางแก้วไม่ได้น้ำ "lid open") · ถ้ากำลัง SAMPLING/CHECKING ผลรอบนั้นถูกทิ้ง · เปิดค้างครบ 60 วิ → ตรวจ trigger `lid_open` 1 ครั้ง (บันทึก/แจ้งเตือนเท่านั้น ไม่ทำให้จ่ายน้ำได้) · ปิดฝา → เก็บตัวอย่าง+ตรวจใหม่ (`lid_closed`) ทุกครั้ง ไม่มี cooldown — ถ้ามีรอบค้างอยู่ จะตั้ง `lidDirty` แล้วทำอีก 1 รอบหลังรอบนั้นจบ
- **`delta` ปิดแล้ว** (`#if 0`): ห้องวัดแห้งระหว่างตัวอย่าง ค่า TDS สดตอนนั้นคืออากาศ/น้ำค้าง การเปลี่ยนแปลงไม่มีความหมาย · `d_tds`/`d_turb` ยังส่ง = ตัวอย่างนี้เทียบกับตัวอย่างก่อน
- **`cup` ไม่ยิง /api/check แล้ว**: วางแก้วตัดสินจากผลตัวอย่างล่าสุดทันที (ไม่ต้องรอ network)
- Serial ที่ควรเห็น: `[SAMPLE] requested trigger=…` → `SAMPLING (…)` → `SAMPLE tds=… -> CHECKING` → `[CHECK] trigger=… -> HTTP 200 safe ai` → `CHECK done -> water OK (SAFE)` · ฝา: `[LID] open` → `[LID] open >= 2 s -> last result cleared` → `[LID] open too long: 60s` → `[LID] closed after …s -> sample + check`
- ⚠️ Node1 ต้องส่งค่าอย่างน้อย 1 ครั้งภายใน 6 วิหลังปิด servo ไม่งั้นตัวอย่างล้มเหลวทุกครั้ง

## 14. Troubleshooting

| อาการ | แก้ |
|---|---|
| อัปโหลดไม่ได้ `/dev/ttyUSB0` … `Input/output error` | ปิด Serial Monitor → **ถอดสายแดง (ไฟ) ของ servo** → ถอด-เสียบสาย USB ใหม่ → ลองอีกครั้ง · Linux: ถ้ามี `brltty` ให้ `sudo apt remove brltty` |
| DevKit V1 ค้างที่ `Connecting....` | กดปุ่ม **BOOT** ค้างจนเริ่มเขียน |
| S3 ไม่ขึ้นพอร์ต / Serial เงียบ | เสียบที่ช่อง **COM** · `USB CDC On Boot = Disabled` · Baud 115200 |
| ESP-NOW ไม่เข้า Gateway | `GATEWAY_MAC` ผิด · channel ไม่ตรง (Node ต้องเห็น `Hotspot channel = N` เท่ากับ Gateway) · `WIFI_SSID` สะกดไม่ตรง · hotspot เป็น 5 GHz · ข้อความไม่ใช่ 40 byte/v2 (`[STATS] rejected` เพิ่ม) |
| Gateway `[POST] … HTTP 401` | `DEVICE_TOKEN` ใน `secrets.h` ไม่ตรงกับบน Vercel |
| Gateway `[POST] … HTTP 400` | field/ช่วงค่าผิดสัญญา — ดูข้อความ error ที่พิมพ์ตามมา |
| `[POST] … HTTP -1` / TLS error | Wi-Fi หลุด / hotspot ไม่มีเน็ต / `ca_cert.h` ไม่ตรงกับ certificate ของ server |
| ADC อ่านได้ไม่เป็น 0 ทั้งที่ไม่มีสัญญาณ (ADC floor) | ADC ของ ESP32 มีค่าพื้น (DevKit ของทีมต่อขาลง GND ยังอ่านได้ ~142 mV) — **S3 ต้องวัดเอง**: ต่อขา ADC ลง GND แล้วดูค่า ตั้งเป็นเกณฑ์ "ต่ำกว่านี้ = 0" · ใช้ `analogReadMilliVolts()` (มี calibration) |
| ค่าแกว่ง | ใช้ median หลายค่า · สายสัญญาณสั้น · GND ร่วมกัน |

## 15. กติกาทีม

- ทุกคน**ต้องอธิบายโค้ดส่วนของตัวเองได้**ตอน Q&A (ใช้ AI ช่วยได้ แต่ต้องเข้าใจทุกบรรทัด)
- ไม่แน่ใจเรื่องสัญญาร่วม (§9) → **ถามเจ้าของ Gateway/Backend ก่อน** อย่าเดา
- เปลี่ยนขา/สายไฟ → อัปเดตตาราง §3 ใน PR/commit เดียวกัน

## 16. Security

- Board → cloud เป็น **HTTPS เท่านั้น** · Gateway ตรวจ certificate ของ server ด้วย root CA ใน `ca_cert.h` (ไม่ใช้ `setInsecure()`)
- Gateway ยืนยันตัวด้วย `Authorization: Bearer <DEVICE_TOKEN>` · server เทียบแบบ constant-time และ validate ทุก field ก่อนบันทึก
- Supabase secret key อยู่ฝั่ง server (Vercel env) เท่านั้น · เบราว์เซอร์ใช้ publishable key ซึ่ง**อ่านได้อย่างเดียว**ผ่าน Row Level Security
- OpenRouter API key (`OPENROUTER_API_KEY`) อยู่ใน Vercel env (`GEMINI_API_KEY` / `GEMINI_MODEL` ไม่ใช้แล้ว ลบได้) · ไม่ log key และไม่ส่ง error ของ AI กลับไปที่บอร์ด
- **โควตารุ่น `:free` ของ OpenRouter (ต่อบัญชี นับรวมทุกการเรียก รวมการทดสอบ):** 50 ครั้ง/วัน · เคยซื้อเครดิต ≥ 10 → 1000 ครั้ง/วัน · รีเซ็ต 00:00 UTC (07:00 ไทย) · เกินโควตา → HTTP 429 → ข้ามไป `stealth/tinsel-alpha` (ไม่ใช้โควตานี้ แต่ช้า) ไม่ทันก็ `rule_only` (กฎในโค้ดยังเตือนครบ) · `openrouter/free` ก็ใช้โควตานี้ · `DEMO_MODE` ตรวจทุก 2 นาที ≈ 720 ครั้ง/วัน **เกิน 50** · เช็คที่ใช้ไปแล้ว: `GET https://openrouter.ai/api/v1/key` → `free_model_daily_requests`
- ไม่ commit secret: `.env*`, `firmware/**/secrets.h` อยู่ใน `.gitignore` — commit ได้แค่ `secrets.example.h` / `.env.example`
- แผนต่อไป: HMAC + กัน replay บนข้อความ ESP-NOW (ใช้ `boot_id`, `seq`, `hmac[8]` ที่จองไว้)

## 17. อ้างอิง + การใช้ AI

**Library / แพลตฟอร์ม**
- [Arduino-ESP32 core](https://github.com/espressif/arduino-esp32) (Espressif) — WiFi, ESP-NOW, HTTPClient, WiFiClientSecure
- [ESP32Servo](https://github.com/madhephaestus/ESP32Servo) · [OneWire](https://github.com/PaulStoffregen/OneWire) · [DallasTemperature](https://github.com/milesburton/Arduino-Temperature-Control-Library) · [Adafruit SSD1306](https://github.com/adafruit/Adafruit_SSD1306) / [GFX](https://github.com/adafruit/Adafruit-GFX-Library) · [BH1750](https://github.com/claws/BH1750)
- [DFRobot Gravity TDS (SEN0244) wiki](https://wiki.dfrobot.com/Gravity__Analog_TDS_Sensor___Meter_For_Arduino_SKU__SEN0244) — สูตรแปลง TDS
- [Next.js](https://nextjs.org) · [Supabase](https://supabase.com) (`@supabase/supabase-js`) · [Vercel](https://vercel.com)
- [OpenRouter API](https://openrouter.ai/docs/api-reference/chat-completion) (REST Chat Completions, `response_format: json_object`)
- [LINE Messaging API](https://developers.line.biz/en/docs/messaging-api/)

**การใช้ AI tool (ประกาศตามข้อกำหนดวิชา)**
- **Claude / Claude Code (Anthropic)** — ช่วยออกแบบระบบ, เขียนและรีวิวโค้ด (firmware, API, dashboard), เอกสาร · ทุกคนตรวจและทำความเข้าใจโค้ดของตัวเองก่อน commit · รายละเอียดอยู่ในรายงาน
- **OpenRouter (nvidia/nemotron-3.5-super-vl:free + รุ่นสำรอง)** — เป็น**ส่วนหนึ่งของระบบ**: `/api/check` ใช้ AI ประเมินคุณภาพน้ำร่วมกับกฎตายตัว
