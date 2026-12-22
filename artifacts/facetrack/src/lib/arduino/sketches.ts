/**
 * AttendX Gate Controller Studio — compilable Arduino sketches (Uno, 9600 8N1)
 * for the Phase 7 gate hardware. Each source carries its wiring table and the
 * exact arduino-cli compile line. The studio's compiler pipeline (server-side
 * arduino-cli or a local bridge) produces the .hex; the flasher burns it.
 */

export interface SketchCommand {
  /** Exact line the Control Terminal sends (newline appended). */
  cmd: string;
  /** Button label. */
  label: string;
  /** Optional tooltip explaining the command. */
  hint?: string;
}

export interface GateSketch {
  id: string;
  name: string;
  description: string;
  /** Suggested .ino basename when downloading from the studio. */
  filename: string;
  source: string;
  /** Serial commands this firmware understands — rendered as terminal macros. */
  commands?: SketchCommand[];
}

/**
 * Shared reset-cause diagnostics, spliced into EVERY embedded sketch (and
 * mirrored in hardware/arduino/*.ino): MCUSR is captured in the .init3
 * section — which runs BEFORE the Arduino core's init() and before setup(),
 * so no core can wipe the flags first — mirrored into a .noinit variable
 * the C runtime never clears, then cleared immediately per the ATmega328P
 * datasheet's watchdog-safe disable sequence. emitBootLine() must be the
 * VERY FIRST serial write after every reset: it turns the connect/disconnect
 * cycling seen in chrome://device-log into a concrete diagnosis (PORF clean
 * power-on, EXTRF external reset / USB re-enumeration, BORF brown-out =
 * power or wiring problem, WDRF watchdog). The Arduino Lab parses this line
 * and surfaces the cause directly on the page.
 */
const RESET_CAUSE_SNIPPET = String.raw`// ---- reset-cause diagnostics --------------------------------------------
// MCUSR capture: .init3 (pre-core) snapshot -> .noinit mirror -> immediate
// clear, per the ATmega328P datasheet watchdog-safe disable sequence.
// Boot line emitted by setup() as the FIRST serial write after every reset:
//   {"event":"boot","reset_cause":"PORF","mcusr":1,"fw":"<sketch>-1.1"}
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
  Serial.print(atxMcusrMirror);
  Serial.print(F(",\"fw\":\""));
  Serial.print(fw);
  Serial.println(F("\"}"));
}
`;

