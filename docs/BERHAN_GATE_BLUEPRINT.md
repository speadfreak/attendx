# AttendX Berhan Gate (ብርሃን) — Full Blueprint

**Phase 11 · The blackout-proof, internet-proof school gate**
**Built for the hardware we actually have: ONE Arduino Uno + ONE Raspberry Pi.**
No ESP32 required. No cloud required at the gate. No smartphone required for the student.

> AttendX already knows who *should* be at school. Berhan Gate proves, physically
> and cryptographically, that a real student actually crossed the gate — even
> with no electricity, no internet, and no cloud — then syncs exactly once when
> power returns.

---

## 1. The Ethiopian problem this solves

Ethiopian schools do not fail attendance because they lack an app. They fail at
the gate, at 7:40 in the morning, all at once:

- **The crush.** AttendX's own showcase dataset is ~2,800 students in 64
  sections. Arriving inside 30 minutes that is ~93 students/minute. Any system
  that needs a slow, one-by-one, online transaction collapses into a queue —
  and a queue at a school gate is a safety problem, not an inconvenience.
- **Power and network are not guarantees.** A gate system that dies in a
  blackout is not a safety system. It is a decoration.
- **Gate attendance ≠ truth.** A face matched near a gate, a badge lent to a
  friend, a second student tailgating through — normal systems record all of
  these as "present". Parents and directors are then acting on fiction.
- **Shared family phones, expensive data, many languages.** Parent alerts must
  work by SMS, in Amharic, Afaan Oromoo, Tigrinya and English (already in
  AttendX), and the gate itself must speak to the guard and student without a
  screen full of English text.
- **Dust, heat, harsh sun, rain.** Screens wash out. Cameras blind. Sensors
  drift. The system must degrade honestly — "suspect, send to review" — instead
  of guessing.

Berhan Gate is designed from those constraints, not adapted to them afterwards.

## 2. The invention: Proof-of-Crossing

One attendance-grade crossing is accepted only when independent proofs agree:

1. **Physical proof (Uno).** Two cheap sensors in a known geometry fire in an
   order that encodes direction (Section 4). A second body on one proof is a
   tailgate alarm, not a second attendance.
2. **Identity proof (Pi + AttendX).** Face descriptor match and/or signed QR
   badge, fused on the Pi/server with the existing bulk-match, QR and review
   pipelines. A mismatch goes to human review; it is never auto-present.
3. **Calendar proof (AttendX Phase 10).** The school-calendar engine decides
   whether this student, class, stream and shift should be crossing now —
   Sunday off, conditional Saturday, holidays — so offline records cannot
   resurrect phantom absences.
4. **Ledger proof (Pi).** Every crossing is sealed into an append-only,
   hash-chained, optionally HMAC-signed offline ledger before any network is
   involved (Section 7). Offline history cannot be quietly edited, deleted,
   reordered or replayed.

That four-proof fusion — geometry + identity + calendar + sealed ledger, on
hardware a school can actually obtain and repair — is the patentable core to
protect (Section 14). The individual sensors are commodities. The combination
and the reconciliation protocol are the invention.

## 3. Architecture: reflex brain + memory brain

```
                        THE GATE LANE (one lane shown)
  OUTSIDE (street)                                    INSIDE (school)
        │                                                    │
        ▼                                                    ▼
  ┌───────────────┐   USB serial    ┌──────────────────────────────┐
  │  ARDUINO UNO  │ ──────────────► │         RASPBERRY PI         │
  │  REFLEX brain │  ATX1 JSON      │         MEMORY brain         │
  │               │ ◄────────────── │                              │
  │ HC-SR04 zone  │  ONLINE/OFFLINE │ Pi camera → face descriptors │
  │ IR beam line  │                 │ QR / phone camera nodes      │
  │ guard button  │                 │ hash-chained ledger (fsync)  │
  │ buzzer + LEDs │                 │ wall clock + offline queue   │
  │ relay (opt.)  │                 │ exactly-once sync            │
  └───────────────┘                 └──────────────┬───────────────┘
        ▲                                          │ when available:
   solar / battery /                          HTTPS to AttendX
   power bank / mains                         (Vercel + Postgres)
                                                   │
                                    dashboard · parent SMS · escalation
                                    calendar engine · review queue
```

**Why split it this way?**

- The Uno is deterministic. It has no operating system to hang, no SD card to
  corrupt, and it answers in milliseconds. If the Pi reboots, the Uno keeps
  counting and alarming; crossings queue in its sequence and the guard still
  hears the buzzer.
