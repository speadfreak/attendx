import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  useGetRecentActivity,
  getGetRecentActivityQueryKey,
} from "@workspace/api-client-react";
import { api, get, type CommandCenterSnapshot } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { GlowCard, SectionTitle, StatusBadge, StatusDot, GlowEmpty } from "@/components/gx/Primitives";
import { RiskRadarCard } from "@/components/RiskRadarCard";
import { ChartSkeleton, FeedSkeletonRow, GlowSkeleton } from "@/components/gx/Skeletons";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, BarChart, Bar, Legend
} from "recharts";
import {
  School, UserX, AlertTriangle, MessageSquare,
  Activity, Zap, DoorOpen, LogOut, Wifi,
  Radio, Smartphone, ShieldAlert, Timer, TrendingUp, Clock, Gauge,
} from "lucide-react";
import { format } from "date-fns";
import gsap from "gsap";
import { useToast } from "@/hooks/use-toast";
import { useLiveEvents } from "@/hooks/useLiveEvents";

// ── Honest query-failure panel (never look like an empty state) ──
function QueryErrorBox({ title, message, onRetry }: { title: string; message: string; onRetry: () => void }) {
  return (
    <div
      className="gx-empty-tint flex flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-6 py-10 text-center"
      role="alert"
    >
      <AlertTriangle className="w-7 h-7 text-destructive shrink-0" />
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

// ── Hero stat — the ONE number the eye lands on first ─────────
// Live attendance rate carries the signature amber; unresolved
// absences surface as the functional alert. Everything else on
// the dashboard is quiet support, not competition.

function QuietStat({ label, value, hint, tone }: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "present" | "absent" | "late" | "neutral";
}) {
  const color =
    tone === "present" ? "text-emerald-400" :
    tone === "absent" ? "text-rose-400" :
    tone === "late" ? "text-amber-400" :
    "text-foreground";
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`mt-1 text-xl font-semibold tab-nums leading-none ${color}`}>{value}</p>
      {hint && <p className="mt-1 text-[11px] text-muted-foreground truncate">{hint}</p>}
    </div>
  );
}

function HeroPanel({ snapshot, loading }: { snapshot?: CommandCenterSnapshot; loading: boolean }) {
  if (loading || !snapshot?.stats) {
    return <GlowSkeleton className="h-44 !rounded-[var(--radius-hero)]" />;
  }
  const s = snapshot.stats;
  const unresolved = s.absentToday;
  return (
    <section className="gx-hero-panel p-6 sm:p-8" aria-label="Attendance today">
      <div className="flex flex-col lg:flex-row lg:items-end gap-8 lg:gap-12">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">Attendance rate — today</p>
          <p className="mt-2 text-6xl sm:text-7xl font-bold tracking-tight text-[rgb(242,169,59)] tab-nums leading-none">
            {s.attendanceRate}%
          </p>
          <p className="mt-3 text-sm text-muted-foreground">
            {s.presentToday} of {s.totalStudents} students accounted for
            {s.lateToday > 0 ? ` — ${s.lateToday} arrived late` : ""}
          </p>
          {unresolved > 0 && (
            <div className="mt-4 inline-flex flex-wrap items-center gap-2 rounded-md border border-[rgba(232,82,79,0.35)] bg-[rgba(232,82,79,0.08)] px-3 py-1.5">
              <UserX size={13} className="text-[rgb(232,82,79)] shrink-0" />
              <span className="text-xs font-semibold text-[rgb(232,82,79)] tab-nums">{unresolved} unresolved absences</span>
              <span className="text-xs text-muted-foreground">parents notified by SMS</span>
            </div>
          )}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-8 gap-y-5 lg:ml-auto lg:pb-1 shrink-0">
          <QuietStat
            label="Present"
            value={`${s.presentToday}/${s.totalStudents}`}
            hint={s.lateToday > 0 ? `${s.lateToday} late` : undefined}
            tone="present"
          />
          <QuietStat
            label="Inside now"
            value={snapshot.occupancy.inside}
            hint={`${snapshot.occupancy.checkedOut} checked out`}
          />
          <QuietStat
            label="Parent SMS"
            value={s.smsSentToday}
            hint={snapshot.sms.failedToday > 0 ? `${snapshot.sms.failedToday} failed` : `${snapshot.sms.queued} queued`}
          />
          <QuietStat label="Classrooms" value={s.totalClassrooms} hint="monitored" />
        </div>
      </div>
    </section>
  );
}