// String.raw keeps the C++ escape sequences (\", \n) byte-exact inside this
// TypeScript template literal.
const GATE_GEOFENCE_SOURCE = String.raw`// ============================================================================
// AttendX Gate Geofence Controller — Phase 7
// ============================================================================
// Target  : Arduino Uno / Nano (ATmega328P) @ 16 MHz
// Compile : arduino-cli compile --fqbn arduino:avr:uno
//
// Wiring (all 5 V logic, shared GND):
//   HC-SR04 ultrasonic   TRIG -> D7     ECHO -> D8     VCC -> 5V    GND -> GND
//   TSOP31238 IR         OUT  -> D2 (INT0, active LOW on 38 kHz bursts)
//                        VCC -> 5V (100 nF decoupling across VCC/GND), GND -> GND
//   Piezo buzzer         +    -> D5     - -> GND
//   Status LED           built-in D13
//
// Serial 9600 8N1 — machine lines the AttendX Gate Controller Studio (browser,
// over Web Serial) parses and batch-POSTs to /api/gate/sensor-events:
//   ATX1,{"gate":"MAIN","sensor":"ultrasonic","count":1,"ts":<millis>}
//   ATX1,{"gate":"MAIN","sensor":"ir_beam","code":"0xXXXXXXXX","count":1,"ts":<millis>}
// ts is millis() uptime; the Studio converts it to wall-clock on ingest.
//
// Serial command channel (the Studio's Control Terminal sends these, one per
// line, and every reply is an ATX1,{...} machine line):
//   PING                 -> {"type":"ack","pong":1}
//   STATUS               -> {"type":"status","distCm":..,"personCount":..}
//   DIST                 -> {"type":"ack","distCm":..}   one immediate read
//   BEEP [ms]            -> {"type":"ack","beepMs":..}   1..2000 ms blip
//   LED ON|OFF|BLINK     -> {"type":"ack","led":0|1}
//   THRESH <cm>          -> {"type":"ack","thresholdCm":..}  5..400 cm
//   COUNT RESET          -> {"type":"ack","personCount":0}
//   anything else        -> {"type":"error","error":"unknown cmd"}
//
// Loop design: fully non-blocking against loop() via millis() scheduling. The
// only bounded blocking call is pulseIn(..., 25000 us) inside the scheduled
// ultrasonic sweep (max 25 ms), so IR events never starve. The IR beam uses a
// 400 ms debounce, the ultrasonic beam-crossing uses the same window.
// ============================================================================

#include <Arduino.h>

${RESET_CAUSE_SNIPPET}
// ---- pins ------------------------------------------------------------
const uint8_t PIN_TRIG = 7;
const uint8_t PIN_ECHO = 8;
const uint8_t PIN_IR   = 2;   // TSOP31238 -> INT0
const uint8_t PIN_BUZZ = 5;

// ---- tuning ----------------------------------------------------------
const unsigned long PING_INTERVAL_MS  = 60;     // HC-SR04 cycle >= 60 ms
const unsigned long ECHO_TIMEOUT_US   = 25000;  // ~4.3 m max range
const unsigned long EVENT_DEBOUNCE_MS = 400;    // shared 400 ms debounce
const uint16_t PERSON_DISTANCE_CM     = 120;    // beam-crossing threshold

// ---- IR (NEC) decoding on INT0, falling edges -------------------------
// TSOP31238 idles HIGH and pulls LOW during 38 kHz bursts. NEC frames are a
// 9 ms AGC burst + 4.5 ms space, then 32 bits: '0' = 560 us burst + 560 us
// space, '1' = 560 us burst + 1680 us space. Measuring falling-edge to
// falling-edge: header delta ~13.6 ms, '0' ~1.12 ms, '1' ~2.25 ms. NEC repeat
// frames (~11.8 ms delta) reset the decoder and emit nothing.
volatile uint32_t irLastEdgeUs = 0;
volatile uint8_t  irBitCount   = 0;
volatile uint32_t irShift      = 0;
volatile bool     irHaveCode   = false;
volatile uint32_t irCode       = 0;

void irIsr() {
  const uint32_t now = micros();
  const uint32_t delta = now - irLastEdgeUs;
  irLastEdgeUs = now;
  if (delta > 9000UL) {                              // header (AGC + space)
    irBitCount = 0;
    irShift = 0;
  } else if (delta > 2000UL && delta < 3000UL) {     // '1' (~2.25 ms)
    irShift = (irShift << 1) | 1UL;
    irBitCount++;
  } else if (delta > 800UL && delta < 1600UL) {      // '0' (~1.12 ms)
    irShift <<= 1;
    irBitCount++;
  } else {                                           // glitch — resync
    irBitCount = 0;
  }
  if (irBitCount == 32) {
    irCode = irShift;
    irHaveCode = true;
    irBitCount = 0;
  }
}

// ---- state -------------------------------------------------------------
bool          objPresent        = false;
unsigned long lastPingMs        = 0;
unsigned long lastUltrasonicMs  = 0;
unsigned long lastIrMs          = 0;
unsigned long buzzUntilMs       = 0;
uint32_t      personCount       = 0;

// ---- serial command channel (Control Terminal) -------------------------
char     cmdBuf[64];
uint8_t  cmdLen      = 0;
uint16_t thresholdCm = PERSON_DISTANCE_CM;

void printAck(const __FlashStringHelper* key, unsigned long value) {
  Serial.print(F("ATX1,{\"type\":\"ack\",\""));
  Serial.print(key);
  Serial.print(F("\":"));
  Serial.print(value);
  Serial.print(F(",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

void emitStatus() {
  const unsigned long dur = pulseIn(PIN_ECHO, HIGH, ECHO_TIMEOUT_US);
  const uint16_t cm = (dur == 0) ? 0xFFFF : (uint16_t)(dur / 58UL);
  Serial.print(F("ATX1,{\"type\":\"status\",\"distCm\":"));
  Serial.print(cm);
  Serial.print(F(",\"personCount\":"));
  Serial.print(personCount);
  Serial.print(F(",\"thresholdCm\":"));
  Serial.print(thresholdCm);
  Serial.print(F(",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

// strtok() tokenizes cmdBuf in place; all replies are ATX1 machine lines.
void handleCommand(char* line) {
  char* tok = strtok(line, " ");
  if (tok == NULL) return;
  if (strcasecmp(tok, "PING") == 0) {
    printAck(F("pong"), 1UL);
  } else if (strcasecmp(tok, "STATUS") == 0) {
    emitStatus();
  } else if (strcasecmp(tok, "DIST") == 0) {
    const unsigned long dur = pulseIn(PIN_ECHO, HIGH, ECHO_TIMEOUT_US);
    printAck(F("distCm"), dur == 0 ? 0xFFFFUL : dur / 58UL);
  } else if (strcasecmp(tok, "BEEP") == 0) {
    char* arg = strtok(NULL, " ");
    unsigned long ms = (arg != NULL) ? strtoul(arg, NULL, 10) : 120UL;
    if (ms == 0) ms = 120;
    if (ms > 2000) ms = 2000;
    tone(PIN_BUZZ, 2400);
    buzzUntilMs = millis() + ms;
    digitalWrite(LED_BUILTIN, HIGH);
    printAck(F("beepMs"), ms);
  } else if (strcasecmp(tok, "LED") == 0) {
    char* arg = strtok(NULL, " ");
    if (arg != NULL && strcasecmp(arg, "BLINK") == 0) {
      for (uint8_t i = 0; i < 3; i++) {
        digitalWrite(LED_BUILTIN, HIGH);
        delay(120);
        digitalWrite(LED_BUILTIN, LOW);
        delay(120);
      }
      printAck(F("led"), 0UL);
    } else {
      const bool on = (arg != NULL && strcasecmp(arg, "ON") == 0);
      digitalWrite(LED_BUILTIN, on ? HIGH : LOW);
      printAck(F("led"), on ? 1UL : 0UL);
    }
  } else if (strcasecmp(tok, "THRESH") == 0) {
    char* arg = strtok(NULL, " ");
    if (arg != NULL) {
      const long v = strtol(arg, NULL, 10);
      if (v >= 5 && v <= 400) thresholdCm = (uint16_t)v;
    }
    printAck(F("thresholdCm"), thresholdCm);
  } else if (strcasecmp(tok, "COUNT") == 0) {
    char* arg = strtok(NULL, " ");
    if (arg != NULL && strcasecmp(arg, "RESET") == 0) personCount = 0;
    printAck(F("personCount"), personCount);
  } else {
    Serial.print(F("ATX1,{\"type\":\"error\",\"error\":\"unknown cmd\",\"ts\":"));
    Serial.print(millis());
    Serial.println(F("}"));
  }
}

uint16_t readDistanceCm() {
  digitalWrite(PIN_TRIG, LOW);
  delayMicroseconds(4);
  digitalWrite(PIN_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_TRIG, LOW);
  const unsigned long dur = pulseIn(PIN_ECHO, HIGH, ECHO_TIMEOUT_US);
  if (dur == 0) return 0xFFFF;              // no echo this sweep
  return (uint16_t)(dur / 58UL);            // microseconds -> centimeters
}

void emitEvent(const __FlashStringHelper* sensor, uint32_t count, const char* code) {
  Serial.print(F("ATX1,{\"gate\":\"MAIN\",\"sensor\":\""));
  Serial.print(sensor);
  Serial.print(F("\","));
  if (code != NULL) {
    Serial.print(F("\"code\":\""));
    Serial.print(code);
    Serial.print(F("\","));
  }
  Serial.print(F("\"count\":"));
  Serial.print(count);
  Serial.print(F(",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

void setup() {
  pinMode(PIN_TRIG, OUTPUT);
  pinMode(PIN_ECHO, INPUT);
  pinMode(PIN_BUZZ, OUTPUT);
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(PIN_TRIG, LOW);
  digitalWrite(PIN_BUZZ, LOW);
  Serial.begin(9600);
  emitBootLine("gate-geofence-1.1");   // FIRST serial write: reset-cause evidence
  attachInterrupt(digitalPinToInterrupt(PIN_IR), irIsr, FALLING);
}

void loop() {
  const unsigned long now = millis();

  // Serial command channel — char-at-a-time, bounded buffer, zero String.
  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      cmdBuf[cmdLen] = '\0';
      if (cmdLen > 0) {
        handleCommand(cmdBuf);
        cmdLen = 0;
      }
      continue;
    }
    if (cmdLen < sizeof(cmdBuf) - 1) {
      cmdBuf[cmdLen++] = c;
    } else {
      cmdLen = 0;   // overflow — drop the buffer, resync on next newline
    }
  }

  // Non-blocking buzzer window.
  if (buzzUntilMs != 0 && now >= buzzUntilMs) {
    noTone(PIN_BUZZ);
    buzzUntilMs = 0;
    digitalWrite(LED_BUILTIN, LOW);
  }

  // Ultrasonic sweep, millis()-scheduled; one event per beam crossing.
  if (now - lastPingMs >= PING_INTERVAL_MS) {
    lastPingMs = now;
    const uint16_t cm = readDistanceCm();
    const bool present = (cm != 0xFFFF && cm <= thresholdCm);
    if (present && !objPresent && (now - lastUltrasonicMs >= EVENT_DEBOUNCE_MS)) {
      personCount++;
      lastUltrasonicMs = now;
      emitEvent(F("ultrasonic"), personCount, NULL);
      tone(PIN_BUZZ, 2400);
      buzzUntilMs = now + 90;
      digitalWrite(LED_BUILTIN, HIGH);
    }
    objPresent = present;
  }

  // IR beam events, flagged from the ISR, debounced 400 ms.
  if (irHaveCode) {
    noInterrupts();
    const uint32_t code = irCode;
    irHaveCode = false;
    interrupts();
    if (now - lastIrMs >= EVENT_DEBOUNCE_MS) {
      lastIrMs = now;
      char codeBuf[16];
      snprintf(codeBuf, sizeof(codeBuf), "0x%08lX", (unsigned long)code);
      emitEvent(F("ir_beam"), 1, codeBuf);
      tone(PIN_BUZZ, 1800);
      buzzUntilMs = now + 60;
      digitalWrite(LED_BUILTIN, HIGH);
    }
  }
}
`;

