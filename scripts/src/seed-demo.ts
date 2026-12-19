/**
 * AttendX demo seeder — creates the first super admin, a teacher account,
 * classrooms, students (with face encodings ready to be re-enrolled), a week
 * of attendance history and QR badges so every screen has data.
 *
 * Usage:
 *   DATABASE_URL=postgres://... SESSION_SECRET=... pnpm --filter @workspace/scripts exec tsx src/seed-demo.ts
 */
import bcrypt from "bcryptjs";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const pool = new pg.Pool({ connectionString: url });

async function main() {
  const q = (text: string, params?: unknown[]) => pool.query(text, params as any);

  // ── Admins ──
  const adminHash = await bcrypt.hash("admin1234", 12);
  const teacherHash = await bcrypt.hash("teach1234", 12);
  const admin = await q(
    `INSERT INTO admins (name, email, password_hash, role) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    ["Joseph James", "admin@attendx.app", adminHash, "super_admin"],
  );
  await q(
    `INSERT INTO admins (name, email, password_hash, role) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO NOTHING`,
    ["Ms. Hanna", "teacher@attendx.app", teacherHash, "teacher"],
  );
  const adminId = admin.rows[0].id;

  // ── Classrooms ──
  const classrooms: Array<[string, string, string]> = [
    ["Grade 4A", "Main building, ground floor", "Ms. Hanna"],
    ["Grade 5B", "Main building, first floor", "Mr. Daniel"],
    ["Grade 6A", "Science wing", "Ms. Hanna"],
  ];
  const classroomIds: number[] = [];
  for (const [name, description, teacher] of classrooms) {
    const res = await q(
      `INSERT INTO classrooms (name, description, teacher_name)
       SELECT $1,$2,$3
       WHERE NOT EXISTS (SELECT 1 FROM classrooms WHERE name = $1)
       RETURNING id`,
      [name, description, teacher],
    );
    if (res.rows[0]) classroomIds.push(res.rows[0].id);
    else {
      const found = await q(`SELECT id FROM classrooms WHERE name = $1`, [name]);
      classroomIds.push(found.rows[0].id);
    }
  }

  // ── Students ──
  const names = [
    "Abebe Girma", "Sara Tesfaye", "Daniel Bekele", "Hanna Mekonnen", "Yonas Tadesse",
    "Lidya Alemu", "Samuel Haile", "Meron Solomon", "Kalkidan Fikru", "Nahom Getachew",
    "Bethlehem Ayele", "Eyasu Wolde", "Selam Tsegaye", "Mikias Abebe", "Rahel Girmay",
    "Tewodros Lemma", "Genet Assefa", "Bereket Mengistu", "Hiwot Zewdu", "Fikadu Kebede",
    "Amelia Desta", "Robel Shiferaw", "Mekdes Yohannes", "Zewditu Bekele", "Girma Chala",
    "Marta Nigussie", "Yared Solomon", "Betelhem Taye", "Dawit Alemayehu", "Tsion Berhane",
  ];
  const studentIds: number[] = [];
  for (let i = 0; i < names.length; i++) {
    const ref = `STU-${String(i + 1).padStart(3, "0")}`;
    const classroomId = classroomIds[i % classroomIds.length];
    const res = await q(
      `INSERT INTO students (name, student_id, classroom_id, parent_phone)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (student_id) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [names[i], ref, classroomId, `+25191100${String(i + 1).padStart(4, "0")}`],
    );
    studentIds.push(res.rows[0].id);
  }

  // ── Attendance history: last 14 days, weighted random ──
  const existing = await q(`SELECT count(*)::int AS n FROM attendance_logs`);
  if (existing.rows[0].n < 20) {
    for (let d = 14; d >= 0; d--) {
      const day = new Date();
      day.setDate(day.getDate() - d);
      if (day.getDay() === 0 || day.getDay() === 6) continue; // weekends off
      for (let i = 0; i < studentIds.length; i++) {
        const roll = Math.random();
        const status = roll > 0.12 ? "present" : roll > 0.05 ? "late" : "absent";
        const method = status === "absent" ? "manual" : roll > 0.4 ? "face" : "qr";
        const source = method === "face" ? "webcam" : method === "qr" ? "qr-terminal" : "manual";
        const marked = new Date(day);
        marked.setHours(status === "late" ? 8 : 7, 30 + Math.floor(Math.random() * 60), 0, 0);
        const confidence = method === "face" ? 0.62 + Math.random() * 0.36 : null;
        const classroomId = classroomIds[i % classroomIds.length];
        await q(
          `INSERT INTO attendance_logs (student_id, classroom_id, status, method, source, confidence, marked_at, created_at)
           SELECT $1,$2,$3,$4,$5,$6,$7,$7
           WHERE NOT EXISTS (
             SELECT 1 FROM attendance_logs WHERE student_id = $1 AND marked_at::date = $8::date
           )`,
          [studentIds[i], classroomId, status, method, source, confidence, marked.toISOString(), day.toISOString().slice(0, 10)],
        );
      }
    }
  }

  // ── QR badges for the first 12 students ──
  for (let i = 0; i < Math.min(12, studentIds.length); i++) {
    await q(
      `INSERT INTO qr_issues (student_id, classroom_id, token_hash, version, serial, issued_by_admin_id, label)
       SELECT $1,$2,$3,1,$4,$5,'id-card'
       WHERE NOT EXISTS (SELECT 1 FROM qr_issues WHERE student_id = $1 AND revoked = false)`,
      [studentIds[i], classroomIds[i % classroomIds.length], `seed-${Date.now()}-${i}`, `AX-SEED-${String(i + 1).padStart(4, "0")}`, adminId],
    );
  }

  // ── Seating map for first classroom ──
  const seatCount = await q(`SELECT count(*)::int AS n FROM classroom_seats WHERE classroom_id = $1`, [classroomIds[0]]);
  if (seatCount.rows[0].n === 0) {
    let idx = 0;
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {
        const studentId = idx < 10 ? studentIds[idx] : null;
        await q(
          `INSERT INTO classroom_seats (classroom_id, student_id, seat_label, row_idx, col_idx)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [classroomIds[0], studentId, `${String.fromCharCode(65 + r)}${c + 1}`, r, c],
        );
        idx++;
      }
    }
  }

  // ── SMS log samples ──
  const smsCount = await q(`SELECT count(*)::int AS n FROM sms_logs`);
  if (smsCount.rows[0].n === 0) {
    await q(
      `INSERT INTO sms_logs (student_id, parent_phone, message, status, provider, sent_at)
       VALUES ($1,'+251911000001','AttendX: Abebe Girma arrived late to class at 8:42 AM.','sent','simulation', now() - interval '1 day')`,
      [studentIds[0]],
    );
  }

  // ── System settings defaults ──
  await q(`INSERT INTO system_settings (key, value) VALUES ('confidenceThreshold', '0.72') ON CONFLICT (key) DO NOTHING`);

  // ── Phase 8 demo simulation dataset (structured school + escalation showcases) ──
  const phase8 = await seedPhase8(q, adminId);

  console.log("Seed complete:");
  console.log("  super admin → admin@attendx.app / admin1234");
  console.log("  teacher     → teacher@attendx.app / teach1234");
  console.log(`  ${classroomIds.length} classrooms, ${studentIds.length} students, attendance history, QR badges, seating map`);
  console.log(
    phase8.skipped
      ? "  Phase 8 dataset: already present (skipped — grade-9 sections exist)"
      : `  Phase 8 dataset: ${phase8.sections} sections, ${phase8.students} students, ${phase8.attendanceRows} attendance rows (report above)`,
  );

  await pool.end();
}

// ────────────────────────────────────────────────────────────────────
// Phase 8 — demo simulation dataset
//
// Adds a structured Ethiopian secondary school on top of the legacy demo
// rooms: 64 sections across grades 9-12 (16 per grade, letter F skipped BY
// DESIGN), ~2,300-3,500 students with deterministic names/phones, ~25 days
// of weekday attendance history, and seven DEMO- showcase students wired
// for the escalation engine demo (tier 3 / tier 2 fires live / tier 1 /
// late-heavy / improvement / paused / parent replied).
//
// Idempotence: the whole phase is one-shot per database (grade-9 classroom
// guard); every individual insert carries its own NOT EXISTS / ON CONFLICT
// guard, so partial states heal instead of duplicating.
// ────────────────────────────────────────────────────────────────────

/** Mirrors the `q` helper in main() (which casts params as any) — same style. */
type SeedQuery = (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;

interface Phase8Section {
  id: number;
  grade: number;
  letter: string;
  stream: "natural" | "social" | null;
  name: string;
}

interface Phase8StudentRow {
  name: string;
  studentId: string;
  classroomId: number;
  parentPhone: string;
  stream: string | null;
}

/** Deterministic PRNG (mulberry32) — replaces Math.random so re-runs are stable. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function seedPhase8(
  q: SeedQuery,
  adminId: number,
): Promise<{ sections: number; students: number; attendanceRows: number; skipped: boolean }> {
  // ── 0. Idempotence guard — seed at most once per database ──
  const p8Existing = await q(`SELECT count(*)::int AS n FROM classrooms WHERE grade = 9`);
  if (p8Existing.rows[0].n > 0) {
    console.log("Phase 8 seed skipped (grade-9 sections already present)");
    return { sections: 0, students: 0, attendanceRows: 0, skipped: true };
  }

  const rng = mulberry32(20260213);

  // ── 1. Classrooms — 64 structured sections (A..Q minus F, per school spec) ──
  const letters = ["A", "B", "C", "D", "E", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q"];
  const teachers = ["Ms. Hanna", "Mr. Daniel", "Ms. Marta", "Mr. Solomon", "Ms. Tigist"];
  const sections: Phase8Section[] = [];
  let teacherIdx = 0;
  for (const grade of [9, 10, 11, 12]) {
    for (let i = 0; i < letters.length; i++) {
      const letter = letters[i];
      // Grades 11/12: first 10 letters Natural stream, last 6 Social stream.
      const stream: "natural" | "social" | null = grade >= 11 ? (i < 10 ? "natural" : "social") : null;
      const streamLabel = stream === null ? "" : stream === "natural" ? "Natural" : "Social";
      const name = streamLabel ? `${grade}-${streamLabel}-${letter}` : `${grade}-${letter}`;
      const description = streamLabel
        ? `Grade ${grade} ${streamLabel} section ${letter}`
        : `Grade ${grade} section ${letter}`;
      const teacher = teachers[teacherIdx++ % teachers.length];
      // classrooms.name has no unique constraint — guard per row with NOT EXISTS.
      const res = await q(
        `INSERT INTO classrooms (name, description, teacher_name, grade, section, stream)
         SELECT $1,$2,$3,$4,$5,$6
         WHERE NOT EXISTS (SELECT 1 FROM classrooms WHERE name = $1)
         RETURNING id`,
        [name, description, teacher, grade, letter, stream],
      );
      let id: number;
      if (res.rows[0]) id = res.rows[0].id;
      else {
        const found = await q(`SELECT id FROM classrooms WHERE name = $1`, [name]);
        id = found.rows[0].id;
      }
      sections.push({ id, grade, letter, stream, name });
    }
  }

  // ── 2. Students — 7 showcase rows first, then 35-55 per section ──
  const firstNames = [
    "Abebe", "Kebede", "Tigist", "Meron", "Hanna", "Selam", "Dawit", "Yonas", "Samuel", "Meron",
    "Lidya", "Bethlehem", "Robel", "Kalkidan", "Nahom", "Genet", "Tewodros", "Hiwot", "Fikadu", "Mekdes",
    "Zewditu", "Girma", "Marta", "Betelhem", "Tsion", "Rahel", "Eyasu", "Amelia", "Bereket", "Meseret",
    "Fikir", "Nardos", "Yabsera", "Leul", "Semhal", "Bruk", "Eden", "Helen", "Mahlet", "Netsanet",
  ];
  const lastNames = [
    "Girma", "Tesfaye", "Bekele", "Mekonnen", "Tadesse", "Alemu", "Haile", "Solomon", "Fikru", "Getachew",
    "Ayele", "Wolde", "Tsegaye", "Abebe", "Girmay", "Lemma", "Assefa", "Mengistu", "Zewdu", "Kebede",
    "Desta", "Shiferaw", "Yohannes", "Chala", "Nigussie", "Taye", "Alemayehu", "Berhane", "Destaa", "Gebre",
  ];

  const showcaseSpecs: Array<{ studentId: string; name: string; classroom: string; phone: string }> = [
    { studentId: "DEMO-T3-001", name: "Bekele Zewdu", classroom: "12-Natural-A", phone: "+251911000701" },
    { studentId: "DEMO-T2-001", name: "Almaz Tadesse", classroom: "12-Natural-B", phone: "+251911000702" },
    { studentId: "DEMO-T1-001", name: "Hirut Girma", classroom: "11-Natural-A", phone: "+251911000703" },
    { studentId: "DEMO-LATE-001", name: "Yonas Kebede", classroom: "11-Social-L", phone: "+251911000704" },
    { studentId: "DEMO-IMPROVED-001", name: "Sara Alemu", classroom: "11-Social-M", phone: "+251911000705" },
    { studentId: "DEMO-PAUSED-001", name: "Dawit Solomon", classroom: "12-Social-L", phone: "+251911000706" },
    { studentId: "DEMO-REPLY-001", name: "Meron Haile", classroom: "12-Social-N", phone: "+251911000707" },
  ];
  const sectionsByName = new Map(sections.map((s): [string, Phase8Section] => [s.name, s]));

  let phoneCounter = 0; // global counter → distinct +2519 + 8 digits ("9xxxxxxxx") per student
  const groupCounts = { g9: 0, g10: 0, g11n: 0, g11s: 0, g12n: 0, g12s: 0 };
  const bumpGroup = (grade: number, stream: string | null): void => {
    if (grade === 9) groupCounts.g9++;
    else if (grade === 10) groupCounts.g10++;
    else if (grade === 11) groupCounts[stream === "natural" ? "g11n" : "g11s"]++;
    else groupCounts[stream === "natural" ? "g12n" : "g12s"]++;
  };

  // Showcases FIRST so their ids are definitely in the map built below.
  for (const spec of showcaseSpecs) {
    const section = sectionsByName.get(spec.classroom);
    if (!section) throw new Error(`Phase 8 seed: missing showcase classroom ${spec.classroom}`);
    await q(
      `INSERT INTO students (name, student_id, classroom_id, parent_phone, stream)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (student_id) DO NOTHING`,
      [spec.name, spec.studentId, section.id, spec.phone, section.stream],
    );
    bumpGroup(section.grade, section.stream);
  }

  const pending: Phase8StudentRow[] = [];
  for (const section of sections) {
    const count = 35 + Math.floor(rng() * 21); // 35..55 students per section (rng, deterministic)
    for (let n = 1; n <= count; n++) {
      // Names may repeat (real schools have duplicates) — uniqueness rides on student_id.
      const name = `${firstNames[Math.floor(rng() * firstNames.length)]} ${lastNames[Math.floor(rng() * lastNames.length)]}`;
      // STU-9A-001 / STU-10Q-042 for grades 9-10; STU-11NA-001 / STU-12SL-017 for 11-12.
      const streamLetter = section.stream === "natural" ? "N" : section.stream === "social" ? "S" : "";
      const studentId = `STU-${section.grade}${streamLetter}${section.letter}-${String(n).padStart(3, "0")}`;
      pending.push({
        name,
        studentId,
        classroomId: section.id,
        parentPhone: `+2519${String(10000000 + phoneCounter++)}`,
        stream: section.stream,
      });
      bumpGroup(section.grade, section.stream);
    }
  }

  // Small batches of 50 rows — never one giant transaction.
  for (let i = 0; i < pending.length; i += 50) {
    const batch = pending.slice(i, i + 50);
    const values: unknown[] = [];
    const placeholders = batch
      .map((row, idx) => {
        const base = idx * 5;
        values.push(row.name, row.studentId, row.classroomId, row.parentPhone, row.stream);
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5})`;
      })
      .join(",");
    await q(
      `INSERT INTO students (name, student_id, classroom_id, parent_phone, stream)
       VALUES ${placeholders}
       ON CONFLICT (student_id) DO NOTHING`,
      values,
    );
  }

  // Admin override demo: paused escalation with a documented medical reason.
  await q(
    `UPDATE students
     SET escalation_paused = TRUE,
         escalation_pause_reason = 'Documented medical leave — recovering from surgery (parent informed)',
         escalation_paused_at = now()
     WHERE student_id = $1`,
    ["DEMO-PAUSED-001"],
  );

  // One pass to map student_ids → DB ids (catches showcases + every batch, and
  // the legacy STU-001..030 rows which the phase-8 pattern below filters out).
  const studentMap = new Map<string, { id: number; classroomId: number }>();
  // NOTE: DEMO tier labels contain digits (T1/T2/T3) — [A-Z0-9]+ required.
  const phase8Pattern = /^(?:DEMO-[A-Z0-9]+-\d{3}|STU-(?:9|10)[A-Q]-\d{3}|STU-(?:11|12)[NS][A-Q]-\d{3})$/;
  const phase8Students: Array<{ key: string; id: number; classroomId: number }> = [];
  const allStudents = await q(
    `SELECT id, student_id, classroom_id, stream FROM students WHERE student_id LIKE 'STU-%' OR student_id LIKE 'DEMO-%'`,
  );
  for (const row of allStudents.rows) {
    studentMap.set(row.student_id, { id: row.id, classroomId: row.classroom_id });
    if (phase8Pattern.test(row.student_id)) {
      phase8Students.push({ key: row.student_id, id: row.id, classroomId: row.classroom_id });
    }
  }
  phase8Students.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)); // stable rng draw order

  // ── 3. Attendance history — 25 calendar days, weekdays only, batches of 450 ──
  // NOTE: attendance_logs has NO unique constraint to ON CONFLICT against, so
  // the protection is this row-count guard (re-runs after real usage skip)
  // plus the idempotent classroom/student guards above (a seeded database
  // never reaches this code again).
  let attendanceRows = 0;
  const attCount = await q(`SELECT count(*)::int AS n FROM attendance_logs`);
  if (attCount.rows[0].n < 2000) {
    const schoolDaysAsc: Date[] = [];
    for (let d = 24; d >= 0; d--) {
      const day = new Date();
      day.setDate(day.getDate() - d);
      day.setHours(12, 0, 0, 0); // noon-normalized so ISO day keys can't shift
      if (day.getDay() >= 1 && day.getDay() <= 5) schoolDaysAsc.push(day);
    }
    // desc index: 0 = most recent school day; "offset -k" = desc index k.
    const schoolDaysDesc = [...schoolDaysAsc].reverse();
    const dayKey = (day: Date): string => day.toISOString().slice(0, 10);
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);
    const withinLastCalDays = (day: Date, n: number): boolean => {
      const midnight = new Date(day);
      midnight.setHours(0, 0, 0, 0);
      return Math.round((todayMidnight.getTime() - midnight.getTime()) / 86400000) < n;
    };

    // T2 plan: five absences across the window — desc indices 2,4,6,8,10
    // (Dec 16/14/10/08/04). The third absence (Dec 10) is what triggers the
    // seeded tier-1 notice nine days ago; the escalation age gate (7d) then
    // lets tier 2 fire live on the engine's FIRST sweep.
    const t2Absent = new Set<string>();
    for (let idx = 2; idx <= 10 && t2Absent.size < 5; idx += 2) {
      t2Absent.add(dayKey(schoolDaysDesc[idx]));
    }

    // Showcase overrides (desc index counts school days back from today).
    // Audit rows below are POINT-IN-TIME records: counts reflect what the
    // engine would have seen at trigger date — rows "corrected" afterwards
    // (parent followed up, office fixed the entry) show present in final data.
    const showcasePlan = new Map<string, (day: Date, idx: number) => "present" | "late" | "absent">();
    // T3: absent every school day of the last ~12 calendar days (9 in a row,
    // Dec 08–18). Tier 3 fired Dec 16 (7 absences at the time); its per-tier
    // cooldown lifts Dec 23 → the urgent conversation re-fires LIVE.
    showcasePlan.set("DEMO-T3-001", (day) => (withinLastCalDays(day, 12) ? "absent" : "present"));
    showcasePlan.set("DEMO-T2-001", (day) => (t2Absent.has(dayKey(day)) ? "absent" : "present"));
    // T1: 3 absences at the Dec-14 notice (Dec 01/07/10); the Dec 01 + Dec 07
    // entries were corrected to present after the parent contacted the school
    // → 2 absences remain in the window → below warning, calm showcase.
    showcasePlan.set("DEMO-T1-001", (_day, idx) => (idx === 2 || idx === 6 ? "absent" : "present"));
    showcasePlan.set("DEMO-LATE-001", (day) => (withinLastCalDays(day, 8) ? "late" : "present"));
    // IMPROVED: notice (Dec 09) counted 3 absences (Dec 04/07/08); the
    // Nov 30–Dec 04 cluster was corrected after the parent followed up →
    // 2 absences in window + an 8-day healthy streak → ONE positive SMS live.
    showcasePlan.set("DEMO-IMPROVED-001", (_day, idx) => (idx === 8 || idx === 9 ? "absent" : "present"));
    // PAUSED: 6 absences all before Dec 13 — the seeded tier-2 concern that
    // triggered the admin override. Engine skips him while paused.
    showcasePlan.set("DEMO-PAUSED-001", (_day, idx) => (idx >= 6 && idx <= 16 && idx % 2 === 0 ? "absent" : "present"));
    showcasePlan.set("DEMO-REPLY-001", (_day, idx) => (idx === 3 || idx === 5 || idx === 8 || idx === 11 || idx === 14 ? "absent" : "present"));

    const attBatch: unknown[][] = [];
    const flushAttendance = async (): Promise<void> => {
      if (attBatch.length === 0) return;
      const values: unknown[] = [];
      const placeholders = attBatch
        .map((row, idx) => {
          const base = idx * 8;
          for (const v of row) values.push(v);
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8})`;
        })
        .join(",");
      await q(
        `INSERT INTO attendance_logs (student_id, classroom_id, status, method, source, confidence, marked_at, created_at)
         VALUES ${placeholders}`,
        values,
      );
      attendanceRows += attBatch.length;
      attBatch.length = 0;
    };

    for (const student of phase8Students) {
      const plan = showcasePlan.get(student.key);
      for (let idx = 0; idx < schoolDaysAsc.length; idx++) {
        const day = schoolDaysAsc[idx];
        const descIdx = schoolDaysAsc.length - 1 - idx;
        let status: "present" | "late" | "absent";
        if (plan) status = plan(day, descIdx);
        else {
          const p = rng(); // <0.92 present, <0.97 late, else absent
          status = p < 0.92 ? "present" : p < 0.97 ? "late" : "absent";
        }
        let method: string;
        let source: string;
        let confidence: number | null;
        if (status === "absent") {
          method = "manual";
          source = "manual";
          confidence = null;
        } else if (plan || rng() < 0.5) {
          // Showcases always come through the gate camera; regular students 50/50 face vs qr.
          method = "face";
          source = "gate-camera";
          confidence = 0.62 + rng() * 0.36;
        } else {
          method = "qr";
          source = "qr-terminal";
          confidence = null;
        }
        const marked = new Date(day);
        if (plan && status === "late") marked.setHours(8, 35, 0, 0); // showcase lates arrive ~08:35
        else {
          marked.setHours(7, 20, 0, 0);
          marked.setMinutes(20 + Math.floor(rng() * 50)); // 07:20–08:09, rolls over cleanly
        }
        const markedIso = marked.toISOString();
        attBatch.push([student.id, student.classroomId, status, method, source, confidence, markedIso, markedIso]);
        if (attBatch.length >= 450) await flushAttendance();
      }
    }
    await flushAttendance();
  } else {
    console.log(`Phase 8 attendance history skipped (attendance_logs already has ${attCount.rows[0].n} rows)`);
  }

  // ── 4. Escalation + SMS history for the showcases ──
  // DEMO-LATE-001 is deliberately absent here: his late-heavy tier 1 (plus the
  // improvement SMS and tier-2 progressions) fire live on the engine's first sweep.
  const insertShowcaseSms = async (
    dbStudentId: number,
    phone: string,
    message: string,
    status: string,
    daysAgo: number,
  ): Promise<number> => {
    const res = await q(
      `INSERT INTO sms_logs (student_id, parent_phone, message, status, provider, sent_at)
       SELECT $1,$2,$3,$4,'simulation', now() - ($5::int) * interval '1 day'
       WHERE NOT EXISTS (SELECT 1 FROM sms_logs WHERE student_id = $1 AND message = $3)
       RETURNING id`,
      [dbStudentId, phone, message, status, daysAgo],
    );
    if (res.rows[0]) return res.rows[0].id;
    const found = await q(
      `SELECT id FROM sms_logs WHERE student_id = $1 AND message = $2 ORDER BY id DESC LIMIT 1`,
      [dbStudentId, message],
    );
    return found.rows[0].id;
  };

  const escalationSpecs: Array<{
    key: string;
    tier: number;
    daysAgo: number;
    smsStatus: string;
    counts: string;
    message: string;
    parentReply?: string;
  }> = [
    {
      key: "DEMO-T3-001", tier: 3, daysAgo: 3, smsStatus: "delivered",
      counts: '{"absenceCount":7,"lateCount":0,"windowDays":30,"attendanceRate":56}',
      message: "AttendX URGENT: Bekele Zewdu's attendance requires immediate parent follow-up — 7 absences in 30 days. Please contact the school today.",
    },
    {
      key: "DEMO-T2-001", tier: 1, daysAgo: 9, smsStatus: "sent",
      counts: '{"absenceCount":3,"lateCount":0,"windowDays":30,"attendanceRate":75}',
      message: "AttendX notice: your child Almaz Tadesse has been absent 3 times in the last 30 days. Please follow up.",
    },
    {
      key: "DEMO-T1-001", tier: 1, daysAgo: 5, smsStatus: "sent",
      counts: '{"absenceCount":3,"lateCount":0,"windowDays":30,"attendanceRate":79}',
      message: "AttendX notice: your child Hirut Girma has been absent 3 times in the last 30 days. Please follow up.",
    },
    {
      // improvement_sms_sent_at stays NULL — engine sends its ONE positive SMS live.
      key: "DEMO-IMPROVED-001", tier: 1, daysAgo: 10, smsStatus: "delivered",
      counts: '{"absenceCount":3,"lateCount":0,"windowDays":30,"attendanceRate":73}',
      message: "AttendX notice: your child Sara Alemu has been absent 3 times in the last 30 days. Please follow up.",
    },
    {
      key: "DEMO-PAUSED-001", tier: 2, daysAgo: 6, smsStatus: "delivered",
      counts: '{"absenceCount":6,"lateCount":0,"windowDays":30,"attendanceRate":54}',
      message: "AttendX: this is a repeat notice — Dawit Solomon has now missed 6 days. Please contact the school office to discuss.",
    },
    {
      key: "DEMO-REPLY-001", tier: 1, daysAgo: 3, smsStatus: "delivered",
      counts: '{"absenceCount":5,"lateCount":0,"windowDays":30,"attendanceRate":69}',
      message: "AttendX notice: your child Meron Haile has been absent 5 times in the last 30 days. Please follow up.",
      parentReply: "Will bring her tomorrow. She was sick.",
    },
  ];

  for (const spec of escalationSpecs) {
    const showcase = showcaseSpecs.find((s) => s.studentId === spec.key);
    const student = studentMap.get(spec.key);
    if (!showcase || !student) continue;
    const smsLogId = await insertShowcaseSms(student.id, showcase.phone, spec.message, spec.smsStatus, spec.daysAgo);
    if (spec.parentReply !== undefined) {
      await q(
        `INSERT INTO attendance_escalations (student_id, tier, trigger_date, counts_at_trigger, sms_log_id, status, parent_reply, parent_replied_at)
         SELECT $1,$2, now() - ($3::int) * interval '1 day', $4::jsonb, $5, 'active', $6, now() - interval '2 days'
         WHERE NOT EXISTS (SELECT 1 FROM attendance_escalations WHERE student_id = $1 AND tier = $2)`,
        [student.id, spec.tier, spec.daysAgo, spec.counts, smsLogId, spec.parentReply],
      );
    } else {
      await q(
        `INSERT INTO attendance_escalations (student_id, tier, trigger_date, counts_at_trigger, sms_log_id, status)
         SELECT $1,$2, now() - ($3::int) * interval '1 day', $4::jsonb, $5, 'active'
         WHERE NOT EXISTS (SELECT 1 FROM attendance_escalations WHERE student_id = $1 AND tier = $2)`,
        [student.id, spec.tier, spec.daysAgo, spec.counts, smsLogId],
      );
    }
  }

  // ── 5. QR badges for the seven showcases ──
  for (const spec of showcaseSpecs) {
    const student = studentMap.get(spec.studentId);
    const section = sectionsByName.get(spec.classroom);
    if (!student || !section) continue;
    await q(
      `INSERT INTO qr_issues (student_id, classroom_id, token_hash, version, serial, issued_by_admin_id, label)
       SELECT $1,$2,$3,1,$4,$5,'id-card'
       WHERE NOT EXISTS (SELECT 1 FROM qr_issues WHERE student_id = $1 AND revoked = false)`,
      [student.id, section.id, `demo-p8-${spec.studentId}`, `AX-P8-${spec.studentId}`, adminId],
    );
  }

  // ── 6. Loud final report ──
  const g9 = sections.filter((s) => s.grade === 9).length;
  const g10 = sections.filter((s) => s.grade === 10).length;
  const g11n = sections.filter((s) => s.grade === 11 && s.stream === "natural").length;
  const g11s = sections.filter((s) => s.grade === 11 && s.stream === "social").length;
  const g12n = sections.filter((s) => s.grade === 12 && s.stream === "natural").length;
  const g12s = sections.filter((s) => s.grade === 12 && s.stream === "social").length;
  const totalStudents = groupCounts.g9 + groupCounts.g10 + groupCounts.g11n + groupCounts.g11s + groupCounts.g12n + groupCounts.g12s;

  console.log("══════════════════════════════════════════════════════");
  console.log("  PHASE 8 DEMO DATASET SEEDED");
  console.log("══════════════════════════════════════════════════════");
  console.log(`  Classrooms: ${sections.length} sections (16 per grade 9-12)`);
  console.log(`    Grade 9: ${g9} | Grade 10: ${g10}`);
  console.log(`    Grade 11: ${g11n} Natural + ${g11s} Social | Grade 12: ${g12n} Natural + ${g12s} Social`);
  console.log(`  Students: ${totalStudents} (grades 9-10: ${groupCounts.g9 + groupCounts.g10}, 11-Natural: ${groupCounts.g11n}, 11-Social: ${groupCounts.g11s}, 12-Natural: ${groupCounts.g12n}, 12-Social: ${groupCounts.g12s})`);
  console.log(`  Attendance rows seeded: ${attendanceRows}`);
  console.log("");
  console.log("  SHOWCASE STUDENTS:");
  console.log("  DEMO-T3-001 | Bekele Zewdu | TIER 3 (urgent) | 12-Natural-A | 9 school days absent in a row — tier-3 fired Dec 16, re-fires Dec 23 when cooldown lifts");
  console.log("  DEMO-T2-001 | Almaz Tadesse | TIER 2 (concern, fires live) | 12-Natural-B | notice 9d ago (3 absences) → age gate 7d passed → tier-2 fires on first sweep");
  console.log("  DEMO-T1-001 | Hirut Girma | TIER 1 (notice) | 11-Natural-A | 3 absences at notice, 2 corrected after parent contact → calm tier-1 showcase");
  console.log("  DEMO-LATE-001 | Yonas Kebede | TIER 1 via LATES (fires live) | 11-Social-L | 5 lates/30d, 0 absences — proves late threshold works");
  console.log("  DEMO-IMPROVED-001 | Sara Alemu | IMPROVEMENT (fires live) | 11-Social-M | notice 10d ago → absence cluster corrected → 8-day healthy streak → ONE positive SMS");
  console.log("  DEMO-PAUSED-001 | Dawit Solomon | PAUSED (admin override) | 12-Social-L | 6 absences → concern Dec 13 → paused with documented medical reason — engine skips him");
  console.log("  DEMO-REPLY-001 | Meron Haile | PARENT REPLIED | 12-Social-N | notice 3d ago → reply logged on the escalation → concern progresses Dec 23 if absences persist");
  console.log("  Search for any DEMO- id in the Students page search box to demo live.");

  return { sections: sections.length, students: totalStudents, attendanceRows, skipped: false };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