- The Pi is where memory, cryptography, camera and networking belong. Trying to
  do face recognition or TLS on an Uno is how school projects die.
- One Uno means the fan controller and the gate controller cannot both own the
  board. Berhan takes priority at the gate; classroom fan control becomes a
  later, separate node (or a Pi GPIO relay) — the blueprint is honest about
  that trade-off instead of pretending we have boards we do not.

## 4. Sensor geometry: order is direction

```
  student walks in ───────────────────────────────────────────────►

        HC-SR04 cone              IR break-beam
        (approach zone)           (threshold line)
             ╲   │   ╱                  │
              ╲  │  ╱                   │
   ────────────╲ │ ╱────────────────────┼────────────────── gate line
                ▼                       │
             fires FIRST             fires SECOND     = ENTRY

  student walks out ◄───────────────────────────────────────────────
             fires SECOND            fires FIRST      = EXIT
```

Mounting rules that make or break it:

- HC-SR04 **outside**, aimed across the approach path (not down the corridor,
  or every passer-by becomes a "student"). Default threshold 80 cm,
  runtime-tunable with `THRESH <cm>`.
- IR beam **on the threshold line**, at hip height (~90 cm) so bags and arms
  do not double-break it, shielded from direct sun with a short tube/hood.
- Lane width 70–90 cm (rope, railing, painted funnel, or the gate frame
  itself). A wide-open gate cannot prove one-body-one-proof; the funnel is
  part of the invention, not an accessory.
- Camera (Pi or paired phone) faces the student **inside** the threshold, so
  the face is captured at the moment of crossing, backlit as little as
  possible. Morning sun in Addis Ababa is a real optical enemy: shade the lane.

### State machine (firmware: `hardware/arduino/AttendXBerhanGate.ino`)

| Sequence | Verdict | Confidence | Meaning |
|---|---|---:|---|
| ultrasonic → IR, beam clears | `confirmed` entry | 95 | One body crossed inward |
| IR → ultrasonic, zone clears | `confirmed` exit | 95 | One body crossed outward |
| IR breaks again ≤900 ms after a confirmed crossing while the zone never emptied | `tailgate` | 30 | Second body on one proof — alarm |
| ultrasonic only | `suspect` | 40–45 | Turned back, ghost, or blinded beam |
| IR only | `suspect` | 50 | Beam event with no approach |
| zone occupied >8 s | `loiter` | 60 | Parked body — safety event |
| guard button | `guard_override` | 70 | Human proof, logged as override forever |

Suspect is a feature. A system that admits uncertainty and routes it to the
review queue beats a system that manufactures attendance.

## 5. Wiring (Uno, 5 V logic, shared GND)

| Signal | Uno pin | Notes |
|---|---|---|
| IR break-beam receiver OUT | **D2** | HIGH = clear, LOW = broken |
| Guard override button | **D3** | Button to GND, internal pull-up |
| PIR (optional) | D4 | Set `BERHAN_USE_PIR 1` in the sketch |
| Piezo buzzer | **D5** | + to D5, − to GND |
| Green LED (confirmed) | **D6** | Via 220 Ω |
| HC-SR04 TRIG | **D7** | Approach zone |
| HC-SR04 ECHO | **D8** | |
| Red LED (suspect/alarm) | **D9** | Via 220 Ω |
| Amber LED (offline) | **D10** | Lit = recording offline, dark = online |
| Relay module IN (optional) | D12 | Actuator only; default OFF at boot |
| Onboard LED | D13 | Heartbeat |
| LDR (optional) | A0 | 10 kΩ divider; darkness sensing |
| Battery sense (optional) | A1 | Divider; **never** above 5 V at the pin |

Safety rules, non-negotiable:

- Never power a lock, fan or relay coil from the Uno 5 V pin. The relay module
  needs its own rated supply, transistor driver and flyback protection.
- No mains wiring on a breadboard. Ever. Enclosed, rated, qualified work only.
- The Uno talks to the Pi **only over USB serial**, so no 5 V→3.3 V level
  shifter is needed and a wiring mistake cannot fry the Pi's GPIO.
- Common ground everywhere, short sensor leads, and a capacitor across the
  sensor supply if the boot line ever reports `BORF` (brown-out) — the
  firmware prints the reset cause as its first line after every reset, which
  turns "it keeps disconnecting" into evidence.

## 6. Power: designing for the blackout, not around it