const IR_NODE_SOURCE = String.raw`// ============================================================================
// AttendX IR Receiver Node — NEC remote-code decoder
// ============================================================================
// Target  : Arduino Uno (ATmega328P) @ 16 MHz
// Compile : arduino-cli compile --fqbn arduino:avr:uno
//
// Wiring (5 V logic, shared GND):
//   TSOP31238 IR   OUT -> D2 (INT0)   VCC -> 5V (100 nF across VCC/GND)   GND -> GND
//   Piezo buzzer   +  -> D5          -  -> GND
//
// Serial 9600 8N1. Decodes NEC infrared remote codes (TV remotes work out of
// the box) and prints one line per accepted code, debounced to 400 ms:
//   ATX1,{"gate":"MAIN","sensor":"ir_beam","code":"0xXXXXXXXX","ts":<millis>}
// with a short confirmation beep. NEC repeat frames (holding a button down)
// are deliberately ignored — one beep per distinct press.
// ============================================================================

#include <Arduino.h>

${RESET_CAUSE_SNIPPET}
const uint8_t PIN_IR   = 2;   // TSOP31238 -> INT0, active LOW on bursts
const uint8_t PIN_BUZZ = 5;
const unsigned long CODE_DEBOUNCE_MS = 400;

// ---- NEC decode on INT0, falling edges ---------------------------------
// Header: 9 ms AGC burst + 4.5 ms space (~13.6 ms falling-to-falling).
// Bits:   '0' ~1.12 ms, '1' ~2.25 ms. Repeat frame ~11.8 ms -> ignored.
volatile uint32_t irLastEdgeUs = 0;
volatile uint8_t  irBitCount   = 0;
volatile uint32_t irShift      = 0;
volatile bool     irHaveCode   = false;
volatile uint32_t irCode       = 0;

void irIsr() {
  const uint32_t now = micros();
  const uint32_t delta = now - irLastEdgeUs;
  irLastEdgeUs = now;
  if (delta > 9000UL) {                              // header (also kills repeats)
    irBitCount = 0;
    irShift = 0;
  } else if (delta > 2000UL && delta < 3000UL) {     // '1'
    irShift = (irShift << 1) | 1UL;
    irBitCount++;
  } else if (delta > 800UL && delta < 1600UL) {      // '0'
    irShift <<= 1;
    irBitCount++;
  } else {
    irBitCount = 0;                                  // glitch — resync
  }
  if (irBitCount == 32) {
    irCode = irShift;
    irHaveCode = true;
    irBitCount = 0;
  }
}

unsigned long buzzUntilMs = 0;
unsigned long lastCodeMs  = 0;

void setup() {
  pinMode(PIN_BUZZ, OUTPUT);
  digitalWrite(PIN_BUZZ, LOW);
  Serial.begin(9600);
  emitBootLine("ir-receiver-node-1.1");   // FIRST serial write: reset-cause evidence
  attachInterrupt(digitalPinToInterrupt(PIN_IR), irIsr, FALLING);
}

void loop() {
  const unsigned long now = millis();

  if (buzzUntilMs != 0 && now >= buzzUntilMs) {
    noTone(PIN_BUZZ);
    buzzUntilMs = 0;
  }

  if (irHaveCode) {
    noInterrupts();
    const uint32_t code = irCode;
    irHaveCode = false;
    interrupts();

    if (now - lastCodeMs >= CODE_DEBOUNCE_MS) {
      lastCodeMs = now;
      char codeBuf[16];
      snprintf(codeBuf, sizeof(codeBuf), "0x%08lX", (unsigned long)code);
      Serial.print(F("ATX1,{\"gate\":\"MAIN\",\"sensor\":\"ir_beam\",\"code\":\""));
      Serial.print(codeBuf);
      Serial.print(F("\",\"ts\":"));
      Serial.print(millis());
      Serial.println(F("}"));
      tone(PIN_BUZZ, 2000);
      buzzUntilMs = now + 70;
    }
  }
}
`;

const FAILSAFE_RELAY_SOURCE = String.raw`// ============================================================================
// AttendX Gate Failsafe Relay — serial JSON gate control
// ============================================================================
// Target  : Arduino Uno (ATmega328P) @ 16 MHz
// Compile : arduino-cli compile --fqbn arduino:avr:uno
//
// Wiring (5 V logic, shared GND):
//   Relay module  IN -> D12    VCC -> 5V    GND -> GND
//   (RELAY_ACTIVE_HIGH below matches typical "HIGH = closed contact" boards;
//    for active-LOW modules flip the constant.)
//
// Serial 9600 8N1. Accepts one JSON object per line:
//   {"cmd":"open"}   or   {"cmd":"close"}
// The parser is char-at-a-time with a bounded 64-byte buffer and zero String
// objects, so it is safe to feed over SoftwareSerial (or long bursts) without
// heap fragmentation. Emits a heartbeat every 5 s:
//   ATX1,{"gate":"MAIN","heartbeat":true,"relay":"open","ts":<millis>}
// and an ack line on every relay state change. Power-on default: closed.
// ============================================================================

#include <Arduino.h>

${RESET_CAUSE_SNIPPET}
const uint8_t PIN_RELAY = 12;
const bool RELAY_ACTIVE_HIGH = true;
const unsigned long HEARTBEAT_MS = 5000;
const uint8_t CMD_BUF_SIZE = 64;

char cmdBuf[CMD_BUF_SIZE];
uint8_t cmdLen = 0;
bool relayOpen = false;
unsigned long lastHeartbeatMs = 0;

void relayWrite(bool openState) {
  relayOpen = openState;
  const bool energize = RELAY_ACTIVE_HIGH ? openState : !openState;
  digitalWrite(PIN_RELAY, energize ? HIGH : LOW);
}

void emitJson(bool heartbeat) {
  Serial.print(F("ATX1,{\"gate\":\"MAIN\","));
  if (heartbeat) {
    Serial.print(F("\"heartbeat\":true,"));
  }
  Serial.print(F("\"relay\":\""));
  Serial.print(relayOpen ? F("open") : F("close"));
  Serial.print(F("\",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

// Minimal command matcher: find "cmd", then whichever of "open"/"close"
// appears first after it. No malloc, no String, no regex — SoftwareSerial-safe.
void handleCommand(const char* json) {
  const char* key = strstr(json, "\"cmd\"");
  if (key == NULL) return;
  const char* openMark = strstr(key, "\"open\"");
  const char* closeMark = strstr(key, "\"close\"");
  if (openMark != NULL && (closeMark == NULL || openMark < closeMark)) {
    relayWrite(true);
  } else if (closeMark != NULL) {
    relayWrite(false);
  } else {
    return;   // unknown cmd value — ignore silently
  }
  emitJson(false);   // ack with the new relay state
}

void setup() {
  pinMode(PIN_RELAY, OUTPUT);
  relayWrite(false);   // fail-safe default: gate closed
  Serial.begin(9600);
  emitBootLine("gate-failsafe-relay-1.1");   // FIRST serial write: reset-cause evidence
}

void loop() {
  const unsigned long now = millis();

  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      cmdBuf[cmdLen] = '\0';
      if (cmdLen > 0) {
        handleCommand(cmdBuf);
        cmdLen = 0;
      }
      continue;
    }
    if (cmdLen < CMD_BUF_SIZE - 1) {
      cmdBuf[cmdLen++] = c;
    } else {
      cmdLen = 0;   // overflow — drop the buffer, resync on next newline
    }
  }

  if (now - lastHeartbeatMs >= HEARTBEAT_MS) {
    lastHeartbeatMs = now;
    emitJson(true);
  }
}
`;

