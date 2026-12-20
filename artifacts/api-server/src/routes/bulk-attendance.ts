import { Router } from "express";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import {
  db,
  attendanceLogsTable,
  faceEncodingsTable,
  jobsTable,
  matchReviewsTable,
  studentsTable,
} from "@workspace/db";
import { z } from "zod/v4";
import { requirePiToken, type PiAuthenticatedRequest } from "../lib/pi-auth";
import { findClosestFaceMatch } from "../lib/face-matching";
import { getSystemSettings } from "../lib/system-settings";
import { arrivalRulesFromSettings, resolveArrivalStatus, localDayBounds } from "../lib/attendance-rules";
import { enqueueAttendanceSms, enqueueJob } from "../lib/jobs";
import { publishEvent } from "../lib/events";
import { writeAudit } from "../lib/audit";
import { recordDeviceOutcome, checkConfidenceDrift } from "../lib/drift";
import { loadSchoolCalendar, isSchoolDayForClassroom } from "../lib/school-calendar";

const router = Router();
const descriptorSchema = z.array(z.number().finite()).length(128);

// Phase 8 Section 5: each frame may carry the detector's face boxes
// ([x, y, w, h] per descriptor, null when unavailable) plus the frame's
// average brightness (0-255). Both are optional — older device builds
// that send bare descriptor arrays keep working unchanged.
const bulkMatchSchema = z.object({
  batchId: z.uuid(),
  classroomId: z.number().int().positive().nullable().optional(),
  frames: z.array(z.object({
    descriptors: z.array(descriptorSchema).max(20),
    boxes: z.array(
      z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]).or(z.null()),
    ).optional(),
    brightness: z.number().finite().min(0).max(255).optional(),
  })).min(1).max(120),
});
const REVIEW_CONFIDENCE_FLOOR = 0.35;

/**
 * Phase 8 Section 5.3 — spatial deduplication.
 * Two faces whose boxes overlap heavily are almost always the same person
 * seen through a crowd gap / partial occlusion, or two faces so close the
 * detector crops bleed into each other. Picking one would silently assign
 * attendance to the wrong student — so BOTH descriptors in an overlapping
 * pair are contested: they may still reach the Review Queue, never auto-commit.
 */
