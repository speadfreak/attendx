// Berhan ledger tests — run: node --test berhan-ledger.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BerhanLedger,
  berhanCanonical,
  berhanEventHash,
  berhanGenesisHash,
} from "./berhan-ledger.mjs";

function tempLedger(secret = "test-secret") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "berhan-"));
  const file = path.join(dir, "ledger.jsonl");
  return { dir, file, ledger: new BerhanLedger({ file, gateId: "gate-1", deviceId: "attendx-pi", secret }) };
}

const crossing = (seq, extra = {}) => ({
  bootId: 7,
  unoSeq: seq,
  direction: "entry",
  verdict: "confirmed",
  confidence: 95,
  sensorOrder: "ultrasonic>ir_beam",
  dwellMs: 640,
  occurredAt: "2026-12-22T04:40:00.000Z",
  unoUptimeMs: 120000 + seq * 1000,
  ...extra,
});

test("canonical form is the frozen v1 wire format", () => {
  const record = {
    eventId: "gate-1-attendx-pi-7-1",
    gateId: "gate-1",
    deviceId: "attendx-pi",
    bootId: 7,
    unoSeq: 1,
    direction: "entry",
    verdict: "confirmed",
    confidence: 95,
    sensorOrder: "ultrasonic>ir_beam",
    dwellMs: 640,
    occurredAt: "2026-12-22T04:40:00.000Z",
    unoUptimeMs: 121000,
    prevHash: berhanGenesisHash("gate-1", "attendx-pi"),
  };
  assert.equal(
    berhanCanonical(record),
    `v1|gate-1-attendx-pi-7-1|gate-1|attendx-pi|7|1|entry|confirmed|95|ultrasonic>ir_beam|640|2026-12-22T04:40:00.000Z|121000|${record.prevHash}`,
  );
  assert.match(berhanEventHash(record), /^[0-9a-f]{64}$/);
});

test("append chains records and survives a reload (power cut)", () => {
  const { file, ledger } = tempLedger();
  const a = ledger.append(crossing(1));
  const b = ledger.append(crossing(2, { direction: "exit", sensorOrder: "ir_beam>ultrasonic" }));
  assert.equal(b.prevHash, a.eventHash);
  assert.equal(ledger.verify().ok, true);

  const reloaded = new BerhanLedger({ file, gateId: "gate-1", deviceId: "attendx-pi", secret: "test-secret" });
  assert.equal(reloaded.size, 2);
  assert.equal(reloaded.headHash, b.eventHash);
  assert.equal(reloaded.verify().ok, true);
});

test("replaying the same Uno sequence never double-counts", () => {
  const { ledger } = tempLedger();
  const first = ledger.append(crossing(3));
  const replay = ledger.append(crossing(3));
  assert.equal(replay.eventId, first.eventId);
  assert.equal(ledger.size, 1);
});

test("pending/ack gives exactly-once sync bookkeeping", () => {
  const { file, ledger } = tempLedger();
  ledger.append(crossing(1));
  ledger.append(crossing(2));
  assert.equal(ledger.pendingCount(), 2);
  ledger.ack(["gate-1-attendx-pi-7-1"]);
  assert.deepEqual(ledger.pending().map((r) => r.unoSeq), [2]);

  const reloaded = new BerhanLedger({ file, gateId: "gate-1", deviceId: "attendx-pi", secret: "test-secret" });
  assert.equal(reloaded.pendingCount(), 1);
});

test("editing history breaks verification at the edited record", () => {
  const { file, ledger } = tempLedger();
  ledger.append(crossing(1));
  ledger.append(crossing(2));
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  const tampered = JSON.parse(lines[0]);
  tampered.direction = "exit"; // quietly rewrite an entry as an exit
  lines[0] = JSON.stringify(tampered);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);

  const reloaded = new BerhanLedger({ file, gateId: "gate-1", deviceId: "attendx-pi", secret: "test-secret" });
  const result = reloaded.verify();
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, "gate-1-attendx-pi-7-1");
});

test("wrong secret fails signature verification", () => {
  const { file, ledger } = tempLedger();
  ledger.append(crossing(1));
  const reloaded = new BerhanLedger({ file, gateId: "gate-1", deviceId: "attendx-pi", secret: "wrong" });
  assert.equal(reloaded.verify().ok, false);
  assert.equal(reloaded.verify().reason, "signature-mismatch");
});

test("a torn final line (power cut mid-append) keeps intact records", () => {
  const { file, ledger } = tempLedger();
  ledger.append(crossing(1));
  fs.appendFileSync(file, '{"eventId":"gate-1-attendx-pi-7-2","dire');
  const reloaded = new BerhanLedger({ file, gateId: "gate-1", deviceId: "attendx-pi", secret: "test-secret" });
  assert.equal(reloaded.size, 1);
  assert.equal(reloaded.verify().ok, true);
});