const SELF_TEST_SOURCE = String.raw`// ============================================================================
// AttendX Board Self-Test — flashing + terminal validation in 60 seconds
// ============================================================================
// Target  : Arduino Uno / Nano (ATmega328P) @ 16 MHz
// Compile : arduino-cli compile --fqbn arduino:avr:uno
//
// No sensors, no wiring — the point is to prove the whole pipeline:
//   1. the Studio flashes this hex over STK500v1, and
//   2. the Control Terminal talks to the running sketch.
// The LED breathes at 1 Hz and the sketch answers serial commands (9600 8N1):
//   PING              -> ATX1,{"type":"ack","pong":1,"ts":..}
//   LED ON|OFF        -> ATX1,{"type":"ack","led":0|1,"ts":..}
//   ECHO <text>       -> ATX1,{"type":"ack","echo":"<text>","ts":..}
//   anything else     -> ATX1,{"type":"error","error":"unknown cmd","ts":..}
// ============================================================================

#include <Arduino.h>

${RESET_CAUSE_SNIPPET}
const unsigned long BLINK_INTERVAL_MS = 500;
const uint8_t CMD_BUF_SIZE = 64;

char          cmdBuf[CMD_BUF_SIZE];
uint8_t       cmdLen          = 0;
bool          ledState        = false;
unsigned long lastBlinkMs     = 0;

void printAck(const __FlashStringHelper* key, const char* value) {
  Serial.print(F("ATX1,{\"type\":\"ack\",\""));
  Serial.print(key);
  Serial.print(F("\":\""));
  Serial.print(value);
  Serial.print(F("\",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

void handleCommand(char* line) {
  char* tok = strtok(line, " ");
  if (tok == NULL) return;
  if (strcasecmp(tok, "PING") == 0) {
    printAck(F("pong"), "1");
  } else if (strcasecmp(tok, "LED") == 0) {
    char* arg = strtok(NULL, " ");
    ledState = (arg != NULL && strcasecmp(arg, "ON") == 0);
    digitalWrite(LED_BUILTIN, ledState ? HIGH : LOW);
    lastBlinkMs = millis();   // pause the breathe while overridden
    printAck(F("led"), ledState ? "1" : "0");
  } else if (strcasecmp(tok, "ECHO") == 0) {
    const char* rest = tok + strlen(tok) + 1;
    printAck(F("echo"), rest[0] == '\0' ? "" : rest);
  } else {
    Serial.print(F("ATX1,{\"type\":\"error\",\"error\":\"unknown cmd\",\"ts\":"));
    Serial.print(millis());
    Serial.println(F("}"));
  }
}

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(9600);
  emitBootLine("board-self-test-1.1");   // FIRST serial write: reset-cause evidence
}

void loop() {
  const unsigned long now = millis();

  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      cmdBuf[cmdLen] = '\0';
      if (cmdLen > 0) {
        handleCommand(cmdBuf);
        cmdLen = 0;
      }
      continue;
    }
    if (cmdLen < CMD_BUF_SIZE - 1) {
      cmdBuf[cmdLen++] = c;
    } else {
      cmdLen = 0;
    }
  }

  if (now - lastBlinkMs >= BLINK_INTERVAL_MS) {
    lastBlinkMs = now;
    ledState = !ledState;
    digitalWrite(LED_BUILTIN, ledState ? HIGH : LOW);
  }
}
`;