// ── School readiness score — one honest number ─────────────────
interface ReadinessResponse {
  score: number; max: number; grade: string;
  checks: Array<{ key: string; label: string; weight: number; score: number; detail: string }>;
}

function ReadinessStrip() {
  const { data, isError } = useQuery<ReadinessResponse>({
    queryKey: ["ops-console", "readiness"],
    queryFn: () => get<ReadinessResponse>("/ops-console/readiness"),
    refetchInterval: 120_000,
    retry: false,
  });
  // Teachers get 403 on this endpoint — the strip quietly absents itself.
  if (isError || !data) return null;
  const pct = data.max > 0 ? Math.round((data.score / data.max) * 100) : 0;
  const weakest = [...data.checks]
    .filter((c) => c.score < c.weight)
    .sort((a, b) => a.score / a.weight - b.score / b.weight)[0];
  return (
    <GlowCard className="p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <div className="flex items-baseline gap-3">
          <p className="text-sm text-muted-foreground">School readiness</p>
          <p className="counter-num text-2xl text-foreground tab-nums">
            {pct}<span className="text-sm text-muted-foreground">/100</span>
          </p>
          <span className={`st-badge ${pct >= 90 ? "st-badge-green" : pct >= 75 ? "st-badge-amber" : "st-badge-red"}`}>
            grade {data.grade}
          </span>
        </div>
        {weakest && (
          <p className="text-xs text-muted-foreground min-w-0 truncate">
            Weakest link: <span className="text-foreground/75">{weakest.label}</span>
          </p>
        )}
        <a
          href="/operations"
          className="ml-auto text-xs text-muted-foreground hover:text-foreground transition-colors underline-offset-4 hover:underline"
        >
          Open operations
        </a>
      </div>
    </GlowCard>
  );
}

// ── Live ops ticker — every SSE event, newest first ─────────
const READABLE_EVENTS: Record<string, string> = {
  "attendance.created": "Checked in",
  "attendance.checkout": "Checked out",
  "attendance.absent_sweep": "Absence sweep ran",
  "attendance.absent_marked": "Marked absent",
  "sms.sent": "Parent SMS sent",
  "sms.queued": "Parent SMS queued",
  "sms.failed": "Parent SMS failed",
  "sms.delivered": "Parent SMS delivered",
  "device.heartbeat": "Device heartbeat",
  "device.registered": "Device registered",
  "qr.scan": "QR scanned",
  "qr.issue": "QR issue",
  "review.created": "Match needs review",
  "review.decision": "Review decided",
  "gate.alert": "Gate alert",
  "settings.updated": "Settings updated",
  "fraud.signal": "Fraud signal",
};