function iou(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const ax2 = a[0] + a[2];
  const ay2 = a[1] + a[3];
  const bx2 = b[0] + b[2];
  const by2 = b[1] + b[3];
  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

router.post("/attendance/bulk-match", requirePiToken, async (req, res): Promise<void> => {
  const parsed = bulkMatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const settings = await getSystemSettings();
  const rules = arrivalRulesFromSettings(settings);
  const allEncodings = await db
    .select({
      studentId: faceEncodingsTable.studentId,
      encoding: faceEncodingsTable.encoding,
    })
    .from(faceEncodingsTable);
  const allStudents = await db.select().from(studentsTable);
  const studentById = new Map(allStudents.map((student) => [student.id, student]));
  const allowedIds = new Set(allStudents
    .filter((student) => !parsed.data.classroomId || student.classroomId === parsed.data.classroomId)
    .map((student) => student.id));
  const encodings = allEncodings.filter((row) => allowedIds.has(row.studentId));

  if (encodings.length === 0) {
    res.status(404).json({ error: "No enrolled face descriptors are available for this classroom" });
    return;
  }

  const requestor = req as PiAuthenticatedRequest;
  const recentBatches = await db.select().from(jobsTable).where(and(
    eq(jobsTable.type, "gate_camera_batch"),
    eq(jobsTable.worker, "gate-camera"),
  )).orderBy(desc(jobsTable.createdAt)).limit(500);
  const priorBatch = recentBatches.find((job) => job.payload.batchId === parsed.data.batchId);
  if (priorBatch?.status === "done" && priorBatch.result && typeof priorBatch.result === "object") {
    res.json(priorBatch.result);
    return;
  }

  // ── Phase 8 Section 5.4: lighting/angle resilience metadata ──
  const brightnessValues = parsed.data.frames
    .map((f) => f.brightness)
    .filter((b): b is number => typeof b === "number" && Number.isFinite(b));
  const brightnessStats = brightnessValues.length
    ? {
        avg: Number((brightnessValues.reduce((s, v) => s + v, 0) / brightnessValues.length).toFixed(1)),
        min: Math.min(...brightnessValues),
        max: Math.max(...brightnessValues),
        lowLightFrames: brightnessValues.filter((v) => v < 60).length,
      }
    : null;

  const batchJob = await enqueueJob({
    type: "gate_camera_batch",
    worker: "gate-camera",
    payload: {
      deviceId: requestor.piDeviceId ?? "unknown",
      batchId: parsed.data.batchId,
      frameCount: parsed.data.frames.length,
      descriptorCount: parsed.data.frames.reduce((sum, frame) => sum + frame.descriptors.length, 0),
      brightness: brightnessStats,
      consensusMinFrames: settings.bulkMinConsecutiveFrames,
      overlapIouLimit: settings.bulkOverlapIouLimit,
    },
  });

  const CONSENSUS_MIN = Math.max(1, settings.bulkMinConsecutiveFrames);
  const IOU_LIMIT = settings.bulkOverlapIouLimit;
  const streaks = new Map<number, { lastFrame: number; count: number; confidence: number }>();
  const lowCandidates = new Map<number, { descriptor: number[]; confidence: number; classroomId: number | null }>();
  let skipped = 0;
  let detectedTotal = 0;
  let overlapSuppressed = 0;

  parsed.data.frames.forEach((frame, frameIndex) => {
    const highMatchesInFrame = new Map<number, number>();
    const boxes = frame.boxes;

    // Spatial dedup: which descriptor indices are contested this frame?
    const contestedIdx = new Set<number>();
    if (boxes && boxes.length === frame.descriptors.length) {
      for (let i = 0; i < boxes.length; i++) {
        if (!boxes[i]) continue;
        for (let j = i + 1; j < boxes.length; j++) {
          if (!boxes[j]) continue;
          if (iou(boxes[i] as [number, number, number, number], boxes[j] as [number, number, number, number]) > IOU_LIMIT) {
            contestedIdx.add(i);
            contestedIdx.add(j);
          }
        }
      }
      overlapSuppressed += contestedIdx.size;
    }

    frame.descriptors.forEach((descriptor, descriptorIdx) => {
      detectedTotal++;
      const contested = contestedIdx.has(descriptorIdx);
      const candidate = findClosestFaceMatch(descriptor, encodings);
      if (!candidate) {
        skipped++;
        return;
      }
      const student = studentById.get(candidate.studentId);
      if (!student) {
        skipped++;
        return;
      }
      if (candidate.confidence >= settings.confidenceThreshold) {
        if (contested) {
          // High confidence BUT overlapping another face → uncertainty is
          // routed to review, never guessed (Section 5.3).
          const prior = lowCandidates.get(candidate.studentId);
          if (!prior || candidate.confidence > prior.confidence) {
            lowCandidates.set(candidate.studentId, {
              descriptor,
              confidence: candidate.confidence,
              classroomId: parsed.data.classroomId ?? student.classroomId,
            });
          }
          return;
        }
        highMatchesInFrame.set(candidate.studentId, Math.max(highMatchesInFrame.get(candidate.studentId) ?? 0, candidate.confidence));
      } else if (candidate.confidence >= REVIEW_CONFIDENCE_FLOOR) {
        const prior = lowCandidates.get(candidate.studentId);
        if (!prior || candidate.confidence > prior.confidence) {
          lowCandidates.set(candidate.studentId, {
            descriptor,
            confidence: candidate.confidence,
            classroomId: parsed.data.classroomId ?? student.classroomId,
          });
        }
      } else {
        skipped++;
      }
    });

    for (const [studentId, confidence] of highMatchesInFrame) {
      const previous = streaks.get(studentId);
      const count = previous?.lastFrame === frameIndex - 1 ? previous.count + 1 : 1;
      streaks.set(studentId, {
        lastFrame: frameIndex,
        count,
        confidence: Math.max(previous?.confidence ?? 0, confidence),
      });
    }
  });

  // Multi-frame consensus: the SAME student must match above threshold in
  // CONSENSUS_MIN consecutive frames (default 2, admin-tunable in Operations)
  // before attendance auto-commits. Single-frame matches never commit.
  const confirmed = Array.from(streaks.entries())
    .filter(([, value]) => value.count >= CONSENSUS_MIN)
    .map(([studentId, value]) => ({ studentId, confidence: value.confidence }));
  const now = new Date();
  // Phase 10 — ONE calendar load for the whole batch: commits and review
  // entries for classrooms with no school today are skipped, not recorded.
  const calendar = await loadSchoolCalendar();
  const isSchoolDayFor = (classroomId: number | null | undefined): boolean =>
    isSchoolDayForClassroom(calendar, now, classroomId ?? null);
  let nonSchoolDaySkipped = 0;
  const { startUtc: startOfDay } = localDayBounds(now, rules.timezone);
  const result: Array<{
    studentId: number;
    studentName: string;
    attendanceId: number | null;
    status: "present" | "late" | "already_marked";
    confidence: number;
  }> = [];
  const candidateIds = Array.from(new Set([
    ...confirmed.map((item) => item.studentId),
    ...lowCandidates.keys(),
  ]));
  const existingRows = candidateIds.length
    ? await db.select({
      id: attendanceLogsTable.id,
      studentId: attendanceLogsTable.studentId,
    }).from(attendanceLogsTable).where(and(
      inArray(attendanceLogsTable.studentId, candidateIds),
      gte(attendanceLogsTable.markedAt, startOfDay),
    ))
    : [];
  const alreadyMarked = new Map(existingRows.map((row) => [row.studentId, row.id]));
  let committed = 0;

  for (const candidate of confirmed) {
    const student = studentById.get(candidate.studentId);
    if (!student) continue;
    const targetClassroom = parsed.data.classroomId ?? student.classroomId;
    if (!isSchoolDayFor(targetClassroom)) {
      nonSchoolDaySkipped++;
      continue;
    }
    const existingId = alreadyMarked.get(candidate.studentId);
    if (existingId) {
      result.push({
        studentId: student.id,
        studentName: student.name,
        attendanceId: existingId,
        status: "already_marked",
        confidence: candidate.confidence,
      });
      continue;
    }
    const status = resolveArrivalStatus(now, rules);
    const [attendance] = await db.insert(attendanceLogsTable).values({
      studentId: student.id,
      classroomId: targetClassroom,
      status,
      method: "face",
      source: "gate-camera",
      confidence: candidate.confidence,
    }).returning();
    publishEvent("attendance.created", { studentId: student.id, studentName: student.name, status, method: "face", source: "gate-camera", confidence: candidate.confidence, bulk: true, markedAt: attendance.markedAt.toISOString() });
    alreadyMarked.set(student.id, attendance.id);
    committed++;
    result.push({
      studentId: student.id,
      studentName: student.name,
      attendanceId: attendance.id,
      status,
      confidence: candidate.confidence,
    });
    await writeAudit({
      action: "attendance.gate_camera.committed",
      targetType: "attendance",
      targetId: attendance.id,
      payload: {
        studentId: student.id,
        confidence: candidate.confidence,
        consensusFrames: CONSENSUS_MIN,
        deviceId: requestor.piDeviceId ?? null,
        source: "gate-camera",
      },
    });
    await enqueueAttendanceSms(student.id, status, attendance.markedAt);
  }

  const retentionAt = new Date(now.getTime() + settings.reviewRetentionDays * 24 * 60 * 60 * 1000);
  let reviewQueued = 0;
  for (const [studentId, candidate] of lowCandidates) {
    if (alreadyMarked.has(studentId)) continue;
    const student = studentById.get(studentId);
    if (!student) continue;
    if (!isSchoolDayFor(parsed.data.classroomId ?? student.classroomId)) {
      nonSchoolDaySkipped++;
      continue;
    }
    await db.insert(matchReviewsTable).values({
      studentId,
      classroomId: candidate.classroomId,
      descriptor: candidate.descriptor,
      confidence: candidate.confidence,
      source: "gate-camera",
      status: "pending",
      purgeAt: retentionAt,
    });
    reviewQueued++;
  }

  const responseBody = {
    matched: result,
    reviewQueued,
    skipped,
    threshold: settings.confidenceThreshold,
    // Phase 8 Section 5 hardening metadata (drives the live operator tally
    // and the Scan Quality report):
    consensusMinFrames: CONSENSUS_MIN,
    overlapSuppressed,
    detectedCount: detectedTotal,
    committedCount: committed,
    brightness: brightnessStats,
  };

  // ── Phase 9 Section 4.2: confidence-drift auto-recalibration ──
  // Feed THIS batch's routing outcome into the device's rolling window and
  // check it against the device's own historical baseline. A sustained
  // spike in review-routing means the physical capture changed (camera
  // angle nudged, lighting collapsed, lens smeared) — notify loudly, never
  // silently degrade. Audit-tagged so it's queryable beside [AUTO-HEALED].
  const driftDevice = requestor.piDeviceId ?? "unknown";
  recordDeviceOutcome(driftDevice, committed, reviewQueued);
  const drift = checkConfidenceDrift(driftDevice);
  if (drift) {
    const detail = {
      tag: "[CONFIDENCE-DRIFT]",
      recentReviewRatio: drift.recentRatio,
      baselineReviewRatio: drift.baselineRatio,
      recentBatches: drift.recentBatches,
      baselineBatches: drift.baselineBatches,
      hint: "Camera angle or lighting may have changed — recalibrate this gate",
    };
    await writeAudit({
      actorAdminId: null,
      action: "scan.confidence_drift",
      targetType: "gate_device",
      targetId: drift.deviceId,
      payload: detail,
    });
    publishEvent("scan.drift", { deviceId: drift.deviceId, ...detail, at: new Date().toISOString() });
    Object.assign(responseBody, { confidenceDrift: detail });
  }

  await db.update(jobsTable).set({
    status: "done",
    result: responseBody,
    completedAt: new Date(),
  }).where(eq(jobsTable.id, batchJob.id));

  res.json(responseBody);
});

export default router;