The gate must survive the exact moment it is needed. Budget honestly
(typical draws, measure yours — these are planning estimates, not promises):

| Load | Typical draw | Notes |
|---|---:|---|
| Arduino Uno + sensors + LEDs | ~0.15–0.35 A @ 5 V | Buzzer/relay spikes on top |
| Raspberry Pi (camera + agent) | ~0.6–1.5 A @ 5 V | Model and camera dependent |
| **Whole lane** | **~5–9 W** | The number that sizes the battery |

Sizing formula judges can check:

```
battery Wh needed = lane watts × blackout hours ÷ 0.8 (conversion losses)
example: 7 W × 4 h ÷ 0.8 = 35 Wh  →  a 12 V 7 Ah SLA (84 Wh) or a
         quality 20,000 mAh power bank (74 Wh nominal) covers a school
         morning with margin. A 20–50 W solar panel refills it by day.
```

Tiers, in order of what to buy first:

1. **Tier 0 — what we have:** Uno + Pi + HC-SR04 + IR beam + buzzer + LEDs +
   button + USB cable + any power bank. This already demos the full invention.
2. **Tier 1 — survive the morning:** power bank / SLA battery + 5 V regulator,
   battery-voltage divider on A1, amber offline LED, auto-restart on boot.
3. **Tier 2 — solar school gate:** 20–50 W panel, charge controller, LiFePO4
   or SLA battery in a locked, ventilated, dust-filtered box; LDR on A0 logs
   darkness so "camera blind at dawn" becomes data, not excuses.
4. **Tier 3 — fleet:** one Berhan lane per gate, Pi per lane (or one Pi
   serving two Uno lanes on two USB ports), spare pre-flashed Uno in the
   office drawer. Repairability is a feature: a guard can swap a board in
   two minutes with no tools beyond a screwdriver.

Graceful degradation ladder: cloud → Pi ledger → Uno counting + buzzer →
guard button + paper register reconciled later. Every rung is logged as what
it is. The system never pretends a lower rung was a higher one.

## 7. The offline ledger: history that cannot be quietly rewritten

Implemented in `hardware/raspberry-pi/berhan-ledger.mjs` (zero dependencies,
unit-tested), mirrored on the server in `artifacts/api-server/src/lib/berhan.ts`.

- Each crossing becomes one JSON line, **fsynced before it counts as
  recorded** — a power cut mid-append can tear at most the final line, and
  the loader keeps every intact record before it.
- Records form a hash chain: `eventHash = SHA-256(canonical record ‖ prevHash)`,
  starting from a genesis hash bound to gate + device identity. Editing,
  deleting or reordering any record breaks verification at that record.
- Optional HMAC signature (`ATTENDX_BERHAN_SECRET` on the Pi,
  `BERHAN_LEDGER_SECRET` on the API) proves the record came from this gate
  node, not just from someone who can compute SHA-256.
- Identity is `gate + device + Uno bootId + Uno sequence`. The Uno increments
  bootId in EEPROM once per boot; sequence increments per crossing. Replaying
  a sync batch — after a blackout, a Pi restart, or a nervous operator — is a
  server-side no-op (`event_id` is unique). **Exactly once is a database
  constraint, not a hope.**
- Sync accepts records up to **7 days old** (raw sensor events keep their 6 h
  window). A school that loses a weekend does not lose Monday's truth.
- The Pi acks only eventIds the server accepted or already had. Rejected
  records stay pending with a reason, so a clock fix can rescue them instead
  of silently dropping a child's arrival.

Wire format (frozen v1, byte-identical on Pi and server):

```
v1|eventId|gateId|deviceId|bootId|unoSeq|direction|verdict|confidence|
sensorOrder|dwellMs|occurredAt|unoUptimeMs|prevHash
```

## 8. Software map (what shipped with this blueprint)

| Piece | Path | Role |
|---|---|---|
| Uno firmware | `hardware/arduino/AttendXBerhanGate.ino` | Proof-of-Crossing state machine, tailgate/loiter/guard, watchdog, reset-cause boot line, `SIM` demo commands |
| Arduino Lab sketch | `artifacts/facetrack/src/lib/arduino/sketches.ts` | Same firmware, flashable from the browser studio |
| Pi ledger | `hardware/raspberry-pi/berhan-ledger.mjs` + tests | Hash chain, fsync append, pending/ack, verify |
| Pi agent | `hardware/raspberry-pi/agent.mjs` | Ledgers crossings, mirrors legacy gate counts, syncs, tells Uno ONLINE/OFFLINE (amber LED) |
| Server verify | `artifacts/api-server/src/lib/berhan.ts` | Canonical hash + HMAC mirror |
| Sync + summary API | `artifacts/api-server/src/routes/gate.ts` | `POST /gate/berhan/events`, `GET /gate/berhan/summary` |
| Database | `lib/db/src/schema/berhan.ts`, migration `0011_berhan_gate` | `berhan_crossings`, self-applied at boot on Vercel |
| Operations UI | `artifacts/facetrack/src/components/ops/BerhanGateCard.tsx` | Live confirmed/tailgate/suspect counts + sealed crossings |