/** System event names become sentences a human parses faster. */
function readableEvent(type: string): string {
  if (READABLE_EVENTS[type]) return READABLE_EVENTS[type];
  return type.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function LiveOpsTicker() {
  const { events, status } = useLiveEvents();
  const recent = events.slice(0, 9);

  return (
    <GlowCard className="p-5 h-full flex flex-col">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Radio size={13} className="text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground/85">Live ops feed</h3>
        </div>
        <span className={`st-badge ${status === "live" ? "st-badge-green" : status === "polling" ? "st-badge-amber" : "st-badge-slate"}`}>
          <StatusDot tone={status === "live" ? "green" : "amber"} pulse={status === "live"} />
          {status === "live" ? "Push live" : status === "polling" ? "Polling" : "Connecting"}
        </span>
      </div>
      {recent.length === 0 ? (
        <GlowEmpty icon={<Radio size={20} />} title="Awaiting live events" hint="Scans, SMS and device heartbeats stream here in realtime." />
      ) : (
        <div className="flex-1 overflow-y-auto max-h-64 pr-1 space-y-1.5">
          {recent.map((ev, i) => {
            const tone =
              ev.type.startsWith("attendance.absent") ? "text-rose-400" :
              ev.type === "attendance.created" ? "text-emerald-400" :
              ev.type.startsWith("sms.") ? "text-amber-400" :
              "text-muted-foreground";
            const name = typeof ev.payload?.studentName === "string" ? ev.payload.studentName : "";
            const statusText = typeof ev.payload?.status === "string" ? ev.payload.status : "";
            const device = typeof ev.payload?.name === "string" ? ev.payload.name : "";
            const context = name || device;
            return (
              <div
                key={`${ev.at}-${ev.type}-${i}`}
                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-foreground/10 bg-foreground/5 text-[11px] ${i === 0 ? "gx-slide-in" : ""}`}
              >
                <span className="font-mono text-[9px] text-muted-foreground shrink-0 tab-nums">{format(new Date(ev.at), "HH:mm:ss")}</span>
                <Zap size={10} className={`${tone} shrink-0`} />
                <span className="text-foreground/75 font-medium shrink-0">{readableEvent(ev.type)}</span>
                {statusText && <span className="st-badge st-badge-slate shrink-0">{statusText}</span>}
                <span className="text-muted-foreground truncate ml-auto">{context}</span>
              </div>
            );
          })}
        </div>
      )}
    </GlowCard>
  );
}

// ── Arrival pulse — today's check-ins hour by hour ──────────
function ArrivalPulse({ arrivals, loading, error, onRetry }: {
  arrivals?: CommandCenterSnapshot["arrivals"];
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  const data = useMemo(() => {
    if (!arrivals) return [];
    // trim to the school day window (05:00–20:00) for a dense, readable chart
    return arrivals.filter((_, h) => h >= 5 && h <= 19);
  }, [arrivals]);
  const peak = useMemo(() => {
    let best = 0;
    for (const a of data) best = Math.max(best, a.present + a.late);
    return best;
  }, [data]);
  const peakHour = useMemo(() => data.find((a) => a.present + a.late === peak)?.hour ?? "—", [data, peak]);

  return (
    <GlowCard className="lg:col-span-2 p-5">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <TrendingUp size={13} className="text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground/85">Arrival pulse — today</h3>
        </div>
        {peak > 0 && (
          <span className="st-badge st-badge-slate"><Activity size={9} /> peak {peak} at {peakHour}</span>
        )}
      </div>
      {error ? (
        <QueryErrorBox title="Failed to load arrival pulse" message={error.message} onRetry={onRetry} />
      ) : loading ? (
        <ChartSkeleton />
      ) : (
        <div className="h-56 sm:h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 8, right: 10, left: -22, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="hour" stroke="hsl(var(--border))" tick={{ fontSize: 9, fill: "hsl(var(--muted-foreground))" }} interval={1} />
              <YAxis stroke="hsl(var(--border))" tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} allowDecimals={false} />
              <Tooltip
                contentStyle={{ backgroundColor: "hsl(var(--popover))", borderColor: "hsl(var(--popover-border))", borderRadius: 10 }}
                itemStyle={{ color: "hsl(var(--popover-foreground))", fontSize: 11 }}
                cursor={{ fill: "rgba(139,146,160,0.08)" }}
              />
              <Legend wrapperStyle={{ fontSize: 11, color: "hsl(var(--muted-foreground))" }} />
              <Bar dataKey="present" name="Present" stackId="p" fill="#4ADE80" radius={[0, 0, 0, 0]} />
              <Bar dataKey="late" name="Late" stackId="p" fill="#F2A93B" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </GlowCard>
  );
}

// ── Classroom grid — every room, one glance ─────────
function ClassroomCommandGrid({ snapshot, loading, error, onRetry }: {
  snapshot?: CommandCenterSnapshot;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  if (error) {
    return (
      <GlowCard className="p-5">
        <h3 className="text-sm font-semibold text-foreground/85 mb-4">Classrooms</h3>
        <QueryErrorBox title="Failed to load classroom grid" message={error.message} onRetry={onRetry} />
      </GlowCard>
    );
  }
  const rooms = snapshot?.classrooms ?? [];
  return (
    <GlowCard className="p-5">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <School size={13} className="text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground/85">Classrooms</h3>
        </div>
        <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground border-border">
          {rooms.length} rooms
        </Badge>
      </div>
      {loading ? (
        <ChartSkeleton height="h-48" />
      ) : rooms.length === 0 ? (
        <GlowEmpty icon={<School size={22} />} title="No classrooms yet" hint="Create classrooms and enroll students to fill the grid." />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 max-h-96 overflow-y-auto pr-1">
          {rooms.map((r) => {
            const barColor = r.attendanceRate >= 80 ? "#4ADE80" : r.attendanceRate >= 55 ? "#F2A93B" : "#E8524F";
            return (
              <div key={r.classroomId} className="rounded-lg border border-border bg-foreground/5 p-3.5 hover:border-foreground/20 transition-colors">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <p className="text-xs font-semibold text-foreground/80 truncate">{r.classroomName}</p>
                  <span className="text-sm font-semibold tab-nums text-foreground/85">{r.attendanceRate}%</span>
                </div>
                <div className="h-1.5 rounded-full bg-foreground/10 overflow-hidden mb-2.5">
                  <div className="h-full rounded-full transition-all duration-700" style={{ width: `${Math.min(100, r.attendanceRate)}%`, background: barColor }} />
                </div>
                <div className="flex items-center gap-2 text-[10px] font-mono flex-wrap">
                  <span className="text-emerald-400">{r.presentCount} in</span>
                  {r.lateCount > 0 && <span className="text-amber-400">{r.lateCount} late</span>}
                  {r.absentCount > 0 && <span className="text-rose-400">{r.absentCount} absent</span>}
                  <span className="text-muted-foreground ml-auto tab-nums">{r.presentCount + r.absentCount}/{r.totalStudents}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </GlowCard>
  );
}

// ── Fleet + pipeline strip: nodes, SMS, reviews ──────────────
function CommandFleetStrip({ snapshot, loading }: { snapshot?: CommandCenterSnapshot; loading: boolean }) {
  if (loading || !snapshot) return null;
  const d = snapshot.devices;
  const sms = snapshot.sms;
  const cell = (
    icon: React.ElementType, label: string, value: string, sub?: string, badge?: React.ReactNode,
  ) => {
    const Icon = icon;
    return (
      <GlowCard className="p-4 flex items-center gap-3">
        <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border border-border bg-muted/40">
          <Icon size={16} className="text-muted-foreground" />
        </div>
        <div className="min-w-0">
          <p className="text-[11px] text-muted-foreground">{label}</p>
          <p className="text-xs font-semibold text-foreground/80 mt-0.5 truncate">{value}</p>
          {sub && <p className="text-[10px] text-muted-foreground/80 mt-0.5 truncate">{sub}</p>}
        </div>
        <div className="ml-auto shrink-0">{badge ?? <StatusDot tone="green" pulse />}</div>
      </GlowCard>
    );
  };
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
      {cell(
        Smartphone,
        "Gate camera nodes",
        `${d.online}/${d.total} online`,
        `${d.phonesOnline} of ${d.phones} phones streaming`,
        <StatusDot tone={d.online > 0 ? "green" : "red"} pulse={d.online > 0} />,
      )}
      {cell(
        MessageSquare,
        "SMS pipeline",
        `${sms.sentToday} sent today`,
        `${sms.queued} queued, ${sms.failedToday} failed`,
        sms.failedToday > 0
          ? <StatusBadge value="failed" label={`${sms.failedToday} failed`} tone="red" />
          : <StatusDot tone="green" pulse />,
      )}
      {cell(
        ShieldAlert,
        "Review queue",
        `${snapshot.reviewsPending} pending matches`,
        snapshot.reviewsPending > 0 ? "Waiting on a human decision" : "Clear",
        <StatusDot tone={snapshot.reviewsPending > 0 ? "amber" : "green"} pulse={snapshot.reviewsPending > 0} />,
      )}
      {cell(
        Timer,
        "Parent alerts",
        snapshot.lastAbsentMark
          ? `Last absence marked ${format(new Date(snapshot.lastAbsentMark), "HH:mm")}`
          : "No absence marked today",
        "End-of-day sweep notifies every parent",
        <StatusDot tone={snapshot.lastAbsentMark ? "red" : "green"} pulse />,
      )}
    </div>
  );
}

// ── Activity row with new-entry slide-in ─────────────────
function ActivityRow({ log, isNew }: { log: any; isNew?: boolean }) {
  return (
    <div
      className={`flex items-center justify-between py-2.5 border-b border-foreground/10 last:border-0 ${isNew ? "gx-slide-in" : ""}`}
    >
      <div className="flex items-center gap-3 min-w-0">
        <div className="w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-semibold shrink-0 bg-muted border border-border text-foreground/60">
          {log.studentName?.charAt(0) || "?"}
        </div>
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground/80 truncate">{log.studentName}</p>
          <p className="text-[10px] text-muted-foreground">
            <span className="tab-nums">{format(new Date(log.markedAt), "h:mm a")}</span>
            <span className="mx-1.5 text-border">/</span>
            {log.classroomName || "—"}
          </p>
        </div>
      </div>
      <div className="flex flex-col items-end gap-1 shrink-0 ml-2">
        <StatusBadge value={log.status} />
        <StatusBadge value={log.method} />
      </div>
    </div>
  );
}

// ── Occupancy card: "who's in the building right now" ──────
function OccupancyCard() {
  const { toast } = useToast();
  const { data: occupancy, refetch, isLoading, isError, error } = useQuery<OccupancyType>({
    queryKey: ["occupancy"],
    queryFn: () => api.occupancy(),
    refetchInterval: 15000,
  });

  const checkOut = async (studentId: number, name: string) => {
    try {
      await api.checkOut(studentId);
      toast({ title: `${name} checked out`, description: "Removed from live occupancy." });
      void refetch();
    } catch (e: any) {
      toast({ title: "Check-out failed", description: e.message, variant: "destructive" });
    }
  };

  return (
    <GlowCard className="p-5">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-60 animate-ping" />
            <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-400" />
          </span>
          <h3 className="text-sm font-semibold text-foreground/85">In the building now</h3>
        </div>
        <span className="counter-num text-2xl text-emerald-400 tab-nums">{occupancy?.count ?? "—"}</span>
      </div>

      {isLoading ? (
        <div className="space-y-2">
          {Array(3).fill(0).map((_, i) => <GlowSkeleton key={i} className="h-9 !rounded-lg" />)}
        </div>
      ) : isError ? (
        <QueryErrorBox
          title="Failed to load occupancy"
          message={error instanceof Error ? error.message : "Unknown error"}
          onRetry={() => void refetch()}
        />
      ) : !occupancy?.people.length ? (
        <GlowEmpty icon={<DoorOpen size={20} />} title="Nobody inside" hint="Occupancy fills as students check in." />
      ) : (
        <div className="max-h-52 overflow-y-auto pr-1 space-y-1.5">
          {occupancy.people.map((p) => (
            <div key={p.studentId} className="flex items-center gap-2.5 py-1.5 px-2 rounded-lg bg-foreground/5 border border-foreground/10">
              <StatusDot tone={p.status === "late" ? "amber" : "green"} pulse />
              <div className="min-w-0 flex-1">
                <p className="text-xs text-foreground/75 truncate">{p.studentName}</p>
                <p className="text-[9px] text-muted-foreground">
                  {p.classroomName || "—"}
                  <span className="mx-1.5 text-border">/</span>
                  <span className="tab-nums">since {format(new Date(p.since), "HH:mm")}</span>
                </p>
              </div>
              <button
                onClick={() => checkOut(p.studentId, p.studentName)}
                className="st-badge st-badge-slate hover:bg-rose-500/15 hover:text-rose-400 transition-colors"
                title="Mark check-out"
              >
                <LogOut size={10} /> out
              </button>
            </div>
          ))}
        </div>
      )}
      {!!occupancy?.checkedOut && (
        <p className="text-[10px] text-muted-foreground mt-3 flex items-center gap-1">
          <Wifi size={10} /> {occupancy.checkedOut} checked out today
        </p>
      )}
    </GlowCard>
  );
}

type OccupancyType = Awaited<ReturnType<typeof api.occupancy>>;

// ── Weekly trend ────────────────────────────────────────────
function TrendChart({
  trend, loading,
}: {
  trend?: Array<{ date: string; present: number; absent: number; late: number }>;
  loading: boolean;
}) {
  return (
    <div className="h-56 sm:h-72 w-full">
      {loading ? (
        <ChartSkeleton />
      ) : (
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={trend || []} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
            <defs>
              {/* filled area below the trend line communicates volume — kept deliberately */}
              <linearGradient id="gPresent" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#4ADE80" stopOpacity={0.22} />
                <stop offset="95%" stopColor="#4ADE80" stopOpacity={0} />
              </linearGradient>
              <linearGradient id="gAbsent" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#E8524F" stopOpacity={0.22} />
                <stop offset="95%" stopColor="#E8524F" stopOpacity={0} />
              </linearGradient>
              <linearGradient id="gLate" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#F2A93B" stopOpacity={0.22} />
                <stop offset="95%" stopColor="#F2A93B" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
            <XAxis
              dataKey="date" stroke="hsl(var(--border))" tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }}
              tickFormatter={(v) => { try { return format(new Date(v), "MMM d"); } catch { return v; } }}
            />
            <YAxis stroke="hsl(var(--border))" tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
            <Tooltip
              contentStyle={{ backgroundColor: "hsl(var(--popover))", borderColor: "hsl(var(--popover-border))", borderRadius: 10 }}
              itemStyle={{ color: "hsl(var(--popover-foreground))", fontSize: 11 }}
              labelFormatter={(v) => { try { return format(new Date(v), "MMM d, yyyy"); } catch { return v; } }}
            />
            <Legend wrapperStyle={{ fontSize: 11, color: "hsl(var(--muted-foreground))" }} />
            <Area type="monotone" dataKey="present" name="Present" stroke="#4ADE80" strokeWidth={2} fillOpacity={1} fill="url(#gPresent)" />
            <Area type="monotone" dataKey="late" name="Late" stroke="#F2A93B" strokeWidth={2} fillOpacity={1} fill="url(#gLate)" />
            <Area type="monotone" dataKey="absent" name="Absent" stroke="#E8524F" strokeWidth={2} fillOpacity={1} fill="url(#gAbsent)" />
          </AreaChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

// ── Main: command center ────────────────────────────────────
export default function DashboardPage() {
  const headerRef = useRef<HTMLDivElement>(null);
  const [seenActivityIds, setSeenActivityIds] = useState<Set<number>>(new Set());
  const [newIds, setNewIds] = useState<Set<number>>(new Set());
  const [clock, setClock] = useState("");

  const { data: snapshot, isLoading: ccLoading, isError: ccError, error: ccErr, refetch: refetchCc, isFetching: ccFetching } = useQuery<CommandCenterSnapshot>({
    queryKey: ["command-center"],
    queryFn: api.commandCenter,
    refetchInterval: 15000,
  });
  const { data: activity, isLoading: activityLoading, isError: activityError, error: activityErr, refetch: refetchActivity } = useGetRecentActivity({ query: { queryKey: getGetRecentActivityQueryKey(), refetchInterval: 30000 } });
  const { data: trend, isLoading: trendLoading, isError: trendError, error: trendErr, refetch: refetchTrend } = useQuery({
    queryKey: ["attendance-trend", "week"],
    queryFn: () => api.trend("week"),
    refetchInterval: 60000,
  });

  const tz = snapshot?.timezone ?? "Africa/Addis_Ababa";

  // live school-timezone clock
  useEffect(() => {
    const tick = () => {
      try {
        setClock(new Intl.DateTimeFormat("en-GB", {
          timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
        }).format(new Date()));
      } catch {
        setClock(new Date().toLocaleTimeString());
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [tz]);

  // Detect genuinely-new feed entries → slide-in animation
  useEffect(() => {
    if (!activity?.length) return;
    const ids = new Set(activity.map((a) => a.id));
    const fresh = new Set<number>();
    for (const id of ids) {
      if (!seenActivityIds.has(id)) fresh.add(id);
    }
    if (seenActivityIds.size > 0 && fresh.size > 0) setNewIds(fresh);
    setSeenActivityIds(ids);
    if (fresh.size > 0) {
      const t = setTimeout(() => setNewIds(new Set()), 2000);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [activity]);

  useEffect(() => {
    gsap.fromTo(headerRef.current,
      { opacity: 0, y: -10 },
      { opacity: 1, y: 0, duration: 0.5, ease: "expo.out" }
    );
  }, []);

  return (
    <div className="relative">
      <div className="relative z-10 space-y-5 max-w-7xl mx-auto pb-2">
        {/* ── Page header ── */}
        <div ref={headerRef} className="gx-page-header flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <SectionTitle sub="Every gate, every room, every parent — live">
            Command center
          </SectionTitle>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-[11px] text-muted-foreground border border-border">
              <Clock size={12} />
              <span className="tab-nums">{clock || "--:--:--"}</span>
              <span className="text-muted-foreground/60">({tz})</span>
            </div>
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-[11px] text-muted-foreground border border-border">
              {format(new Date(), "EEEE, MMM d yyyy")}
            </div>
            {ccFetching && !ccLoading && (
              <span className="st-badge st-badge-slate"><RefreshSpin /> sync</span>
            )}
          </div>
        </div>

        {/* ── Hero — the one number that matters ── */}
        {ccError ? (
          <QueryErrorBox
            title="Failed to load the command center snapshot"
            message={ccErr instanceof Error ? ccErr.message : "Unknown error"}
            onRetry={() => void refetchCc()}
          />
        ) : (
          <HeroPanel snapshot={snapshot} loading={ccLoading} />
        )}

        {/* ── School readiness — one honest number ── */}
        <ReadinessStrip />

        {/* ── Phase 9: real-time scan speedometer (live SSE metrics) ── */}
        <ScanSpeedCard />

        {/* ── Arrival pulse + live ops feed ── */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <ArrivalPulse
            arrivals={snapshot?.arrivals}
            loading={ccLoading}
            error={ccError ? (ccErr instanceof Error ? ccErr : new Error("Unknown")) : null}
            onRetry={() => void refetchCc()}
          />
          <LiveOpsTicker />
        </div>

        {/* ── Weekly trend + occupancy ── */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <GlowCard className="lg:col-span-2 p-5">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-semibold text-foreground/85">7-day attendance trend</h3>
              <span className="st-badge st-badge-slate">campus-wide</span>
            </div>
            {trendError ? (
              <QueryErrorBox
                title="Failed to load attendance trend"
                message={trendErr instanceof Error ? trendErr.message : "Unknown error"}
                onRetry={() => void refetchTrend()}
              />
            ) : (
              <TrendChart trend={trend} loading={trendLoading} />
            )}
          </GlowCard>

          <OccupancyCard />
        </div>

        {/* ── Classroom grid ── */}
        <ClassroomCommandGrid
          snapshot={snapshot}
          loading={ccLoading}
          error={ccError ? (ccErr instanceof Error ? ccErr : new Error("Unknown")) : null}
          onRetry={() => void refetchCc()}
        />

        {/* ── Fleet + pipeline strip ── */}
        <CommandFleetStrip snapshot={snapshot} loading={ccLoading} />

        {/* ── Live check-in feed ── */}
        <GlowCard className="p-5">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Zap size={13} className="text-muted-foreground" />
              <h3 className="text-sm font-semibold text-foreground/85">Latest check-ins</h3>
            </div>
            <StatusBadge value="valid" label="Realtime" tone="green" />
          </div>
          <div className="max-h-72 overflow-y-auto pr-1">
            {activityLoading ? (
              <FeedSkeletonRow />
            ) : activityError ? (
              <QueryErrorBox
                title="Failed to load live feed"
                message={activityErr instanceof Error ? activityErr.message : "Unknown error"}
                onRetry={() => void refetchActivity()}
              />
            ) : !activity?.length ? (
              <GlowEmpty icon={<Zap size={22} />} title="No activity today" hint="Check-ins will stream in live." />
            ) : (
              activity.map((log) => <ActivityRow key={log.id} log={log} isNew={newIds.has(log.id)} />)
            )}
          </div>
        </GlowCard>

        {/* ── Absence Risk Radar ── */}
        <RiskRadarCard />
      </div>
    </div>
  );
}

function RefreshSpin() {
  return <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" aria-hidden />;
}

// ── Phase 9 — Scan Speed speedometer ────────────────────────────────
// REAL metrics streamed from active camera-node / Active Scan sessions via
// /api/scan-metrics (SSE-published on every report). Arc gauge + needle in
// the single signature amber accent, P50/P95 latency chips (an average
// alone hides the single slow frame that ruins a live demo), per-device
// breakdown and a rolling sparkline so a judge sees CONSISTENT speed.

const SPEED_SCALE_MAX_FPS = 15;

function polarToXY(cx: number, cy: number, r: number, angleDeg: number): { x: number; y: number } {
  const rad = ((angleDeg - 180) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(cx: number, cy: number, r: number, fromDeg: number, toDeg: number): string {
  const a = polarToXY(cx, cy, r, fromDeg);
  const b = polarToXY(cx, cy, r, toDeg);
  const large = Math.abs(toDeg - fromDeg) > 180 ? 1 : 0;
  return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
}

function ScanSpeedCard() {
  const { data, isLoading } = useQuery<import("@/lib/scan/metrics").ScanMetricsResponse>({
    queryKey: ["scan-speed"],
    queryFn: api.scanMetrics,
    refetchInterval: 3000,
  });
  const { status: liveStatus } = useLiveEvents();

  const liveDevices = (data?.devices ?? []).filter((d) => d.live);
  const primary = liveDevices[0];
  const fps = primary?.fps ?? 0;
  const needleDeg = Math.min(180, (fps / SPEED_SCALE_MAX_FPS) * 180);
  const CX = 110, CY = 100, R = 84;

  const spark = (primary?.trend ?? []).slice(-12);
  const sparkPts = spark
    .map((p, i) => {
      const x = (i / Math.max(1, spark.length - 1)) * 188;
      const y = 30 - Math.min(26, (p.fps / SPEED_SCALE_MAX_FPS) * 26);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <GlowCard className="p-5">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-semibold text-foreground/85 flex items-center gap-2">
          <Gauge size={14} className="text-amber-400" /> Scan speed
        </h3>
        <span className="st-badge st-badge-slate" title={liveStatus === "live" ? "SSE push connected" : "polling fallback"}>
          {liveDevices.length > 0 ? `${liveDevices.length} active device${liveDevices.length > 1 ? "s" : ""}` : "no active scans"}
        </span>
      </div>

      {isLoading ? (
        <div className="h-40 flex items-center justify-center">
          <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
        </div>
      ) : liveDevices.length === 0 || !primary ? (
        <GlowEmpty
          icon={<Gauge size={22} />}
          title="Speedometer idle"
          hint="Real metrics appear the moment a camera-node or Active Scan session starts processing frames."
        />
      ) : (
        <div className="flex flex-col sm:flex-row gap-4 items-center">
          {/* ── the gauge ── */}
          <svg viewBox="0 0 220 120" className="w-[220px] h-[120px] shrink-0" role="img" aria-label={`Scan speed ${fps.toFixed(1)} frames per second`}>
            {/* track */}
            <path d={arcPath(CX, CY, R, 0, 180)} fill="none" stroke="hsl(var(--muted-foreground) / 0.18)" strokeWidth="10" strokeLinecap="round" />
            {/* filled arc — one accent */}
            <path
              d={arcPath(CX, CY, R, 0, Math.max(2, needleDeg))}
              fill="none"
              stroke="hsl(var(--primary))"
              strokeWidth="10"
              strokeLinecap="round"
              style={{ transition: "d 0.4s ease" }}
            />
            {/* ticks */}
            {[0, 45, 90, 135, 180].map((t) => {
              const outer = polarToXY(CX, CY, R - 16, t);
              const inner = polarToXY(CX, CY, R - 22, t);
              return <line key={t} x1={inner.x} y1={inner.y} x2={outer.x} y2={outer.y} stroke="hsl(var(--muted-foreground) / 0.4)" strokeWidth="1.5" />;
            })}
            {/* needle */}
            {(() => {
              const tip = polarToXY(CX, CY, R - 26, needleDeg);
              return (
                <g style={{ transition: "transform 0.4s cubic-bezier(0.22,1,0.36,1)", transformOrigin: `${CX}px ${CY}px` }}>
                  <line x1={CX} y1={CY} x2={tip.x} y2={tip.y} stroke="hsl(var(--primary))" strokeWidth="3" strokeLinecap="round" />
                  <circle cx={CX} cy={CY} r="6" fill="hsl(var(--card))" stroke="hsl(var(--primary))" strokeWidth="2.5" />
                </g>
              );
            })()}
            <text x={CX} y={CY - 12} textAnchor="middle" className="fill-current text-foreground/85" style={{ fontSize: 26, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
              {fps.toFixed(1)}
            </text>
            <text x={CX} y={CY - 0} textAnchor="middle" className="fill-current text-muted-foreground" style={{ fontSize: 9, letterSpacing: 1 }}>
              FRAMES / SEC
            </text>
          </svg>

          {/* ── latency + throughput + sparkline ── */}
          <div className="flex-1 min-w-0 w-full space-y-2.5">
            <div className="flex flex-wrap gap-1.5">
              <span className="st-badge st-badge-amber" title="Median per-frame inference latency">P50 {primary.p50Ms ?? "--"}ms</span>
              <span className="st-badge st-badge-amber" title="95th percentile — the slow-frame tail">P95 {primary.p95Ms ?? "--"}ms</span>
              <span className="st-badge st-badge-slate">{primary.mode === "qr" ? "QR" : "face"} · {primary.processedPerMin}/min{primary.codesPerMin > 0 ? ` · ${primary.codesPerMin} codes/min` : ""}</span>
              <span className="st-badge st-badge-slate font-mono">{primary.backend} · {primary.engine}</span>
              {primary.degradationLevel > 0 && (
                <span className="st-badge st-badge-red">auto-degraded L{primary.degradationLevel}</span>
              )}
            </div>
            {/* sparkline — consistent speed proof, not a lucky instant */}
            <div>
              <svg viewBox="0 0 188 34" className="w-full h-[34px]">
                <polyline points={sparkPts} fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
                <line x1="0" y1="32" x2="188" y2="32" stroke="hsl(var(--muted-foreground) / 0.25)" strokeWidth="1" />
              </svg>
              <p className="text-[9px] text-muted-foreground/70 mt-0.5">last ~2 min — fps trend</p>
            </div>
            {/* per-device breakdown */}
            {liveDevices.length > 1 && (
              <div className="max-h-24 overflow-y-auto space-y-1 pr-1">
                {liveDevices.map((d) => (
                  <div key={d.deviceId} className="flex items-center justify-between text-[10px] text-muted-foreground">
                    <span className="truncate font-mono">{d.deviceId}</span>
                    <span className="flex items-center gap-2 shrink-0">
                      <span className="text-foreground/70 tab-nums">{d.fps.toFixed(1)} fps</span>
                      <span className={d.p95Ms && d.p95Ms > 150 ? "text-red-400" : "text-emerald-400"}>P95 {d.p95Ms ?? "--"}ms</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </GlowCard>
  );
}