const BERHAN_GATE_SOURCE = String.raw`/*
 * AttendX Berhan Gate (ብርሃን) — Phase 11 firmware for ONE Arduino Uno.
 * =====================================================================
 * Berhan is built for the hardware Joseph actually has: one Uno + one
 * Raspberry Pi. No ESP32, no cloud dependency at the gate.
 *
 *   Uno = REFLEX brain. Deterministic, non-blocking sensor state machine.
 *         It decides WHAT physically crossed, in which direction, and
 *         whether it looks like tailgating — in milliseconds, offline.
 *   Pi  = MEMORY brain. Camera face/QR identity, wall clock, hash-chained
 *         offline ledger (hardware/raspberry-pi/berhan-ledger.mjs) and
 *         exactly-once sync to AttendX when power/internet return.
 *
 * PROOF-OF-CROSSING (the core idea)
 *   Mount the HC-SR04 OUTSIDE the gate, looking across the approach zone.
 *   Stretch the IR break-beam across the threshold line, INSIDE that zone.
 *   The ORDER the two sensors fire is the direction proof:
 *     ultrasonic first, then IR   -> ENTRY  (outside -> inside)
 *     IR first, then ultrasonic   -> EXIT   (inside -> outside)
 *     one sensor only             -> SUSPECT (never guessed as attendance)
 *     IR breaks twice in one body -> TAILGATE alarm
 *     body parked in the zone     -> LOITER alarm
 *   A crossing is emitted only when the sequence completes. The Pi fuses
 *   it with face/QR identity + the school-calendar engine before any
 *   attendance row is committed.
 *
 * WIRING (5 V logic; Uno talks to the Pi ONLY over USB serial)
 *   HC-SR04 ultrasonic (approach zone, outside):
 *     VCC -> 5V   TRIG -> D7   ECHO -> D8   GND -> GND
 *   IR break-beam receiver (threshold line, inside):
 *     OUT -> D2   (HIGH = beam clear, LOW = beam broken)
 *     VCC -> 5V   GND -> GND
 *   Guard override button: D3 -> button -> GND (internal pull-up)
 *   Piezo buzzer:          D5 -> buzzer + ; buzzer - -> GND
 *   Green LED:             D6  -> 220 ohm -> LED -> GND  (confirmed)
 *   Red LED:               D9  -> 220 ohm -> LED -> GND  (suspect/alarm)
 *   Amber LED:             D10 -> 220 ohm -> LED -> GND  (offline/idle)
 *   Relay module IN:       D12 (optional gate actuator; default OFF,
 *                          never power a lock/fan from the Uno 5V pin)
 *   Onboard LED:           D13 heartbeat
 *   LDR (optional):        A0 with 10k divider to GND (darkness sensing)
 *   Battery sense (opt.):  A1 via divider, NEVER above 5V at the pin
 *   PIR (optional):        D4, set BERHAN_USE_PIR to 1 below
 *
 * SERIAL PROTOCOL (9600 baud, newline-terminated)
 *   out: ATX1,{"type":"berhan_crossing","boot":7,"seq":42,
 *              "direction":"entry","verdict":"confirmed","confidence":95,
 *              "order":"ultrasonic>ir_beam","dwellMs":640,"ts":123456}
 *   out: ATX1,{"type":"status",...}        reply to STATUS
 *   out: {"event":"boot","reset_cause":"PORF","mcusr":1,"fw":"berhan-1.0"}
 *        (first line after every reset — brown-out evidence, see below)
 *   in:  PING | STATUS | THRESH <cm> | MODE ENTRY|EXIT|AUTO
 *        ONLINE | OFFLINE            (Pi tells the gate if cloud is up)
 *        BEEP <ms> | RELAY OPEN|CLOSE | RELAY AUTO ON|OFF
 *        SIM ENTRY|EXIT|TAILGATE     (competition demo without sensors)
 *        COUNT RESET
 *
 * Compile: arduino-cli compile --fqbn arduino:avr:uno AttendXBerhanGate
 * No external libraries. Fits an Uno with room to spare.
 */

#include <EEPROM.h>
#include <avr/wdt.h>

#define BERHAN_USE_PIR 0   // set to 1 if a PIR module is wired to D4

// ---- reset-cause diagnostics (mirrors every AttendX sketch) --------------
uint8_t atxMcusrMirror __attribute__((section(".noinit")));
void atxCaptureMcusr(void) __attribute__((naked)) __attribute__((section(".init3"))) __attribute__((used));
void atxCaptureMcusr(void) {
  atxMcusrMirror = MCUSR;
  MCUSR = 0;
}
const char* atxResetCauseName() {
  if (atxMcusrMirror & _BV(WDRF)) return "WDRF";
  if (atxMcusrMirror & _BV(BORF)) return "BORF";
  if (atxMcusrMirror & _BV(EXTRF)) return "EXTRF";
  if (atxMcusrMirror & _BV(PORF)) return "PORF";
  return "UNKNOWN";
}

// ---- pins -----------------------------------------------------------------
const int PIN_IR = 2;
const int PIN_GUARD_BTN = 3;
const int PIN_PIR = 4;
const int PIN_BUZZER = 5;
const int PIN_LED_GREEN = 6;
const int PIN_TRIG = 7;
const int PIN_ECHO = 8;
const int PIN_LED_RED = 9;
const int PIN_LED_AMBER = 10;
const int PIN_RELAY = 12;
const int PIN_LED_BUILTIN = 13;
const int PIN_LDR = A0;
const int PIN_BATTERY = A1;

// ---- tunables -------------------------------------------------------------
int enterThresholdCm = 80;
const int HYSTERESIS_CM = 15;
const unsigned long SEQUENCE_WINDOW_MS = 2500;  // outer->inner must complete
const unsigned long LOITER_MS = 8000;
const unsigned long IR_STABLE_MS = 30;
const unsigned long TAILGATE_WINDOW_MS = 900;
const unsigned long RELAY_OPEN_MS = 3000;

// ---- identity / counters --------------------------------------------------
// bootId lives in EEPROM and increments once per boot (not per event), so
// EEPROM wear is negligible. event identity on the Pi is gate+device+boot+seq.
unsigned int bootId = 0;
unsigned long crossingSeq = 0;
unsigned long countEntry = 0;
unsigned long countExit = 0;
unsigned long countSuspect = 0;
unsigned long countTailgate = 0;

unsigned int loadBootId() {
  const int MAGIC_ADDR = 2;
  const uint8_t MAGIC = 0xB7;
  unsigned int stored = (unsigned int)EEPROM.read(0) | ((unsigned int)EEPROM.read(1) << 8);
  if (EEPROM.read(MAGIC_ADDR) != MAGIC) {
    stored = 0;
    EEPROM.update(MAGIC_ADDR, MAGIC);
  }
  stored = (unsigned int)(stored + 1);
  EEPROM.update(0, (uint8_t)(stored & 0xFF));
  EEPROM.update(1, (uint8_t)((stored >> 8) & 0xFF));
  return stored;
}

// ---- sensor state ---------------------------------------------------------
bool ultraOccupied = false;
unsigned long ultraSince = 0;
int ultraBelowStreak = 0;
int ultraAboveStreak = 0;
int lastDistanceCm = 999;
unsigned long lastPingAt = 0;

bool irBroken = false;
bool irRawBroken = false;
unsigned long irRawSince = 0;
unsigned long irSince = 0;

// ---- crossing state machine ----------------------------------------------
enum BerhanState { STATE_IDLE, STATE_OUTER_FIRST, STATE_INNER_FIRST };
BerhanState state = STATE_IDLE;
unsigned long stateSince = 0;
bool loiterReported = false;
unsigned long lastConfirmedAt = 0;
const char* lastDirection = "unknown";
bool irBrokeAgainArmed = false;

// guard button / mode
bool guardModeExit = false;      // MODE EXIT makes the button log exits
bool online = false;             // Pi sets ONLINE/OFFLINE; amber = offline
bool relayAuto = false;
unsigned long relayCloseAt = 0;
bool buttonWasDown = false;
unsigned long buttonDownAt = 0;

// ---- non-blocking buzzer + LED flashes ------------------------------------
unsigned long beepUntil = 0;
int beepRepeatsLeft = 0;
unsigned long beepRepeatMs = 0;
unsigned long nextBeepAt = 0;
unsigned long greenUntil = 0;
unsigned long redUntil = 0;
unsigned long lastBlinkAt = 0;
bool blinkState = false;

void startBeep(unsigned long ms, int repeats) {
  beepRepeatMs = ms;
  beepRepeatsLeft = repeats;
  nextBeepAt = millis();
}

void serviceBuzzer(unsigned long now) {
  if (beepUntil && now >= beepUntil) {
    digitalWrite(PIN_BUZZER, LOW);
    beepUntil = 0;
    nextBeepAt = now + 90;
  }
  if (!beepUntil && beepRepeatsLeft > 0 && now >= nextBeepAt) {
    digitalWrite(PIN_BUZZER, HIGH);
    beepUntil = now + beepRepeatMs;
    beepRepeatsLeft--;
  }
}

void emitCrossing(const char* direction, const char* verdict, int confidence,
                  const char* order, unsigned long dwellMs) {
  crossingSeq++;
  if (strcmp(verdict, "confirmed") == 0) {
    if (strcmp(direction, "entry") == 0) countEntry++; else if (strcmp(direction, "exit") == 0) countExit++;
    greenUntil = millis() + 700;
    startBeep(70, 1);
    if (relayAuto) {
      digitalWrite(PIN_RELAY, HIGH);
      relayCloseAt = millis() + RELAY_OPEN_MS;
    }
  } else if (strcmp(verdict, "tailgate") == 0) {
    countTailgate++;
    redUntil = millis() + 1200;
    startBeep(160, 3);
  } else if (strcmp(verdict, "guard_override") == 0) {
    greenUntil = millis() + 400;
    startBeep(70, 2);
  } else {
    countSuspect++;
    redUntil = millis() + 700;
    startBeep(120, 2);
  }
  Serial.print(F("ATX1,{\"type\":\"berhan_crossing\",\"boot\":"));
  Serial.print(bootId);
  Serial.print(F(",\"seq\":"));
  Serial.print(crossingSeq);
  Serial.print(F(",\"direction\":\""));
  Serial.print(direction);
  Serial.print(F("\",\"verdict\":\""));
  Serial.print(verdict);
  Serial.print(F("\",\"confidence\":"));
  Serial.print(confidence);
  Serial.print(F(",\"order\":\""));
  Serial.print(order);
  Serial.print(F("\",\"dwellMs\":"));
  Serial.print(dwellMs);
  Serial.print(F(",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

void emitStatus() {
  Serial.print(F("ATX1,{\"type\":\"status\",\"fw\":\"berhan-1.0\",\"boot\":"));
  Serial.print(bootId);
  Serial.print(F(",\"seq\":"));
  Serial.print(crossingSeq);
  Serial.print(F(",\"entry\":"));
  Serial.print(countEntry);
  Serial.print(F(",\"exit\":"));
  Serial.print(countExit);
  Serial.print(F(",\"suspect\":"));
  Serial.print(countSuspect);
  Serial.print(F(",\"tailgate\":"));
  Serial.print(countTailgate);
  Serial.print(F(",\"distCm\":"));
  Serial.print(lastDistanceCm);
  Serial.print(F(",\"thresholdCm\":"));
  Serial.print(enterThresholdCm);
  Serial.print(F(",\"irClear\":"));
  Serial.print(irBroken ? F("false") : F("true"));
  Serial.print(F(",\"ultraOccupied\":"));
  Serial.print(ultraOccupied ? F("true") : F("false"));
  Serial.print(F(",\"online\":"));
  Serial.print(online ? F("true") : F("false"));
  Serial.print(F(",\"light\":"));
  Serial.print(analogRead(PIN_LDR));
  Serial.print(F(",\"batteryRaw\":"));
  Serial.print(analogRead(PIN_BATTERY));
  Serial.print(F(",\"ts\":"));
  Serial.print(millis());
  Serial.println(F("}"));
}

unsigned long readDistanceCm() {
  digitalWrite(PIN_TRIG, LOW);
  delayMicroseconds(3);
  digitalWrite(PIN_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_TRIG, LOW);
  unsigned long duration = pulseIn(PIN_ECHO, HIGH, 25000UL);
  if (duration == 0) return 0;
  return duration / 58UL;
}

// Returns true on the rising edge of "approach zone occupied".
bool serviceUltrasonic(unsigned long now, bool& justCleared) {
  justCleared = false;
  if (now - lastPingAt < 50) return false;
  lastPingAt = now;
  unsigned long distance = readDistanceCm();
  if (distance > 0) lastDistanceCm = (int)distance;

  bool below = lastDistanceCm > 0 && lastDistanceCm < enterThresholdCm;
  bool above = lastDistanceCm == 0 || lastDistanceCm > enterThresholdCm + HYSTERESIS_CM;
#if BERHAN_USE_PIR
  if (digitalRead(PIN_PIR) == HIGH) below = true;
#endif
  if (below) { ultraBelowStreak++; ultraAboveStreak = 0; }
  else if (above) { ultraAboveStreak++; ultraBelowStreak = 0; }

  if (!ultraOccupied && ultraBelowStreak >= 2) {
    ultraOccupied = true;
    ultraSince = now;
    loiterReported = false;
    return true;
  }
  if (ultraOccupied && ultraAboveStreak >= 2) {
    ultraOccupied = false;
    justCleared = true;
  }
  return false;
}

// Returns true on the stable rising edge of "beam broken".
bool serviceIr(unsigned long now, bool& justCleared) {
  justCleared = false;
  bool rawBroken = digitalRead(PIN_IR) == LOW;
  if (rawBroken != irRawBroken) {
    irRawBroken = rawBroken;
    irRawSince = now;
    return false;
  }
  if (rawBroken != irBroken && now - irRawSince >= IR_STABLE_MS) {
    irBroken = rawBroken;
    if (irBroken) {
      irSince = now;
      return true;
    }
    justCleared = true;
  }
  return false;
}

void serviceCrossing(unsigned long now) {
  bool ultraCleared = false;
  bool irCleared = false;
  bool ultraEdge = serviceUltrasonic(now, ultraCleared);
  bool irEdge = serviceIr(now, irCleared);

  // Tailgate: beam breaks again almost immediately after a confirmed
  // crossing while the approach zone never emptied — a second body slipped
  // through on the first student's proof.
  if (irEdge && state == STATE_IDLE && ultraOccupied &&
      now - lastConfirmedAt <= TAILGATE_WINDOW_MS && irBrokeAgainArmed) {
    emitCrossing(lastDirection, "tailgate", 30, "ir_beam>ir_beam", now - lastConfirmedAt);
    irBrokeAgainArmed = false;
    return;
  }

  switch (state) {
    case STATE_IDLE:
      if (ultraEdge && !irBroken) {
        state = STATE_OUTER_FIRST;
        stateSince = now;
      } else if (irEdge && !ultraOccupied) {
        state = STATE_INNER_FIRST;
        stateSince = now;
      } else if (ultraEdge && irBroken) {
        state = STATE_INNER_FIRST;  // beam was already broken: exit-shaped
        stateSince = now;
      } else if (irEdge && ultraOccupied) {
        state = STATE_OUTER_FIRST;
        stateSince = now;
      }
      break;

    case STATE_OUTER_FIRST:  // entry-shaped: approach, then threshold
      if (irCleared && now - stateSince <= SEQUENCE_WINDOW_MS + LOITER_MS) {
        emitCrossing("entry", "confirmed", 95, "ultrasonic>ir_beam", now - stateSince);
        lastConfirmedAt = now;
        lastDirection = "entry";
        irBrokeAgainArmed = true;
        state = STATE_IDLE;
      } else if (!irBroken && ultraCleared) {
        // Approached and turned back, or ultrasonic-only ghost.
        if (now - stateSince > 350) {
          emitCrossing("unknown", "suspect", 45, "ultrasonic", now - stateSince);
        }
        state = STATE_IDLE;
      } else if (now - stateSince > SEQUENCE_WINDOW_MS && !irBroken && !ultraOccupied) {
        emitCrossing("unknown", "suspect", 40, "ultrasonic", now - stateSince);
        state = STATE_IDLE;
      }
      break;

    case STATE_INNER_FIRST:  // exit-shaped: threshold, then approach zone
      if (ultraCleared && now - stateSince <= SEQUENCE_WINDOW_MS + LOITER_MS) {
        emitCrossing("exit", "confirmed", 95, "ir_beam>ultrasonic", now - stateSince);
        lastConfirmedAt = now;
        lastDirection = "exit";
        irBrokeAgainArmed = true;
        state = STATE_IDLE;
      } else if (irCleared && !ultraOccupied && now - stateSince > SEQUENCE_WINDOW_MS) {
        emitCrossing("unknown", "suspect", 50, "ir_beam", now - stateSince);
        state = STATE_IDLE;
      }
      break;
  }

  // Loiter: a body parked in the gate is a safety event, not attendance.
  if (!loiterReported && ultraOccupied && now - ultraSince > LOITER_MS) {
    loiterReported = true;
    emitCrossing("unknown", "loiter", 60, "ultrasonic", now - ultraSince);
    state = STATE_IDLE;
  }
}

void serviceGuardButton(unsigned long now) {
  bool down = digitalRead(PIN_GUARD_BTN) == LOW;
  if (down && !buttonWasDown) buttonDownAt = now;
  if (!down && buttonWasDown && now - buttonDownAt >= 40 && now - buttonDownAt < 3000) {
    // The guard is the human proof when a sensor is blinded by sun/dust.
    // It is logged as an override forever — never silently upgraded.
    emitCrossing(guardModeExit ? "exit" : "entry", "guard_override", 70, "guard_button", now - buttonDownAt);
  }
  buttonWasDown = down;
}

void handleCommand(char* line) {
  // Trim trailing spaces.
  int len = strlen(line);
  while (len > 0 && (line[len - 1] == ' ' || line[len - 1] == '\t')) line[--len] = '\0';
  if (len == 0) return;

  if (strcmp(line, "PING") == 0) {
    Serial.print(F("ATX1,{\"type\":\"ack\",\"pong\":1,\"fw\":\"berhan-1.0\",\"boot\":"));
    Serial.print(bootId);
    Serial.print(F(",\"ts\":"));
    Serial.print(millis());
    Serial.println(F("}"));
  } else if (strcmp(line, "STATUS") == 0) {
    emitStatus();
  } else if (strncmp(line, "THRESH ", 7) == 0) {
    long value = atol(line + 7);
    if (value >= 20 && value <= 200) enterThresholdCm = (int)value;
    emitStatus();
  } else if (strcmp(line, "MODE ENTRY") == 0) {
    guardModeExit = false; emitStatus();
  } else if (strcmp(line, "MODE EXIT") == 0) {
    guardModeExit = true; emitStatus();
  } else if (strcmp(line, "MODE AUTO") == 0) {
    guardModeExit = false; emitStatus();
  } else if (strcmp(line, "ONLINE") == 0) {
    online = true;
  } else if (strcmp(line, "OFFLINE") == 0) {
    online = false;
  } else if (strncmp(line, "BEEP ", 5) == 0) {
    long ms = atol(line + 5);
    if (ms < 20) ms = 20;
    if (ms > 2000) ms = 2000;
    startBeep((unsigned long)ms, 1);
  } else if (strcmp(line, "RELAY OPEN") == 0) {
    digitalWrite(PIN_RELAY, HIGH);
    relayCloseAt = millis() + RELAY_OPEN_MS;
  } else if (strcmp(line, "RELAY CLOSE") == 0) {
    digitalWrite(PIN_RELAY, LOW);
    relayCloseAt = 0;
  } else if (strcmp(line, "RELAY AUTO ON") == 0) {
    relayAuto = true; emitStatus();
  } else if (strcmp(line, "RELAY AUTO OFF") == 0) {
    relayAuto = false; emitStatus();
  } else if (strcmp(line, "SIM ENTRY") == 0) {
    emitCrossing("entry", "confirmed", 95, "sim", 640);
    lastConfirmedAt = millis(); lastDirection = "entry"; irBrokeAgainArmed = true;
  } else if (strcmp(line, "SIM EXIT") == 0) {
    emitCrossing("exit", "confirmed", 95, "sim", 640);
    lastConfirmedAt = millis(); lastDirection = "exit"; irBrokeAgainArmed = true;
  } else if (strcmp(line, "SIM TAILGATE") == 0) {
    emitCrossing(lastDirection, "tailgate", 30, "sim", 300);
  } else if (strcmp(line, "COUNT RESET") == 0) {
    countEntry = countExit = countSuspect = countTailgate = 0;
    emitStatus();
  } else {
    Serial.print(F("ATX1,{\"type\":\"error\",\"error\":\"unknown cmd\",\"ts\":"));
    Serial.print(millis());
    Serial.println(F("}"));
  }
}

void setup() {
  pinMode(PIN_IR, INPUT);
  pinMode(PIN_GUARD_BTN, INPUT_PULLUP);
  pinMode(PIN_PIR, INPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_TRIG, OUTPUT);
  pinMode(PIN_ECHO, INPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_LED_AMBER, OUTPUT);
  pinMode(PIN_RELAY, OUTPUT);
  pinMode(PIN_LED_BUILTIN, OUTPUT);
  digitalWrite(PIN_RELAY, LOW);   // power-on default: gate actuator OFF
  digitalWrite(PIN_BUZZER, LOW);

  Serial.begin(9600);
  bootId = loadBootId();
  // First serial write after every reset: reset-cause evidence.
  Serial.print(F("{\"event\":\"boot\",\"reset_cause\":\""));
  Serial.print(atxResetCauseName());
  Serial.print(F("\",\"mcusr\":"));
  Serial.print(atxMcusrMirror);
  Serial.print(F(",\"fw\":\"berhan-1.0\",\"boot\":"));
  Serial.print(bootId);
  Serial.println(F("}"));

  wdt_enable(WDTO_2S);
  startBeep(60, 2);  // "Berhan is awake" — audible even with no screen
}

void loop() {
  wdt_reset();
  unsigned long now = millis();

  static char cmdBuf[48];
  static int cmdLen = 0;
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (cmdLen > 0) {
        cmdBuf[cmdLen] = '\0';
        handleCommand(cmdBuf);
        cmdLen = 0;
      }
    } else if (cmdLen < (int)sizeof(cmdBuf) - 1) {
      cmdBuf[cmdLen++] = c;
    } else {
      cmdLen = 0;  // overlong line: drop it, never overflow
    }
  }

  serviceCrossing(now);
  serviceGuardButton(now);
  serviceBuzzer(now);

  if (relayCloseAt && now >= relayCloseAt) {
    digitalWrite(PIN_RELAY, LOW);
    relayCloseAt = 0;
  }

  digitalWrite(PIN_LED_GREEN, now < greenUntil ? HIGH : LOW);
  digitalWrite(PIN_LED_RED, now < redUntil ? HIGH : LOW);
  // Amber tells the truth at a glance: lit = recording offline, dark = online.
  digitalWrite(PIN_LED_AMBER, online ? LOW : HIGH);

  if (now - lastBlinkAt >= 1200) {
    lastBlinkAt = now;
    blinkState = !blinkState;
    digitalWrite(PIN_LED_BUILTIN, blinkState ? HIGH : LOW);
  }
}
`;