Serial protocol (9600 baud, newline-terminated):

```
out: ATX1,{"type":"berhan_crossing","boot":7,"seq":42,"direction":"entry",
           "verdict":"confirmed","confidence":95,
           "order":"ultrasonic>ir_beam","dwellMs":640,"ts":123456}
in:  PING · STATUS · THRESH <cm> · MODE ENTRY|EXIT|AUTO · ONLINE · OFFLINE
     BEEP <ms> · RELAY OPEN|CLOSE · RELAY AUTO ON|OFF
     SIM ENTRY|EXIT|TAILGATE · COUNT RESET
```

## 9. Throughput: can one lane survive 2,800 students?

Do the maths in front of the judges; do not hand-wave it.

- 2,800 students / 30 min = **93/minute** school-wide.
- One lane at a comfortable 2 s/student = **30/minute**. Four lanes = 120/min.
- Berhan's job is not to slow the lane to camera speed. The Uno proof takes
  the time of walking through a funnel (~0.6–1.5 s dwell); face matching runs
  in parallel on the Pi/phone fleet and resolves asynchronously into
  confirmed / review. The queue moves at walking speed; certainty catches up
  seconds later. That decoupling is why the gate does not jam.
- Start with the lanes the school has. One Berhan lane on the main gate plus
  phone camera nodes on side gates (Phase 7) already covers the crush, and
  every additional lane is the same cheap, repairable node.

## 10. Build sequence (one Uno, one Pi, this week)

1. **Bench proof (no gate yet).** Flash `AttendXBerhanGate.ino` from the
   Arduino Lab. Send `SIM ENTRY`, `SIM TAILGATE`. Watch the buzzer patterns,
   LEDs and ATX1 lines. This proves firmware + serial + Pi ledger with zero
   wiring risk.
2. **Sensor proof.** Wire HC-SR04 (D7/D8) and IR beam (D2). Walk the sequence
   both ways on a tabletop funnel. Tune `THRESH` until passers-by outside the
   lane stop triggering the approach zone.
3. **Pi proof.** Run the Pi agent with the Uno on the gate USB port
   (`ATTENDX_GATE_PORT`). Confirm crossings land in the ledger file, verify
   the chain, then pull the network cable and keep crossing. Reconnect and
   watch Operations → Berhan Gate fill in exactly once.
4. **Blackout proof.** Kill mains to the whole lane, run on power bank,
   cross ten times, restore power. Zero lost, zero duplicated. This is the
   competition demo (Section 12) rehearsed until it is boring.
5. **Gate proof.** Mount in the real funnel, shade the camera, calibrate at
   actual arrival time with actual sun, dust and uniforms. Log suspect rate
   for a week before trusting confirmed counts for discipline decisions.
6. **Guard proof.** Train the guard on three things only: green = go, red =
   stop and look, amber = we are recording offline. Button = "I saw this
   student myself." If the guard cannot run it, it is not finished.

## 11. Calibration and honest failure modes

| Failure | Symptom | Mitigation in design |
|---|---|---|
| Sun blinds IR receiver | IR-only or missing events at dawn | Hood/tube shade, hip-height mount, suspect verdicts, LDR log |
| Dust on HC-SR04 | Distance jitter, ghosts | 2-sample streaks + hysteresis, weekly wipe, THRESH tuning |
| Crowd surge / pushing | Tailgate alarms spike | Funnel width, guard pacing, alarm is data — review, don't auto-punish |
| Pi SD card corruption | Agent won't boot | Ledger fsync + torn-line tolerance, spare imaged card, Uno keeps counting |
| Pi clock wrong after blackout | Records rejected as out-of-window | 7-day window, NTP on reconnect, rejected stay pending |
| Brown-out resets | Boot line says `BORF` | Bigger supply, capacitor, shorter leads — evidence, not guessing |
| Badge lending / proxy | Face mismatch at crossing | Review queue, fraud signals, never auto-present |
| Relay/lock fault | Gate won't actuate | Relay default OFF, manual gate always possible, attendance never depends on the lock |

