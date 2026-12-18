/*
 * AttendX — Fan Controller (Arduino Uno + DHT22 + relay-driven fan)
 * ============================================================================
 * Wiring: DHT22 data -> D2 · Relay IN -> D8 · Relay VCC -> 5V · GND -> GND
 * Serial 9600 8N1:
 *   in:  STATUS | MODE ON|OFF|AUTO
 *   out: {"tempC":24.3,"fanState":"off","mode":"AUTO"}
 *
 * POWER WARNING: the fan motor must NOT be powered from the Arduino's 5V pin
 * or the USB rail — motor inrush + stall current is the classic brownout
 * trigger (BORF reset loops). Power the fan from its own supply with a
 * flyback diode and shared ground. See hardware/ARDUINO-POWER-STABILITY.md.
 */

#include <DHT.h>

/* ── RESET-CAUSE DIAGNOSTICS ──────────────────────────────────────────────
 *
 * This board drives a FAN through a relay — exactly the kind of inductive,
 * current-hungry load that sags the 5V rail and brown-outs the MCU when it
 * is fed from the same USB supply. chrome://device-log showing the device
 * added then removed every few seconds is the symptom; this boot line is
 * the evidence. MCUSR is captured in .init3 (runs before the Arduino core
 * can wipe it), mirrored into .noinit, and cleared immediately per the
 * ATmega328P datasheet watchdog-safe sequence. The very first serial write
 * after every reset reports which flag was set:
 *   PORF = clean power-on   EXTRF = external/USB re-enumeration
 *   BORF = BROWN-OUT (power sag — check the fan wiring / supply)
 *   WDRF = watchdog reset
 *
 * Companion fuse audit: hardware/tools/read-uno-fuses.sh (BODLEVEL tells
 * you how close to the edge the supply runs).
 */
uint8_t atxMcusrMirror __attribute__((section(".noinit")));
void atxCaptureMcusr(void) __attribute__((naked)) __attribute__((section(".init3"))) __attribute__((used));
void atxCaptureMcusr(void) {
  atxMcusrMirror = MCUSR;
  MCUSR = 0;
}

const char* atxResetCauseName() {
  if (atxMcusrMirror & _BV(WDRF))  return "WDRF";
  if (atxMcusrMirror & _BV(BORF))  return "BORF";
  if (atxMcusrMirror & _BV(EXTRF)) return "EXTRF";
  if (atxMcusrMirror & _BV(PORF))  return "PORF";
  return "UNKNOWN";
}

void emitBootLine(const char* fw) {
  Serial.print(F("{\"event\":\"boot\",\"reset_cause\":\""));
  Serial.print(atxResetCauseName());
  Serial.print(F("\",\"mcusr\":"));
  Serial.print(atxMcusrMirror);              // decimal raw register snapshot
  Serial.print(F(",\"fw\":\""));
  Serial.print(fw);
  Serial.println(F("\"}"));
}

const uint8_t DHT_PIN = 2;
const uint8_t RELAY_PIN = 8;
const uint8_t DHT_TYPE = DHT22;
const bool RELAY_ACTIVE_LOW = true;
const float FAN_ON_C = 30.0;
const float FAN_OFF_C = 27.0;
const unsigned long SAMPLE_INTERVAL_MS = 2000;

DHT dht(DHT_PIN, DHT_TYPE);
String fanMode = "AUTO";
bool fanOn = false;
unsigned long lastSampleAt = 0;

void setFan(bool on) {
  fanOn = on;
  digitalWrite(RELAY_PIN, (on == RELAY_ACTIVE_LOW) ? LOW : HIGH);
}

void reportStatus() {
  float tempC = dht.readTemperature();
  if (isnan(tempC)) {
    // Sensor failure defaults to cooling rather than leaving the fan off.
    setFan(true);
    Serial.println("{\"tempC\":null,\"fanState\":\"on\",\"mode\":\"sensor-error\"}");
    return;
  }
  Serial.print("{\"tempC\":");
  Serial.print(tempC, 1);
  Serial.print(",\"fanState\":\"");
  Serial.print(fanOn ? "on" : "off");
  Serial.print("\",\"mode\":\"");
  Serial.print(fanMode);
  Serial.println("\"}");
}

void applyMode(const String& requested) {
  if (requested == "ON") {
    fanMode = "ON";
    setFan(true);
  } else if (requested == "OFF") {
    fanMode = "OFF";
    setFan(false);
  } else if (requested == "AUTO") {
    fanMode = "AUTO";
  }
  reportStatus();
}

void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  setFan(false);
  Serial.begin(9600);
  emitBootLine("fan-controller-1.1");  // FIRST serial write: reset-cause evidence
  dht.begin();
}

void loop() {
  if (Serial.available()) {
    String command = Serial.readStringUntil('\n');
    command.trim();
    command.toUpperCase();
    if (command == "STATUS") {
      reportStatus();
    } else if (command.startsWith("MODE ")) {
      applyMode(command.substring(5));
    }
  }

  unsigned long now = millis();
  if (now - lastSampleAt >= SAMPLE_INTERVAL_MS) {
    lastSampleAt = now;
    float tempC = dht.readTemperature();
    if (isnan(tempC)) {
      setFan(true);
    } else if (fanMode == "AUTO") {
      if (tempC >= FAN_ON_C) setFan(true);
      if (tempC <= FAN_OFF_C) setFan(false);
    }
  }
}
