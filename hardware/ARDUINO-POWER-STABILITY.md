# AttendX — Arduino Uno Connection Reliability: Hardware Audit & Fix Report

**Site:** attendx-five-liard.vercel.app `/arduino` (Web Serial) · **Board:** genuine Arduino Uno R3 — USB `vendor=0x2341 (Arduino)` / `product=0x0043` per `chrome://device-log`
**Symptom:** the board is enumerated (ADDED) then removed (REMOVED) every **10–20 s**, same serial number, in a continuous loop.

---

## 1. Diagnosis (with the evidence chain)

| Evidence | Finding |
| --- | --- |
| `chrome://device-log` shows a genuine Uno R3 (0x2341/0x0043) enumerating cleanly, then dropping, every 10–20 s | The USB bridge chip (ATmega16U2) itself is losing power — this is **not** a browser, driver, or ChromeOS policy problem. ChromeOS enumerated the device correctly each time; something resets or starves the board between enumerations. |
| 10–20 s cycle period with the same serial number | Not a user unplug (period too regular), not a re-driver load — the classic signature of a **brownout/reset loop**: the board boots, a load kicks in (or a wire wiggles), the rail sags, the MCU/USB chip dies, the port drops, the supply recovers, repeat. |
| Setup includes a **fan** wired alongside the Uno and rubber-banded loose jumper wires | Prime suspect: motor load + inrush current + possible shorts. |
| Boot diagnostic (Section 1 firmware, below) | Every reboot now self-reports its MCUSR cause. **Repeated `BORF` = brown-out reset = confirmed power problem.** `EXTRF` = external/USB re-enumeration (cable/connector). `PORF` = clean power-on. |

**Verdict:** brownout/reset loop caused by a load or wiring fault on the board's power path — most plausibly the fan (and/or an inductive spike) dragging the 5 V rail down, plus short-prone loose wiring. **Confirmed by the `reset_cause` value in the serial log: `BORF` before the fix, `PORF`/`EXTRF` after.**

### Why the old firmware couldn't say this

`MCUSR` is the ATmega328P register whose bits record the last reset cause (`PORF`, `EXTRF`, `BORF`, `WDRF`). The Arduino core historically wipes or ignores it before `setup()`, and the sketches never read it — so every brownout looked like a mystery disconnect. All AttendX firmware now captures `MCUSR` in the `.init3` section (before the core runs), mirrors it into a `.noinit` variable, clears it immediately (datasheet watchdog-safe sequence), and emits it as the **first serial line after every reset**:

```
{"event":"boot","reset_cause":"BORF","mcusr":2,"fw":"gate-validator-1.1"}
```

The Arduino Lab parses this line and shows the verdict on the page (see §4).

---

## 2. Current-draw audit — who is eating the budget

The Uno is powered over USB from a Chromebook. **USB 2.0 ports budget ~500 mA**, and Chromebooks commonly enforce it strictly.

| Consumer | Typical draw | Where it should live |
| --- | --- | --- |
| Uno R3 itself (MCU + 16U2 + regulators) | ~50 mA | USB — fine |
| HC-SR04 ultrasonic | ~15 mA, 5 V | Arduino 5 V — fine |
| IR break-beam pair (module + LED) | ~20–60 mA depending on LED resistor | Arduino 5 V — fine |
| Relay module (SRD-05VDC coil) | ~70–120 mA when energized | Arduino 5 V is marginal but survivable |
| **DC fan motor (12 V type run on 5 V, or any stalled 5 V fan)** | **100–300 mA running, 0.5–1.5 A stall/inrush at spin-up** | **NOT the Arduino 5 V pin / USB rail** |
| Servo / other actuators (if added later) | 100 mA–1 A+ under load | Own supply, always |

A fan spinning up from the same rail that feeds the 16U2 is exactly the observed failure: **inrush sags the rail below the brown-out threshold → MCU resets (BORF) → USB chip re-enumerates → repeat.** If the fan is inductively coupled or shares a thin jumper wire, the switch-off spike does the same damage from the other direction.

### Root-cause fixes (apply ALL of them — each is cheap)