## 12. The 90-second competition demo

1. **Normal (15 s).** Student crosses: green LED, one beep, name/face matched,
   parent SMS queued, Operations shows a sealed crossing with its hash.
2. **Attack (20 s).** Second student tailgates / uses another badge: red LED,
   triple beep, tailgate verdict in the ledger, review event — no false
   attendance. Judges love a system that catches its own cheating demo.
3. **Blackout (30 s).** Pull the power and Wi-Fi in front of them. Amber LED
   lights. Keep crossing students. The gate keeps speaking in beeps and
   light; the Pi keeps sealing records. Say the line: *"In Ethiopia, a system
   that dies when the power dies is not a system."*
4. **Resurrection (25 s).** Restore power/internet. Every offline crossing
   syncs exactly once, chain verified, dashboard reconciles, parents get
   their alerts. Show the hash chain and break it live by editing a copy —
   verification fails at the edited record.

Rehearse the failure, not just the success. Judges trust the team that has
already survived its own demo going wrong.

## 13. Judge pitch (60 seconds, memorise the shape)

> "Every school attendance system assumes electricity, internet and honest
> queues. Ethiopian schools have none of those at 7:40 in the morning.
> Berhan Gate assumes the opposite. An Arduino Uno proves a real body crossed
> the gate, in which direction, and whether someone tailgated. A Raspberry Pi
> seals that proof into a hash-chained ledger that works through a blackout
> and syncs exactly once when power returns. AttendX then fuses it with face
> identity, the Ethiopian school calendar, and parent SMS in four languages.
> We are not selling an app. We are building gate infrastructure that refuses
> to die — from parts a school can buy, repair and understand."

Anticipated questions, answered honestly:

- *"Why not just a camera?"* — Cameras guess identity; they do not prove
  crossing, direction or tailgating, and they blind in sun and dust.
- *"Why not RFID cards?"* — Cards get lent. Berhan proves a body; identity is
  fused separately, so lending a badge creates a review event, not presence.
- *"What if the Pi dies?"* — The Uno keeps counting and alarming, the guard
  button keeps logging, and the ledger on the card survives. Degradation is
  logged, never hidden.
- *"Privacy of minors' biometrics?"* — Descriptors, not raw images, leave the
  device; crossing records contain no face data; retention and review rules
  already exist in AttendX. Consent and school policy govern enrollment.
- *"Cost per lane?"* — Formula, not fantasy: Uno-class board + Pi + two
  sensors + power. Price it from local suppliers at build time and show the
  receipt; judges respect a bill of materials more than a round number.

## 14. Patent and disclosure — read before publishing

- The protectable core is the **combination**: sensor-order direction proof +
  tailgate detection + identity/calendar fusion + hash-chained offline ledger
  with exactly-once reconciliation, for low-resource school gates.
- Draft independent claims around that combination, with dependent claims for
  the funnel geometry, guard override logging, degradation ladder and
  calendar-aware reconciliation.
- **Public disclosure can destroy novelty.** Pushing this blueprint to a
  public repository, presenting full technical detail at a competition, or
  posting it online may affect patentability in Ethiopia and elsewhere.
  File first (or get proper advice from the Ethiopian Intellectual Property
  Authority / a patent attorney) if patent protection matters more than
  open-source credit. Do not call it "patented" before a filing exists;
  "patent-pending" only after an application is actually filed.
- Keep dated lab notes, photos and commit history — inventorship evidence
  matters as much as the idea.

## 15. Roadmap after the competition

1. Second IR beam (outer line) for symmetric direction proof in wide gates.
2. Classroom presence nodes: gate proof says "entered school", classroom
   proof says "reached class" — teacher and student presence together.
3. Uniform-embedded passive NFC as a third identity factor (no battery, no
   phone), fused — never trusted alone.
4. Voice confirmation from the Pi speaker in Amharic / Afaan Oromoo /
   Tigrinya / English for students and guards who should not need a screen.
5. Solar fleet telemetry: battery, panel and darkness trends per gate, so
   maintenance happens before the blackout, not after.
6. ESP32 lane variant **only if** boards become reliably available — the
   protocol and ledger stay identical, so the invention survives the silicon.

---

*Berhan (ብርሃን) — light. The gate that works in darkness.*