export const SKETCHES: GateSketch[] = [
  {
    id: "berhan-gate",
    name: "Berhan Gate — Proof-of-Crossing (Phase 11)",
    description:
      "The blackout-proof gate for ONE Uno + ONE Pi: HC-SR04 approach zone (TRIG D7 / ECHO D8) OUTSIDE, IR break-beam (D2) on the threshold line INSIDE — sensor ORDER proves entry vs exit, a second beam break alarms as tailgating, guard button on D3, buzzer D5, green/red/amber LEDs D6/D9/D10, optional relay D12. Emits ATX1 berhan_crossing lines the Pi seals into its hash-chained offline ledger. SIM ENTRY demos it with zero wiring.",
    filename: "AttendXBerhanGate.ino",
    source: BERHAN_GATE_SOURCE,
    commands: [
      { cmd: "PING", label: "PING", hint: "Liveness check — answers with firmware + boot id" },
      { cmd: "STATUS", label: "STATUS", hint: "Counts, distance, light, battery, online state" },
      { cmd: "SIM ENTRY", label: "SIM ENTRY", hint: "Demo a confirmed entry with no sensors wired" },
      { cmd: "SIM EXIT", label: "SIM EXIT", hint: "Demo a confirmed exit" },
      { cmd: "SIM TAILGATE", label: "SIM TAILGATE", hint: "Demo the tailgate alarm pattern" },
      { cmd: "THRESH 80", label: "THRESH 80", hint: "Ultrasonic approach-zone threshold in cm (20-200)" },
      { cmd: "OFFLINE", label: "OFFLINE", hint: "Amber LED on — recording offline (Pi sets this automatically)" },
      { cmd: "ONLINE", label: "ONLINE", hint: "Amber LED off — cloud reachable" },
    ],
  },
  {
    id: "gate-geofence",
    name: "AttendX Gate Geofence Controller",
    description:
      "The full gate controller: HC-SR04 ultrasonic person counting (TRIG D7 / ECHO D8), TSOP31238 IR beam on D2 with interrupt decode and 400 ms debounce, piezo buzzer on D5, non-blocking millis() loop. Emits ATX1 ultrasonic + ir_beam event lines the studio ingests into /api/gate/sensor-events, and answers terminal commands (PING / STATUS / DIST / BEEP / LED / THRESH / COUNT RESET).",
    filename: "gate-geofence.ino",
    source: GATE_GEOFENCE_SOURCE,
    commands: [
      { cmd: "PING", label: "PING", hint: "Liveness check — the board answers an ATX1 ack" },
      { cmd: "STATUS", label: "STATUS", hint: "Distance, person count, threshold — also feeds the plotter" },
      { cmd: "DIST", label: "DIST", hint: "One immediate HC-SR04 reading" },
      { cmd: "BEEP 120", label: "BEEP", hint: "Buzzer blip (optional ms arg, max 2000)" },
      { cmd: "LED ON", label: "LED ON", hint: "Light the D13 status LED" },
      { cmd: "LED OFF", label: "LED OFF", hint: "Extinguish D13" },
      { cmd: "THRESH 120", label: "THRESH 120", hint: "Set the beam-crossing threshold in cm (5–400)" },
      { cmd: "COUNT RESET", label: "COUNT RESET", hint: "Zero the person counter" },
    ],
  },
  {
    id: "self-test",
    name: "Board Self-Test",
    description:
      "Zero wiring: blinks D13 at 1 Hz and answers PING / LED ON|OFF / ECHO over serial. Flash it first to prove the STK500v1 uploader and the Control Terminal end-to-end before touching real gate hardware.",
    filename: "board-self-test.ino",
    source: SELF_TEST_SOURCE,
    commands: [
      { cmd: "PING", label: "PING", hint: "Liveness check — ack with the board uptime" },
      { cmd: "LED ON", label: "LED ON", hint: "Force the D13 LED on (pauses the breathe)" },
      { cmd: "LED OFF", label: "LED OFF", hint: "Force the D13 LED off" },
      { cmd: "ECHO hello gate", label: "ECHO hello", hint: "Round-trip an arbitrary string back through ATX1 ack" },
    ],
  },
  {
    id: "ir-node",
    name: "IR Receiver Node",
    description:
      "Standalone NEC infrared decoder: TSOP31238 on D2 (INT0), prints ATX1 ir_beam lines with the decoded remote code, confirmation beep on D5. Point any NEC remote at it to fake a beam break.",
    filename: "ir-receiver-node.ino",
    source: IR_NODE_SOURCE,
    commands: [
      { cmd: "PING", label: "PING", hint: "Only meaningful if you add the handler — this sketch is receive-only" },
    ],
  },
  {
    id: "failsafe-relay",
    name: "Gate Failsafe Relay",
    description:
      'Gate actuator failsafe: relay on D12 driven by serial JSON {"cmd":"open"|"close"} with a SoftwareSerial-safe bounded parser and a 5 s ATX1 heartbeat carrying the relay state. Power-on default is closed.',
    filename: "gate-failsafe-relay.ino",
    source: FAILSAFE_RELAY_SOURCE,
    commands: [
      { cmd: '{"cmd":"open"}', label: "OPEN GATE", hint: "Energize the relay — the gate opens" },
      { cmd: '{"cmd":"close"}', label: "CLOSE GATE", hint: "De-energize the relay — the gate closes" },
    ],
  },
];

export const sketchById = (id: string): GateSketch | undefined => SKETCHES.find((s) => s.id === id);
