import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type HeatmapReport, type ReportSummary, type EscalationCase, type EscalationSummary, type ScanQualityReport, type SaturdayAttendanceResponse } from "@/lib/api";
import { GlowCard, SectionTitle, StatusBadge, MeshBackground, GlowEmpty, StatusDot } from "@/components/gx/Primitives";
import { ChartSkeleton, GlowSkeleton } from "@/components/gx/Skeletons";
import { MiniStatusStrip } from "@/components/gx/CalendarHeatmap";
import { useToast } from "@/hooks/use-toast";
import { motion } from "framer-motion";
import { Download, Filter, FileText, Flame, Printer, Loader2, TrendingUp, AlertTriangle, RefreshCw, CheckCircle2, Camera, CalendarDays,
} from "lucide-react";
import { format } from "date-fns";
import {
  ResponsiveContainer, AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from "recharts";
/* jsPDF + autotable load only when Export PDF is pressed (see exportPdf),
   not just to open Reports. */
/**
 * REPORTS & ANALYTICS — records, the attendance confidence heatmap
 * (per-classroom, per-student drill-down), and the branded "insane" PDF export.
 */

type Tab = "records" | "heatmap" | "insights" | "escalations" | "saturday";

const BASE = import.meta.env.BASE_URL ?? "/";

async function authGet<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}api${path}`, { headers: { Authorization: `Bearer ${localStorage.getItem("ft_token")}` } });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json() as Promise<T>;
}

interface AttendanceRecord {
  id: number;
  studentName: string;
  classroomName: string | null;
  status: string;
  method: string;
  markedAt: string;
  notes: string | null;
}

/** Snapshot all recharts SVGs on the page into PNG data URLs. */
function snapshotCharts(): string[] {
  const out: string[] = [];
  for (const svg of Array.from(document.querySelectorAll(".recharts-wrapper svg"))) {
    try {
      const clone = svg.cloneNode(true) as SVGElement;
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      const rect = svg.getBoundingClientRect();
      const w = Math.max(400, Math.round(rect.width) || 600);
      const h = Math.max(220, Math.round(rect.height) || 300);
      clone.setAttribute("width", String(w));
      clone.setAttribute("height", String(h));
      const xml = new XMLSerializer().serializeToString(clone);
      const img = new Image();
      const url = "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(xml)));
      const canvas = document.createElement("canvas");
      canvas.width = w * 2;
      canvas.height = h * 2;
      // sync draw after load
      const dataUrl = url;
      const imgSync = document.createElement("img");
      // Fire and wait async — but jsPDF flow awaits via promise
      const promise = new Promise<string>((resolve) => {
        imgSync.onload = () => {
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#0d0515";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(imgSync, 0, 0, canvas.width, canvas.height);
          }
          resolve(canvas.toDataURL("image/png"));
        };
        imgSync.onerror = () => resolve("");
        imgSync.src = dataUrl;
      });
      void img;
      out.push(promise as unknown as string);
    } catch {
      /* skip chart */
    }
  }
  return out;
}

async function exportPdf(summary: ReportSummary, classroomName: string) {
  const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([
    import("jspdf"),
    import("jspdf-autotable"),
  ]);
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const W = doc.internal.pageSize.getWidth();

  // ── Branded cover ──
  doc.setFillColor(13, 5, 21);
  doc.rect(0, 0, W, 420, "F");
  doc.setFillColor(40, 12, 90);
  doc.circle(W - 80, 80, 160, "F");
  doc.setFillColor(90, 30, 180);
  doc.circle(30, 380, 130, "F");

  doc.setTextColor(200, 160, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(40);
  doc.text("ATTEND", 60, 190);
  const w1 = doc.getTextWidth("ATTEND");
  doc.setTextColor(139, 146, 160);
  doc.text("X", 60 + w1, 190);

  doc.setFontSize(12);
  doc.setTextColor(140, 120, 180);
  doc.setFont("helvetica", "normal");
  doc.text("COMMAND CENTER — ATTENDANCE INTELLIGENCE REPORT", 60, 218);

  doc.setFontSize(22);
  doc.setTextColor(255, 255, 255);
  doc.text(`${classroomName}`, 60, 270);
  doc.setFontSize(11);
  doc.setTextColor(160, 150, 190);
  doc.text(`${format(new Date(summary.from), "MMM d, yyyy")}  —  ${format(new Date(summary.to), "MMM d, yyyy")}`, 60, 292);
  doc.text(`Generated ${format(new Date(summary.generatedAt), "MMM d, yyyy HH:mm")}`, 60, 310);
  doc.text(`Prepared by AttendX — Addis Ababa`, 60, 340);

  // ── Chart snapshots (current page charts) ──
  doc.addPage();
  doc.setTextColor(30);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Trend", 40, 50);
  const snaps = snapshotCharts();
  const pngs = await Promise.all(snaps);
  let y = 60;
  for (const png of pngs.slice(0, 2)) {
    if (!png) continue;
    doc.addImage(png, "PNG", 40, y, W - 80, ((W - 80) * 9) / 16);
    y += ((W - 80) * 9) / 16 + 30;
    if (y > 500) break;
  }

  // ── School-wide summary table ──
  autoTable(doc, {
    startY: y + 10,
    head: [["Metric", "Value"]],
    body: [
      ["Marked records", String(summary.totals.marked)],
      ["Present", String(summary.totals.present)],
      ["Late", String(summary.totals.late)],
      ["Absent", String(summary.totals.absent)],
      ["Unique students", `${summary.uniqueStudents} / ${summary.totalStudents}`],
      ["Face scans", String(summary.methodBreakdown["face"] ?? 0)],
      ["QR scans", String(summary.methodBreakdown["qr"] ?? 0)],
      ["Manual marks", String(summary.methodBreakdown["manual"] ?? 0)],
    ],
    styles: { fontSize: 9 },
    headStyles: { fillColor: [90, 30, 180] },
  });

  // ── Classroom breakdown ──
  autoTable(doc, {
    head: [["Classroom", "Present", "Late", "Absent", "Rate"]],
    body: summary.classrooms.map((c) => [
      c.classroomName,
      String(c.present),
      String(c.late),
      String(c.absent),
      `${Math.round(c.rate * 100)}%`,
    ]),
    styles: { fontSize: 9 },
    headStyles: { fillColor: [30, 160, 110] },
    startY: (doc as any).lastAutoTable?.finalY ? (doc as any).lastAutoTable.finalY + 24 : undefined,
  });

  // ── Daily trend table ──
  autoTable(doc, {
    head: [["Day", "Present", "Late", "Absent"]],
    body: summary.daily.map((d) => [d.day, String(d.present), String(d.late), String(d.absent)]),
    styles: { fontSize: 8 },
    headStyles: { fillColor: [60, 40, 110] },
  });

  doc.save(`attendx-report-${summary.from}_to_${summary.to}.pdf`);
}

/** Honest query-failure panel (never look like an empty state). */
function QueryErrorBox({ title, message, onRetry }: { title: string; message: string; onRetry: () => void }) {
  return (
    <div
      className="gx-empty-tint flex flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-6 py-8 text-center"
      role="alert"
    >
      <AlertTriangle className="w-6 h-6 text-destructive shrink-0" />
      <div>
        <p className="text-sm font-medium text-destructive">{title}</p>
        <p className="mt-1 text-xs text-muted-foreground">{message}</p>
      </div>
      <button type="button" onClick={onRetry} className="st-badge st-badge-slate px-4 py-2">
        Retry
      </button>
    </div>
  );
}

/**
 * Phase 8 Section 5.4 — bulk-scan quality per camera device.
 * Aggregates brightness telemetry + commit/review/skip outcomes so patterns
 * like "this gate camera consistently underperforms in morning glare" surface
 * as actionable rows. Null values mean the device never sent brightness data
 * (honest absence, never guessed).
 */
function ScanQualityPanel() {
  const [days, setDays] = useState(14);
  const { data, isLoading, isError, refetch } = useQuery<ScanQualityReport>({
    queryKey: ["scan-quality", days],
    queryFn: () => api.scanQuality(days),
  });

  return (
    <div className="mt-6 border-t border-foreground/10 pt-5">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h3 className="text-sm font-semibold gx-gradient-text flex items-center gap-2">
            <Camera size={13} className="text-cyan-400" /> Bulk-scan quality by camera
          </h3>
          <p className="text-[10px] text-foreground/30 mt-1">
            Lighting + accuracy hardening telemetry. Consensus frames required &amp; overlap (IoU) limit are admin-tunable in Operations → Review settings.
          </p>
        </div>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="bg-muted border border-purple-500/15 rounded-lg px-2.5 py-1.5 text-xs text-foreground/70">
          <option value={7}>Last 7 days</option>
          <option value={14}>Last 14 days</option>
          <option value={28}>Last 28 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      </div>
      {isLoading ? (
        <GlowSkeleton className="h-28" />
      ) : isError ? (
        <QueryErrorBox title="Failed to load scan quality" message="Try again" onRetry={() => void refetch()} />
      ) : !data?.devices.length ? (
        <GlowEmpty icon={<Camera size={22} />} title="No bulk-scan batches yet" hint="Phone/camera nodes feed this report as they scan." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[9px] text-foreground/30 border-b border-foreground/10">
                <th className="px-3 py-2">Device</th>
                <th className="px-3 py-2 text-center">Batches</th>
                <th className="px-3 py-2 text-center">Detected</th>
                <th className="px-3 py-2 text-center">Committed</th>
                <th className="px-3 py-2 text-center">To review</th>
                <th className="px-3 py-2 text-center">Overlap contested</th>
                <th className="px-3 py-2 text-center">Avg brightness</th>
                <th className="px-3 py-2 text-center">Low-light share</th>
                <th className="px-3 py-2 text-center">Commit rate</th>
                <th className="px-3 py-2 text-center">Last batch</th>
              </tr>
            </thead>
            <tbody>
              {data.devices.map((d) => (
                <tr key={d.deviceId} className="border-b border-foreground/10 hover:bg-purple-500/5">
                  <td className="px-3 py-2 text-foreground/80 font-mono">{d.deviceId}</td>
                  <td className="px-3 py-2 text-center font-mono text-foreground/50">{d.batches}</td>
                  <td className="px-3 py-2 text-center font-mono text-foreground/50">{d.detected}</td>
                  <td className="px-3 py-2 text-center font-mono text-emerald-400">{d.committed}</td>
                  <td className="px-3 py-2 text-center font-mono text-amber-400">{d.reviewQueued}</td>
                  <td className="px-3 py-2 text-center font-mono text-foreground/50">{d.overlapSuppressed}</td>
                  <td className="px-3 py-2 text-center font-mono">
                    {d.avgBrightness != null ? (
                      <span className={d.avgBrightness < 60 ? "text-red-400" : d.avgBrightness < 110 ? "text-amber-400" : "text-emerald-400"}>
                        {d.avgBrightness.toFixed(0)}/255
                      </span>
                    ) : <span className="text-foreground/20">no data</span>}
                  </td>
                  <td className="px-3 py-2 text-center font-mono">
                    {d.lowLightShare != null ? `${Math.round(d.lowLightShare * 100)}%` : <span className="text-foreground/20">—</span>}
                  </td>
                  <td className="px-3 py-2 text-center font-mono">
                    {d.commitRate != null ? `${(d.commitRate * 100).toFixed(0)}%` : <span className="text-foreground/20">—</span>}
                  </td>
                  <td className="px-3 py-2 text-center font-mono text-[10px] text-foreground/40">
                    {d.lastBatchAt ? format(new Date(d.lastBatchAt), "MMM d HH:mm") : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function ReportsPage() {
  const { toast } = useToast();
  const [tab, setTab] = useState<Tab>("records");
  const [date, setDate] = useState<string>(new Date().toISOString().split("T")[0]);
  const [classroomId, setClassroomId] = useState<string>("all");
  const [status, setStatus] = useState<string>("all");
  const [heatmapDays, setHeatmapDays] = useState(42);
  // ── Phase 8: escalation dashboard state ──
  const [escTier, setEscTier] = useState<string>("all");
  const [escSort, setEscSort] = useState<string>("tier_desc");
  const [resolving, setResolving] = useState<EscalationCase | null>(null);
  const [resolveNote, setResolveNote] = useState("");
  const [sweepRunning, setSweepRunning] = useState(false);

  const { data: classrooms } = useQuery({
    queryKey: ["classrooms"],
    queryFn: () => authGet<Array<{ id: number; name: string }>>("/classrooms"),
  });

  const { data: records, isLoading: recordsLoading, isError: recordsError, error: recordsErr, refetch: refetchRecords } = useQuery<AttendanceRecord[]>({
    queryKey: ["attendance", date, classroomId, status],
    queryFn: () => authGet(`/attendance?date=${date}&${classroomId !== "all" ? `classroomId=${classroomId}&` : ""}${status !== "all" ? `status=${status}` : ""}`),
    enabled: tab === "records",
  });

  const { data: heatmap, isLoading: heatmapLoading, isError: heatmapError, error: heatmapErr, refetch: refetchHeatmap } = useQuery<HeatmapReport>({
    queryKey: ["heatmap-report", classroomId, heatmapDays],
    queryFn: () => api.heatmapReport(classroomId === "all" ? null : Number(classroomId), heatmapDays),
    enabled: tab === "heatmap",
  });

  // ── Phase 10: Saturday Attendance (only has_saturday_class classrooms) ──
  const { data: saturday, isLoading: saturdayLoading, refetch: refetchSaturday } = useQuery<SaturdayAttendanceResponse>({
    queryKey: ["saturday-attendance"],
    queryFn: () => api.saturdayAttendance(8),
    enabled: tab === "saturday",
  });

  const weekAgo = useMemo(() => new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10), []);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const { data: summary, isLoading: summaryLoading, isError: summaryError, error: summaryErr, refetch: refetchSummary } = useQuery<ReportSummary>({
    queryKey: ["report-summary", weekAgo, today],
    queryFn: () => api.reportSummary(weekAgo, today),
  });

  // ── Phase 8: escalation dashboard ──
  const { data: escSummary, refetch: refetchEscSummary } = useQuery<EscalationSummary>({
    queryKey: ["escalation-summary"],
    queryFn: () => api.escalationSummary(),
  });
  const { data: escalations, isLoading: escalationsLoading, isError: escalationsError, error: escalationsErr, refetch: refetchEscalations } = useQuery<EscalationCase[]>({
    queryKey: ["escalations", escTier, escSort],
    queryFn: () => api.escalations({ tier: escTier !== "all" ? Number(escTier) : undefined, status: "active", sort: escSort }),
    enabled: tab === "escalations",
  });

  const resolveCase = async () => {
    if (!resolving) return;
    try {
      await api.resolveEscalation(resolving.id, resolveNote);
      toast({ title: "Marked resolved", description: `${resolving.studentName} — intervention logged with your name and time.` });
      setResolving(null);
      setResolveNote("");
      void refetchEscalations();
      void refetchEscSummary();
    } catch (e: any) {
      toast({ title: "Resolve failed", description: e.message, variant: "destructive" });
    }
  };

  const runSweep = async () => {
    setSweepRunning(true);
    try {
      const result = await api.runEscalationSweep(true);
      toast({
        title: "Escalation sweep complete",
        description: `T${result.tier1Fired}/T${result.tier2Fired}/T${result.tier3Fired} fired, ${result.improvementSent} improvement, ${result.digestSent} digest, ${result.skippedPaused} paused`,
      });
      void refetchEscalations();
      void refetchEscSummary();
    } catch (e: any) {
      toast({ title: "Sweep failed", description: e.message, variant: "destructive" });
    } finally {
      setSweepRunning(false);
    }
  };

  const presentCount = records?.filter((r) => r.status === "present").length || 0;
  const lateCount = records?.filter((r) => r.status === "late").length || 0;
  const absentCount = records?.filter((r) => r.status === "absent").length || 0;

  const exportCSV = () => {
    if (!records || records.length === 0) return;
    const headers = ["Student Name", "Classroom", "Status", "Method", "Date/Time", "Notes"];
    const csvContent = [
      headers.join(","),
      ...records.map((r) => [
        `"${r.studentName}"`,
        `"${r.classroomName || ""}"`,
        r.status,
        r.method,
        format(new Date(r.markedAt), "yyyy-MM-dd HH:mm:ss"),
        `"${r.notes || ""}"`,
      ].join(",")),
    ].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    link.setAttribute("href", URL.createObjectURL(blob));
    link.setAttribute("download", `attendance_export_${date}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handlePdf = async () => {
    if (!summary) return;
    toast({ title: "Building PDF report…", description: "Capturing charts and tables." });
    try {
      const scope = classroomId === "all" ? "School-Wide" : classrooms?.find((c) => c.id === Number(classroomId))?.name ?? "Classroom";
      await exportPdf(summary, scope);
      toast({ title: "PDF exported", description: "Branded report saved to downloads." });
    } catch (e: any) {
      toast({ title: "PDF failed", description: e.message, variant: "destructive" });
    }
  };

  const heatmapGrid = heatmap?.days ?? [];

  return (
    <div className="relative">
      <MeshBackground />
      <div className="relative z-10 space-y-5 max-w-7xl mx-auto">
        <div className="gx-page-header flex flex-col sm:flex-row justify-between gap-4 items-start sm:items-center">
          <SectionTitle className="gx-title-gradient" sub="Confidence heatmaps, streaks & branded exports">
            Reports & analytics
          </SectionTitle>
          <div className="flex gap-2">
            <button
              onClick={exportCSV}
              disabled={!records?.length}
              className="st-badge st-badge-slate px-4 py-2 disabled:opacity-40"
            >
              <Download size={12} /> CSV
            </button>
            <button
              onClick={handlePdf}
              disabled={summaryLoading}
              className="gx-btn-accent gx-gradient-pan inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 disabled:pointer-events-none"
            >
              {summaryLoading ? <Loader2 size={12} className="animate-spin" /> : <FileText size={12} />} PDF report
            </button>
          </div>
        </div>

        {/* tabs */}
        <div className="flex items-center gap-1 p-1 rounded-xl bg-muted border border-foreground/10 w-fit flex-wrap">
          {([
            { id: "records", label: "Daily records", icon: FileText },
            { id: "saturday", label: "Saturday classes", icon: CalendarDays },
            { id: "heatmap", label: "Confidence heatmap", icon: Flame },
            { id: "escalations", label: "Escalations", icon: AlertTriangle },
            { id: "insights", label: "Insights", icon: TrendingUp },
          ] as const).map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium transition-all ${
                tab === t.id ? "gx-nav-pill text-purple-200" : "text-foreground/40 hover:text-foreground/70"
              }`}
            >
              <t.icon size={13} /> {t.label}
            </button>
          ))}
        </div>

        {/* filters */}
        {tab !== "escalations" && (
        <GlowCard variant="gradient" className="p-4">
          <div className="flex flex-col sm:flex-row gap-4 items-end sm:items-center">
            <div className="flex items-center gap-2 text-foreground/40">
              <Filter className="w-4 h-4" />
              <span className="text-sm font-medium">Filters:</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 w-full sm:w-auto flex-1">
              {tab === "records" && (
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="bg-muted border border-purple-500/15 rounded-lg px-3 py-2 text-sm text-foreground/70"
                />
              )}
              <select
                value={classroomId}
                onChange={(e) => setClassroomId(e.target.value)}
                className="bg-muted border border-purple-500/15 rounded-lg px-3 py-2 text-sm text-foreground/70"
              >
                <option value="all">All Classrooms</option>
                {classrooms?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              {tab === "heatmap" ? (
                <select
                  value={heatmapDays}
                  onChange={(e) => setHeatmapDays(Number(e.target.value))}
                  className="bg-muted border border-purple-500/15 rounded-lg px-3 py-2 text-sm text-foreground/70"
                >
                  <option value={14}>Last 14 days</option>
                  <option value={28}>Last 28 days</option>
                  <option value={42}>Last 42 days</option>
                  <option value={90}>Last 90 days</option>
                </select>
              ) : (
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                  className="bg-muted border border-purple-500/15 rounded-lg px-3 py-2 text-sm text-foreground/70"
                >
                  <option value="all">All Statuses</option>
                  <option value="present">Present</option>
                  <option value="late">Late</option>
                  <option value="absent">Absent</option>
                </select>
              )}
            </div>
          </div>
        </GlowCard>
        )}

        {/* ── ESCALATIONS TAB (Phase 8) ── */}
        {tab === "escalations" && (
          <div className="space-y-4">
            {/* summary cards */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
              {[
                { label: "Tier 1 — Notice", value: escSummary?.tier1 ?? 0, cls: "text-foreground/80", tone: "st-badge-slate" },
                { label: "Tier 2 — Concern", value: escSummary?.tier2 ?? 0, cls: "text-amber-400", tone: "st-badge-amber" },
                { label: "Tier 3 — Urgent", value: escSummary?.tier3 ?? 0, cls: "text-red-400", tone: "st-badge-red" },
                { label: "Parent replied", value: escSummary?.parentReplied ?? 0, cls: "text-emerald-400", tone: "st-badge-green" },
                { label: "Resolved this week", value: escSummary?.resolvedThisWeek ?? 0, cls: "text-foreground/70", tone: "st-badge-slate" },
                { label: "Paused", value: escSummary?.paused ?? 0, cls: "text-foreground/50", tone: "st-badge-slate" },
              ].map((c) => (
                <GlowCard key={c.label} variant="gradient" className="gx-stat p-3 text-center">
                  <p className={`text-2xl font-bold counter-num ${c.cls}`}>{c.value}</p>
                  <p className="text-[9px] text-foreground/30 font-medium mt-1 leading-tight">{c.label}</p>
                </GlowCard>
              ))}
            </div>

            <GlowCard variant="gradient">
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-foreground/10">
                <div>
                  <h3 className="text-sm font-semibold gx-gradient-text">Escalation dashboard — students currently in each tier</h3>
                  <p className="text-[10px] text-foreground/30 mt-1">One-click "mark resolved" logs who resolved it and when — a trackable intervention workflow, not fire-and-forget SMS.</p>
                </div>
                <div className="flex items-center gap-2">
                  <select value={escTier} onChange={(e) => setEscTier(e.target.value)} className="bg-muted border border-purple-500/15 rounded-lg px-2.5 py-1.5 text-xs text-foreground/70">
                    <option value="all">All tiers</option>
                    <option value="3">Tier 3 — Urgent</option>
                    <option value="2">Tier 2 — Concern</option>
                    <option value="1">Tier 1 — Notice</option>
                  </select>
                  <select value={escSort} onChange={(e) => setEscSort(e.target.value)} className="bg-muted border border-purple-500/15 rounded-lg px-2.5 py-1.5 text-xs text-foreground/70">
                    <option value="tier_desc">Highest tier first</option>
                    <option value="tier_asc">Lowest tier first</option>
                    <option value="recent">Recently triggered</option>
                    <option value="oldest">Longest open</option>
                    <option value="name">Name A–Z</option>
                  </select>
                  <button onClick={runSweep} disabled={sweepRunning} className="st-badge st-badge-amber px-3 py-1.5">
                    {sweepRunning ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />} Run sweep now
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto max-h-[480px] overflow-y-auto">
                {escalationsLoading ? (
                  <div className="p-4 space-y-2">{Array(6).fill(0).map((_, i) => <GlowSkeleton key={i} className="h-9 !rounded-md" />)}</div>
                ) : escalationsError ? (
                  <div className="p-4">
                    <QueryErrorBox title="Failed to load escalations" message={escalationsErr instanceof Error ? escalationsErr.message : "Unknown error"} onRetry={() => void refetchEscalations()} />
                  </div>
                ) : !escalations?.length ? (
                  <GlowEmpty icon={<AlertTriangle size={24} />} title="No active escalation cases" hint="Students cross thresholds as the daily engine evaluates rolling absence/late counts. Run the sweep to evaluate now." />
                ) : (
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-card">
                      <tr className="gx-table-head text-left text-[10px] text-foreground/35">
                        <th className="px-4 py-3">Tier</th>
                        <th className="px-4 py-3">Student</th>
                        <th className="px-4 py-3">Class / stream</th>
                        <th className="px-4 py-3">Counts at trigger</th>
                        <th className="px-4 py-3">Open</th>
                        <th className="px-4 py-3">SMS</th>
                        <th className="px-4 py-3">Parent</th>
                        <th className="px-4 py-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {escalations.map((c) => (
                        <tr key={c.id} className="border-t border-foreground/10 hover:bg-purple-500/5">
                          <td className="px-4 py-2.5">
                            <span className={`st-badge ${c.tier === 3 ? "st-badge-red" : c.tier === 2 ? "st-badge-amber" : "st-badge-slate"}`}>
                              T{c.tier} {c.tier === 3 ? "urgent" : c.tier === 2 ? "concern" : "notice"}
                            </span>
                          </td>
                          <td className="px-4 py-2.5">
                            <p className="text-foreground/80">{c.studentName}</p>
                            <p className="text-[10px] font-mono text-foreground/30">{c.studentRef}</p>
                          </td>
                          <td className="px-4 py-2.5 text-foreground/40 text-xs">
                            <div className="flex items-center gap-1 flex-wrap">
                              {c.classroomName ?? "—"}
                              {c.stream && <span className="st-badge st-badge-cyan">{c.stream === "natural" ? "Natural" : "Social"}</span>}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 font-mono text-xs text-foreground/50">
                            {c.countsAtTrigger?.absenceCount ?? 0} abs / {c.countsAtTrigger?.lateCount ?? 0} late
                            {c.countsAtTrigger?.attendanceRate != null && <span className="text-foreground/30"> · {c.countsAtTrigger.attendanceRate}%</span>}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-xs text-foreground/50">{c.daysOpen}d</td>
                          <td className="px-4 py-2.5">{c.smsStatus ? <StatusBadge value={c.smsStatus} /> : <span className="text-foreground/20">—</span>}</td>
                          <td className="px-4 py-2.5">
                            {c.escalationPaused ? (
                              <span className="st-badge st-badge-amber" title={c.escalationPauseReason ?? ""}>paused</span>
                            ) : c.parentReply ? (
                              <span className="st-badge st-badge-green" title={c.parentReply}>replied</span>
                            ) : (
                              <span className="text-foreground/25 text-xs">no response</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              className="st-badge st-badge-green px-3 py-1.5"
                              onClick={() => { setResolving(c); setResolveNote(""); }}
                            >
                              <CheckCircle2 size={11} /> Mark resolved
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </GlowCard>

            {resolving && (
              <div className="fixed inset-0 z-40 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setResolving(null)}>
                <div className="bg-card border border-foreground/15 rounded-2xl p-5 w-full max-w-sm space-y-3" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Resolve escalation">
                  <h4 className="text-sm font-semibold text-foreground/85">Resolve — {resolving.studentName}</h4>
                  <p className="text-[11px] text-foreground/40">Logs your name and the timestamp against this escalation: the parent followed up, the case is closed.</p>
                  <textarea
                    value={resolveNote}
                    onChange={(e) => setResolveNote(e.target.value)}
                    rows={3}
                    placeholder="Optional note — e.g. parent called, meeting scheduled Friday"
                    className="w-full bg-muted border border-purple-500/15 rounded-lg p-2.5 text-xs text-foreground/80 focus:outline-none focus:border-purple-500/45"
                  />
                  <div className="flex justify-end gap-2">
                    <button className="st-badge st-badge-slate px-3 py-1.5" onClick={() => setResolving(null)}>Cancel</button>
                    <button className="st-badge st-badge-green px-3 py-1.5" onClick={resolveCase}>
                      <CheckCircle2 size={11} /> Confirm resolved
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── RECORDS TAB ── */}
        {tab === "records" && (
          <GlowCard variant="gradient">
            <div className="grid grid-cols-4 border-b border-foreground/10">
              {[
                { label: "Present", value: presentCount, cls: "text-emerald-400" },
                { label: "Late", value: lateCount, cls: "text-amber-400" },
                { label: "Absent", value: absentCount, cls: "text-red-400" },
                { label: "Total Logs", value: records?.length || 0, cls: "text-foreground/70" },
              ].map((s) => (
                <div key={s.label} className="p-4 text-center border-r border-foreground/10 last:border-0">
                  <p className={`text-2xl font-bold counter-num ${s.cls}`}>{s.value}</p>
                  <p className="text-[10px] text-foreground/30 font-medium mt-1">{s.label}</p>
                </div>
              ))}
            </div>
            <div className="overflow-x-auto max-h-[480px] overflow-y-auto">
              {recordsLoading ? (
                <div className="p-4 space-y-2">
                  {Array(8).fill(0).map((_, i) => <GlowSkeleton key={i} className="h-9 !rounded-md" />)}
                </div>
              ) : recordsError ? (
                <div className="p-4">
                  <QueryErrorBox
                    title="Failed to load attendance records"
                    message={recordsErr instanceof Error ? recordsErr.message : "Unknown error"}
                    onRetry={() => void refetchRecords()}
                  />
                </div>
              ) : !records?.length ? (
                <GlowEmpty icon={<FileText size={24} />} title="No attendance records for these filters" />
              ) : (
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-card">
                    <tr className="gx-table-head text-left text-[10px] text-foreground/35">
                      <th className="px-4 py-3">Student</th>
                      <th className="px-4 py-3">Classroom</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Method</th>
                      <th className="px-4 py-3">Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {records.map((record) => (
                      <tr key={record.id} className="border-t border-foreground/10 hover:bg-purple-500/5">
                        <td className="px-4 py-2.5 text-foreground/80">{record.studentName}</td>
                        <td className="px-4 py-2.5 text-foreground/40">{record.classroomName || "Unassigned"}</td>
                        <td className="px-4 py-2.5"><StatusBadge value={record.status} /></td>
                        <td className="px-4 py-2.5"><StatusBadge value={record.method} /></td>
                        <td className="px-4 py-2.5 text-foreground/40 font-mono text-xs">{format(new Date(record.markedAt), "h:mm a")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </GlowCard>
        )}

        {/* ── HEATMAP TAB ── */}
                {/* ── SATURDAY CLASSES TAB (Phase 10) ── */}
        {tab === "saturday" && (
          <div className="space-y-4">
            {!saturdayLoading && saturday && saturday.classrooms.length === 0 ? (
              <GlowCard className="p-6">
                <GlowEmpty
                  icon={<CalendarDays size={22} />}
                  title="No Saturday classes configured"
                  hint="Enable Saturday class on any classroom (Classrooms page → Saturday class ON) and this report fills in automatically."
                />
              </GlowCard>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <GlowCard className="p-4">
                    <p className="text-[10px] text-foreground/35 uppercase tracking-wider">Present (Sat)</p>
                    <p className="text-xl font-bold text-emerald-400 mt-1">{saturday?.totals.present ?? "--"}</p>
                  </GlowCard>
                  <GlowCard className="p-4">
                    <p className="text-[10px] text-foreground/35 uppercase tracking-wider">Late (Sat)</p>
                    <p className="text-xl font-bold text-amber-400 mt-1">{saturday?.totals.late ?? "--"}</p>
                  </GlowCard>
                  <GlowCard className="p-4">
                    <p className="text-[10px] text-foreground/35 uppercase tracking-wider">Absent (Sat)</p>
                    <p className="text-xl font-bold text-red-400 mt-1">{saturday?.totals.absent ?? "--"}</p>
                  </GlowCard>
                  <GlowCard className="p-4">
                    <p className="text-[10px] text-foreground/35 uppercase tracking-wider">Saturday rate</p>
                    <p className="text-xl font-bold text-foreground/85 mt-1">{saturday?.totals.attendanceRate != null ? `${saturday.totals.attendanceRate}%` : "--"}</p>
                  </GlowCard>
                </div>

                <GlowCard className="p-4">
                  <div className="flex items-center justify-between mb-3">
                    <p className="text-sm font-semibold text-foreground/85 flex items-center gap-2">
                      <CalendarDays size={14} className="text-purple-400" /> Per-classroom Saturday breakdown
                    </p>
                    <button
                      type="button"
                      onClick={() => void refetchSaturday()}
                      className="st-badge st-badge-slate cursor-pointer"
                      aria-label="Refresh Saturday report"
                    >
                      <RefreshCw size={11} className="mr-1" /> Refresh
                    </button>
                  </div>
                  {saturdayLoading ? (
                    <GlowSkeleton className="h-40" />
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-foreground/35 border-b border-foreground/10">
                            <th className="py-2 pr-3 font-medium">Classroom</th>
                            <th className="py-2 pr-3 font-medium text-right">Present</th>
                            <th className="py-2 pr-3 font-medium text-right">Late</th>
                            <th className="py-2 pr-3 font-medium text-right">Absent</th>
                            <th className="py-2 pr-3 font-medium text-right">Rate</th>
                            <th className="py-2 pr-3 font-medium text-right">Avg confidence</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(saturday?.classrooms ?? []).map((c) => (
                            <tr key={c.classroomId} className="border-b border-foreground/5 hover:bg-purple-500/[0.04]">
                              <td className="py-2 pr-3 text-foreground/80 font-medium">{c.classroomName}</td>
                              <td className="py-2 pr-3 text-right text-emerald-400">{c.present}</td>
                              <td className="py-2 pr-3 text-right text-amber-400">{c.late}</td>
                              <td className="py-2 pr-3 text-right text-red-400">{c.absent}</td>
                              <td className="py-2 pr-3 text-right text-foreground/70">{c.attendanceRate != null ? `${c.attendanceRate}%` : "--"}</td>
                              <td className="py-2 pr-3 text-right text-foreground/50 font-mono">{c.avgConfidence != null ? `${Math.round(c.avgConfidence * 100)}%` : "--"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <p className="mt-3 text-[10px] text-foreground/35">
                    Scoped to classrooms with Saturday classes enabled — weekday trends stay unmixed.
                    {saturday && saturday.saturdays.length > 0 ? ` Recent Saturday sessions: ${saturday.saturdays.slice(0, 4).join(", ")}.` : ""}
                  </p>
                </GlowCard>
              </>
            )}
          </div>
        )}

{tab === "heatmap" && (
          <GlowCard variant="gradient" className="p-5">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-semibold gx-gradient-text">Attendance confidence heatmap</h3>
                <p className="text-[10px] text-foreground/30 mt-1">Per-student drill-down — green = clean matches, amber = low-confidence zone</p>
              </div>
            </div>
            {heatmapLoading ? (
              <ChartSkeleton height="h-72" />
            ) : heatmapError ? (
              <QueryErrorBox
                title="Failed to load confidence heatmap"
                message={heatmapErr instanceof Error ? heatmapErr.message : "Unknown error"}
                onRetry={() => void refetchHeatmap()}
              />
            ) : !heatmap?.rows.length ? (
              <GlowEmpty icon={<Flame size={24} />} title="No heatmap data" hint="Attendance records feed this heatmap." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[9px] text-foreground/30 border-b border-foreground/10">
                      <th className="px-3 py-2">Student</th>
                      <th className="px-3 py-2">Daily strip</th>
                      <th className="px-3 py-2 text-center">Present</th>
                      <th className="px-3 py-2 text-center">Late</th>
                      <th className="px-3 py-2 text-center">Absent</th>
                      <th className="px-3 py-2 text-center">Rate</th>
                      <th className="px-3 py-2 text-center">Avg confidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {heatmap.rows.map((row) => (
                      <tr key={row.studentId} className="border-b border-foreground/10 hover:bg-purple-500/5">
                        <td className="px-3 py-2 text-foreground/80 whitespace-nowrap">{row.studentName}</td>
                        <td className="px-3 py-2"><MiniStatusStrip days={row.days} window={heatmapGrid} /></td>
                        <td className="px-3 py-2 text-center text-emerald-400 font-mono">{row.presentCount}</td>
                        <td className="px-3 py-2 text-center text-amber-400 font-mono">{row.lateCount}</td>
                        <td className="px-3 py-2 text-center text-red-400 font-mono">{row.absentCount}</td>
                        <td className="px-3 py-2 text-center text-foreground/60 font-mono">{row.attendanceRate != null ? `${Math.round(row.attendanceRate * 100)}%` : "—"}</td>
                        <td className="px-3 py-2 text-center">
                          {row.avgConfidence != null ? (
                            <span className={`st-badge ${row.avgConfidence >= 0.72 ? "st-badge-green" : "st-badge-amber"}`}>
                              {(row.avgConfidence * 100).toFixed(0)}%
                            </span>
                          ) : (
                            <span className="text-foreground/20">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* ── Phase 8 Section 5.4: bulk-scan quality per camera ── */}
            <ScanQualityPanel />
          </GlowCard>
        )}

        {/* ── INSIGHTS TAB ── */}
        {tab === "insights" && (
          summaryError ? (
            <GlowCard variant="gradient" className="p-5">
              <QueryErrorBox
                title="Failed to load report insights"
                message={summaryErr instanceof Error ? summaryErr.message : "Unknown error"}
                onRetry={() => void refetchSummary()}
              />
            </GlowCard>
          ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <GlowCard variant="gradient" className="p-5 lg:col-span-2">
              <h3 className="text-sm font-semibold gx-gradient-text mb-4">7-day trend</h3>
              {summaryLoading || !summary ? (
                <ChartSkeleton />
              ) : (
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={summary.daily.map((d) => ({ ...d, day: format(new Date(d.day), "MMM d") }))}>
                      <defs>
                        <linearGradient id="igPresent" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#4ADE80" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="#4ADE80" stopOpacity={0} />
                        </linearGradient>
                        <linearGradient id="igLate" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#F2A93B" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="#F2A93B" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                      <XAxis dataKey="day" stroke="hsl(var(--border))" tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
                      <YAxis stroke="hsl(var(--border))" tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
                      <Tooltip contentStyle={{ backgroundColor: "hsl(var(--popover))", borderColor: "hsl(var(--popover-border))", borderRadius: 10 }} itemStyle={{ color: "hsl(var(--popover-foreground))", fontSize: 11 }} />
                      <Legend wrapperStyle={{ fontSize: 11, color: "hsl(var(--muted-foreground))" }} />
                      <Area type="monotone" dataKey="present" stroke="#4ADE80" strokeWidth={2} fill="url(#igPresent)" />
                      <Area type="monotone" dataKey="late" stroke="#F2A93B" strokeWidth={2} fill="url(#igLate)" />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </GlowCard>

            {/* method mix + classroom table */}
            <GlowCard variant="gradient" className="p-5">
              <h3 className="text-sm font-semibold gx-gradient-text mb-4">Check-in method mix</h3>
              {summaryLoading || !summary ? (
                <GlowSkeleton className="h-40" />
              ) : (
                <div className="space-y-3">
                  {Object.entries(summary.methodBreakdown).map(([method, count]) => {
                    const total = Object.values(summary.methodBreakdown).reduce((a, b) => a + b, 0);
                    const pct = total ? Math.round((count / total) * 100) : 0;
                    return (
                      <div key={method}>
                        <div className="flex items-center justify-between text-xs mb-1">
                          <StatusBadge value={method} />
                          <span className="text-foreground/40 font-mono">{count} — {pct}%</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-foreground/5 overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${pct}%`,
                              background: method === "face" ? "rgb(139,146,160)" : method === "qr" ? "rgb(139,146,160)" : "rgb(148,163,184)",
                              boxShadow: "0 0 8px rgba(139,146,160,0.4)",
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                  <div className="flex items-center gap-2 pt-2 text-[11px] text-foreground/40">
                    <StatusDot tone="green" pulse />
                    {summary.uniqueStudents} of {summary.totalStudents} students recorded in the last 7 days
                  </div>
                </div>
              )}
            </GlowCard>

            <GlowCard variant="gradient" className="p-5">
              <h3 className="text-sm font-semibold gx-gradient-text mb-4">Classroom leaderboard</h3>
              {summaryLoading || !summary ? (
                <GlowSkeleton className="h-40" />
              ) : !summary.classrooms.length ? (
                <GlowEmpty icon={<TrendingUp size={20} />} title="No classroom data" />
              ) : (
                <div className="space-y-2">
                  {summary.classrooms.map((c) => (
                    <div key={String(c.classroomId)} className="flex items-center gap-3">
                      <span className="text-xs text-foreground/70 w-28 truncate">{c.classroomName}</span>
                      <div className="flex-1 h-2 rounded-full bg-foreground/5 overflow-hidden">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.round(c.rate * 100)}%`,
                            background: c.rate >= 0.8 ? "rgb(34,197,94)" : c.rate >= 0.6 ? "rgb(242,169,59)" : "rgb(232,82,79)",
                          }}
                        />
                      </div>
                      <span className="text-xs font-mono text-foreground/50 w-10 text-right">{Math.round(c.rate * 100)}%</span>
                      {c.rate >= 0.8 && <Flame size={12} className="text-amber-400" />}
                    </div>
                  ))}
                </div>
              )}
            </GlowCard>
          </div>
          )
        )}
      </div>
    </div>
  );
}