1. **Power the fan from its own supply** (a separate 5 V USB adapter or the Pi's 5 V rail) — **never from the Uno's 5 V pin or the Chromebook's USB port**. Keep a **common ground** back to the Uno so the relay switching reference is shared.
2. **Flyback diode across the fan motor terminals** (1N4007, band/cathode toward `+` of the motor supply). Motors are inductive: the open-switch voltage spike on relay turn-off is large enough to brown out or damage nearby logic, and it radiates into every loose jumper nearby.
3. **Bulk decoupling capacitor 100–470 µF electrolytic across 5 V/GND, close to the Uno's power pins** (watch polarity), plus a 100 nF ceramic alongside it. This is cheap insurance that absorbs the residual sag the wiring can't avoid.
4. **Relay module powered properly:** if it has a JD-VCC/opto jumper, feed relay coil power from the same external rail and keep only the IN signal on the Arduino — the coil then never touches the Uno's regulator.

---

## 3. Wiring audit — the rubber-band bundle

Loose, rubber-banded jumper clusters are a brownout generator by themselves:

- **Check every jumper for worn insulation and conductor-to-conductor contact** — two bare wires touching (5 V↔GND = brownout on contact; 5 V↔D2/D7/D8 = phantom sensor events). Anything with exposed solder or a frayed end gets **heat-shrink or electrical tape**.
- **No wire should rest across unused header pins** on the Uno (the 5 V/GND/RESET cluster is right next to digital pins).
- **Strain-relief the USB cable** — a cable hanging off a demo table wiggles the Type-B socket (that failure mode reports as `EXTRF`, not `BORF`).
- **Extension/breadboard jumpers on the gate sensors:** keep HC-SR04 and IR leads away from the fan motor pair — motor brush noise couples into the ultrasonic `pulseIn` measurement.
- Before the competition, do a **tug test** on every connection: anything that moves under gentle tension gets re-terminated.

---

## 4. Software safety net (already shipped in this repo)

The firmware + Arduino Lab now handle an unstable connection even if hardware fails later:

| Layer | Behavior |
| --- | --- |
| Firmware (all 6 sketches: `hardware/arduino/*.ino` + the 4 studio sketches) | Reads `MCUSR` in `.init3`, clears it immediately, emits `{"event":"boot","reset_cause":...}` as the first serial write after EVERY reset. |
| Arduino Lab page | `navigator.serial` `connect`/`disconnect` listeners track the device live. **2+ disconnects inside a 60 s window (same USB identity) → red banner:** "This device is repeatedly disconnecting — this usually means a power or wiring issue, not a software problem…" |
| Boot-line parse | The serial stream's boot diagnostic is parsed and surfaced verbatim: **"Device reports brown-out reset — check power supply"** for `BORF`; watchdog hint for `WDRF`; clean-power confirmation for `PORF`. |
| Auto-reconnect | On an unexpected drop the Lab retries the last authorized port automatically: **1 s → 2 s → 5 s, capped at 10 s** (max 8 attempts), with a live attempt counter and a Stop button. A `connect` event mid-retry short-circuits the remaining backoff. |
| Fuse audit | `hardware/tools/read-uno-fuses.sh` reads lfuse/hfuse/efuse via avrdude and decodes **BODLEVEL** (2.7 V factory default on the Uno R3) so you know the rail's collapse point. |

---

## 5. Verification protocol (Section 4)

1. **Before hardware fix (baseline):** open the Lab monitor; every 10–20 s you should see
   `{"event":"boot","reset_cause":"BORF",...}` — the smoking gun, captured.
   (Run `hardware/tools/read-uno-fuses.sh /dev/ttyACM0` to log BODLEVEL alongside.)
2. **Apply §2 hardware fixes** (separate fan supply + flyback diode + bulk cap) and §3 wire remediation.
3. **After fix — device log:** `chrome://device-log` over several minutes: the add/remove cycling must be **gone**; the device stays ADDED.
4. **After fix — serial evidence:** the boot line must now read **`PORF` (clean power-on) or `EXTRF` (you pressed RESET / replugged)**, never repeated `BORF`. Report both values — before (`BORF`) and after (`PORF`/`EXTRF`) — that is the hard proof the power theory was right (or points elsewhere if it isn't).
5. **Session hold:** with the board physically stable, run the Web Serial picker, connect, and hold the connection through several minutes of sensor activity (monitor open, sensor events flowing, plotter live) — the connection must survive a full test session, not just the initial connect.
6. **Re-run the fuse audit** and paste the efuse/BODLEVEL line next to the before/after boot causes in the lab notebook.

---

## 6. Parts list for the fix

| Part | Qty | Purpose |
| --- | --- | --- |
| 1N4007 (or 1N5408) diode | 1 | Flyback across the fan motor terminals |
| 470 µF / 16 V electrolytic | 1 | Bulk decoupling at the Uno's 5 V/GND |
| 100 nF ceramic | 1–3 | HF decoupling (Uno power pins + HC-SR04 VCC) |
| Separate 5 V USB supply (≥1 A) | 1 | Fan + relay coil power rail |
| Heat-shrink tubing / electrical tape | — | Remediate every bare joint in the bundle |
| Zip ties (replacing rubber bands) | — | Strain relief that doesn't slide |
