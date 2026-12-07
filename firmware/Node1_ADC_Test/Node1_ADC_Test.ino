// GoGo Water — Node1 ADC test (ESP32-S3 N16R8) — run this BEFORE the real Node1 sketch
// Purpose:
//   1) Measure the ADC floor on THIS S3 board (the old ~142 mV came from a DevKit V1).
//   2) Compare turbidity readings: clear bottled water vs water + 2–3 drops of milk.
// Wiring:  TDS  A -> GPIO1   (+ -> 3V3, - -> GND)
//          TS-300B out -> GPIO2   (3V3 first; if no clear difference -> 5V + 10k/10k divider)
// Board: ESP32S3 Dev Module · Flash 16MB · PSRAM OPI · USB CDC On Boot = Disabled (COM port)
// Serial Monitor: 115200 baud
//
// What to record:
//   a) TDS probe connected but NOT in water         -> "TDS" column = floor (probe dry)
//   b) (optional) GPIO1 wired straight to GND       -> floor of the ADC itself
//   c) turbidity probe in clear water, then milky water -> compare "TURB" column
//      Never dip the turbidity probe above the green circuit-board strip.

const int TDS_PIN  = 1;     // ADC1_CH0
const int TURB_PIN = 2;     // ADC1_CH1
const int SAMPLES  = 30;

// Read SAMPLES values and return median; also report min/max so we can see the noise.
int readMedianMv(int pin, int *outMin, int *outMax) {
  int buf[SAMPLES];
  for (int i = 0; i < SAMPLES; i++) {
    buf[i] = analogReadMilliVolts(pin);
    delay(10);
  }
  // insertion sort
  for (int i = 1; i < SAMPLES; i++) {
    int v = buf[i], j = i - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
    buf[j + 1] = v;
  }
  *outMin = buf[0];
  *outMax = buf[SAMPLES - 1];
  return (buf[SAMPLES / 2 - 1] + buf[SAMPLES / 2]) / 2;   // even count -> mean of middle two
}

void setup() {
  Serial.begin(115200);
  delay(500);
  analogReadResolution(12);
  analogSetPinAttenuation(TDS_PIN,  ADC_11db);   // ~0–3.1 V range
  analogSetPinAttenuation(TURB_PIN, ADC_11db);
  Serial.println("Node1 ADC test — TDS=GPIO1, TURB=GPIO2 (median of 30, mV at the pin)");
}

void loop() {
  int tMin, tMax, uMin, uMax;
  int tds  = readMedianMv(TDS_PIN,  &tMin, &tMax);
  int turb = readMedianMv(TURB_PIN, &uMin, &uMax);
  Serial.printf("TDS = %4d mV (min %4d max %4d)   TURB = %4d mV (min %4d max %4d)\n",
                tds, tMin, tMax, turb, uMin, uMax);
  delay(1000);
}
