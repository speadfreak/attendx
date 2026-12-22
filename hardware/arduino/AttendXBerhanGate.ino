/*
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
