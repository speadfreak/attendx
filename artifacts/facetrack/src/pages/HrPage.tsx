import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Activity, BadgeCheck, BriefcaseBusiness, CheckCircle2, LoaderCircle, ShieldCheck, UserPlus, Users, UserX } from "lucide-react";
import { get, patch, post } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * HR Command Center — the people layer of AttendX. Directory, roles,
 * 30-day activity footprint, review-decision workload, onboarding with a
 * one-time temporary password, and the attendance-stewardship leaderboard.
 */

interface StaffMember {
  id: number;
  name: string;
  email: string;
  role: string;
  createdAt: string;
  actions30d: number;
  lastActionAt: string | null;
  reviewsDecided: number;
  approvals: number;
  rejections: number;
}

interface HrOverview {
  staff: StaffMember[];
  totals: {
    headcount: number;
    superAdmins: number;
    admins: number;
    teachers: number;
    active30d: number;
    dormant30d: number;
    totalActions30d: number;
    totalReviewsDecided: number;
  };
  actionMix: Array<{ action: string; total: number }>;
}

interface ActivityDetail {
  staff: { id: number; name: string; email: string; role: string; createdAt: string };
  actions: Array<{ id: number; action: string; targetType: string | null; targetId: number | null; createdAt: string }>;
  decisions: Array<{ id: number; status: string; confidence: number; studentName: string | null; reviewedAt: string | null; note: string | null }>;
}

interface ManualMarks {
  actor: string;
  role: string | null;
  total: number;
}

const panel = "gx-panel rounded-2xl";
const inputCls = "min-h-10 w-full rounded-lg border border-violet-200/15 bg-muted px-3 text-sm text-foreground outline-none placeholder:text-violet-200/30 focus:border-violet-300/45 focus:ring-2 focus:ring-violet-300/15";
const actionCls = "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-violet-200/15 bg-violet-200/[0.06] px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-violet-200/[0.12] disabled:pointer-events-none disabled:opacity-45";
const accentCls = "gx-btn-accent inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-3.5 text-sm font-semibold text-white transition-all disabled:pointer-events-none disabled:opacity-45";

function roleChip(role: string): string {
  return role === "super_admin" ? "bg-violet-300/10 text-violet-200" : role === "admin" ? "bg-emerald-300/10 text-emerald-200" : "bg-amber-300/10 text-amber-200";
}

export default function HrPage() {
  const { admin } = useAuth();
  const { toast } = useToast();
  const qc = useQueryClient();
  const canManage = admin?.role === "super_admin";

  const overview = useQuery({ queryKey: ["hr", "overview"], queryFn: () => get<HrOverview>("/hr/overview"), refetchInterval: 60_000 });
  const manualMarks = useQuery({ queryKey: ["hr", "manual-marks"], queryFn: () => get<ManualMarks[]>("/hr/manual-marks"), refetchInterval: 120_000 });

  const [onboardOpen, setOnboardOpen] = useState(false);
  const [obName, setObName] = useState("");
  const [obEmail, setObEmail] = useState("");
  const [obRole, setObRole] = useState("teacher");
  const [tempPassword, setTempPassword] = useState<string | null>(null);

  const [activityId, setActivityId] = useState<number | null>(null);
  const activity = useQuery({
    queryKey: ["hr", "activity", activityId],
    queryFn: () => get<ActivityDetail>(`/hr/staff/${activityId}/activity`),
    enabled: activityId != null,
  });

  const onboardMutation = useMutation({
    mutationFn: () => post<{ staff: StaffMember; temporaryPassword: string }>("/hr/staff/onboard", { name: obName.trim(), email: obEmail.trim(), role: obRole }),
    onSuccess: (res) => {
      setTempPassword(res.temporaryPassword);
      toast({ title: `${res.staff.name} onboarded`, description: "Hand over the temporary password in person — it is shown once." });
      void qc.invalidateQueries({ queryKey: ["hr", "overview"] });
    },
    onError: (err: Error) => toast({ title: "Onboarding failed", description: err.message, variant: "destructive" }),
  });

  const roleMutation = useMutation({
    mutationFn: (vars: { id: number; role: string }) => patch(`/hr/staff/${vars.id}/role`, { role: vars.role }),
    onSuccess: () => {
      toast({ title: "Role updated" });
      void qc.invalidateQueries({ queryKey: ["hr", "overview"] });
    },
    onError: (err: Error) => toast({ title: "Role change failed", description: err.message, variant: "destructive" }),
  });

  const data = overview.data;
  const totals = data?.totals;
  const maxActionMix = data ? Math.max(1, ...data.actionMix.map((a) => a.total)) : 1;

  return (
    <div className="mx-auto w-full max-w-[1480px] min-w-0 space-y-4 sm:space-y-6 pb-10">
      <header className="gx-top-sheen relative overflow-hidden rounded-2xl border border-violet-200/10 bg-[radial-gradient(ellipse_at_top_right,rgba(139,92,246,0.16),transparent_48%),linear-gradient(120deg,hsl(var(--card)),hsl(var(--background)))] px-5 py-6 sm:px-7 sm:py-8">
        <div className="relative flex flex-col justify-between gap-5 md:flex-row md:items-end">
          <div>
            <div className="mb-3 flex items-center gap-2 text-violet-200/60">
              <span className="h-1.5 w-1.5 rounded-full bg-violet-300" />
              <span className="text-[11px] font-semibold uppercase tracking-[0.15em]">AttendX / People</span>
            </div>
            <h1 className="gx-title-gradient text-3xl font-semibold tracking-[-0.04em] sm:text-4xl">HR Command Center</h1>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-violet-200/60">
              The team behind the attendance: directory, roles, live activity, review workload, and onboarding — who keeps the school running.
            </p>
          </div>
          {canManage && (
            <button type="button" className={accentCls} onClick={() => { setOnboardOpen(true); setTempPassword(null); }}>
              <UserPlus size={15} />Onboard staff
            </button>
          )}
        </div>
      </header>

      {/* Totals */}
      {overview.isLoading ? (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">{[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-24 animate-pulse rounded-xl bg-violet-200/[0.07]" />)}</div>
      ) : overview.isError || !totals ? (
        <p className="rounded-xl border border-rose-300/15 bg-rose-300/[0.06] p-3 text-sm text-rose-300">HR overview could not be loaded.</p>
      ) : (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          <div className={`${panel} p-4`}>
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45"><Users size={12} />Headcount</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground">{totals.headcount}</p>
            <p className="mt-0.5 text-[10px] text-violet-200/50">{totals.superAdmins} super · {totals.admins} admin · {totals.teachers} teacher</p>
          </div>
          <div className={`${panel} p-4`}>
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45"><Activity size={12} />Active 30d</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-emerald-200">{totals.active30d}</p>
            <p className="mt-0.5 text-[10px] text-violet-200/50">{totals.totalActions30d} audited actions</p>
          </div>
          <div className={`${panel} p-4`}>
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45"><UserX size={12} />Dormant 30d</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-amber-200">{totals.dormant30d}</p>
            <p className="mt-0.5 text-[10px] text-violet-200/50">no activity this month</p>
          </div>
          <div className={`${panel} p-4`}>
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45"><BadgeCheck size={12} />Reviews decided</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-foreground">{totals.totalReviewsDecided}</p>
            <p className="mt-0.5 text-[10px] text-violet-200/50">face-match decisions all-time</p>
          </div>
          <div className={`${panel} p-4`}>
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45"><ShieldCheck size={12} />Attendance stewardship</p>
            {manualMarks.data && manualMarks.data.length > 0 ? (
              <p className="mt-1 truncate font-mono text-sm font-semibold text-foreground">{manualMarks.data[0].actor}</p>
            ) : (
              <p className="mt-1 font-mono text-2xl font-semibold text-violet-200/60">—</p>
            )}
            <p className="mt-0.5 text-[10px] text-violet-200/50">top attendance actor (30d)</p>
          </div>
        </div>
      )}

      {/* Staff directory */}
      <article className={`${panel} p-5 sm:p-6`}>
        <p className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Directory</p>
        <h2 className="mt-0.5 text-lg font-semibold text-foreground">Staff</h2>
        {data && data.staff.length === 0 ? (
          <p className="mt-3 text-sm text-violet-200/55">No staff accounts yet.</p>
        ) : (
          <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data?.staff.map((s) => {
              const lastActive = s.lastActionAt ? format(new Date(s.lastActionAt), "MMM d, HH:mm") : "never";
              const dormant = s.actions30d === 0;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setActivityId(s.id)}
                  className={`rounded-xl border p-4 text-left transition-colors hover:bg-violet-200/[0.05] ${dormant ? "border-violet-200/[0.07] bg-violet-200/[0.015] opacity-80" : "border-violet-200/[0.1] bg-violet-200/[0.03]"}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-foreground">{s.name}</p>
                      <p className="truncate font-mono text-[10.5px] text-violet-200/55">{s.email}</p>
                    </div>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${roleChip(s.role)}`}>{s.role.replace("_", " ")}</span>
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <div className="rounded-lg bg-violet-200/[0.05] px-2 py-1.5 text-center">
                      <p className="font-mono text-sm font-semibold text-foreground">{s.actions30d}</p>
                      <p className="text-[9px] uppercase tracking-wide text-violet-200/45">actions/30d</p>
                    </div>
                    <div className="rounded-lg bg-violet-200/[0.05] px-2 py-1.5 text-center">
                      <p className="font-mono text-sm font-semibold text-foreground">{s.reviewsDecided}</p>
                      <p className="text-[9px] uppercase tracking-wide text-violet-200/45">reviews</p>
                    </div>
                    <div className="rounded-lg bg-violet-200/[0.05] px-2 py-1.5 text-center">
                      <p className={`font-mono text-sm font-semibold ${dormant ? "text-amber-200" : "text-emerald-200"}`}>{dormant ? "—" : lastActive.split(", ")[1] ?? lastActive}</p>
                      <p className="text-[9px] uppercase tracking-wide text-violet-200/45">last active</p>
                    </div>
                  </div>
                  {canManage && s.id !== admin?.id && (
                    <div className="mt-3 flex gap-1.5" onClick={(e) => e.stopPropagation()}>
                      {["super_admin", "admin", "teacher"].filter((r) => r !== s.role).map((r) => (
                        <button
                          key={r}
                          type="button"
                          onClick={() => roleMutation.mutate({ id: s.id, role: r })}
                          disabled={roleMutation.isPending}
                          className="rounded-md border border-violet-200/[0.12] bg-violet-200/[0.04] px-2 py-1 text-[10px] font-medium text-violet-200/70 transition-colors hover:bg-violet-200/[0.1] hover:text-violet-100"
                        >
                          → {r.replace("_", " ")}
                        </button>
                      ))}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </article>

      {/* Action mix */}
      {data && data.actionMix.length > 0 && (
        <article className={`${panel} p-5 sm:p-6`}>
          <p className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">What the team actually does</p>
          <h2 className="mt-0.5 text-lg font-semibold text-foreground">Audit footprint — 30 days</h2>
          <div className="mt-4 space-y-2">
            {data.actionMix.map((a) => (
              <div key={a.action} className="flex items-center gap-3">
                <span className="w-56 shrink-0 truncate font-mono text-[11px] text-violet-200/70">{a.action}</span>
                <div className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-violet-200/[0.06]">
                  <div className="h-full rounded-full bg-gradient-to-r from-violet-400/70 to-violet-300/40" style={{ width: `${(a.total / maxActionMix) * 100}%` }} />
                </div>
                <span className="w-10 shrink-0 text-right font-mono text-[11px] text-violet-200/60">{a.total}</span>
              </div>
            ))}
          </div>
        </article>
      )}

      {/* Onboarding dialog */}
      <Dialog open={onboardOpen} onOpenChange={(next) => { if (!next) setOnboardOpen(false); }}>
        <DialogContent className="max-h-[85vh] w-[calc(100vw-2rem)] max-w-md overflow-y-auto border-violet-200/15 bg-popover text-popover-foreground sm:rounded-2xl">
          <DialogHeader>
            <DialogTitle className="text-foreground">Onboard a staff member</DialogTitle>
            <DialogDescription className="text-violet-200/55">A temporary password is generated server-side and shown exactly once — hand it over in person.</DialogDescription>
          </DialogHeader>
          {tempPassword ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-emerald-300/20 bg-emerald-300/[0.06] p-4">
                <p className="flex items-center gap-2 text-sm font-semibold text-emerald-200"><CheckCircle2 size={15} />Account created</p>
                <p className="mt-2 text-[11px] uppercase tracking-[0.15em] text-violet-200/55">Temporary password — shown once</p>
                <code className="mt-1 block rounded-lg bg-black/25 p-3 font-mono text-base text-emerald-200">{tempPassword}</code>
              </div>
              <button type="button" className={accentCls} onClick={() => { setOnboardOpen(false); setObName(""); setObEmail(""); setObRole("teacher"); setTempPassword(null); }}>Done</button>
            </div>
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e) => { e.preventDefault(); if (obName.trim() && obEmail.trim()) onboardMutation.mutate(); }}
            >
              <div>
                <label htmlFor="ob-name" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Full name</label>
                <input id="ob-name" value={obName} onChange={(e) => setObName(e.target.value)} maxLength={120} required className={`${inputCls} mt-1.5`} placeholder="e.g. Abebe Kebede" />
              </div>
              <div>
                <label htmlFor="ob-email" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">School email</label>
                <input id="ob-email" type="email" value={obEmail} onChange={(e) => setObEmail(e.target.value)} maxLength={200} required className={`${inputCls} mt-1.5 font-mono`} placeholder="abebe@school.edu.et" />
              </div>
              <div>
                <label htmlFor="ob-role" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Role</label>
                <select id="ob-role" value={obRole} onChange={(e) => setObRole(e.target.value)} className={`${inputCls} mt-1.5`}>
                  <option value="teacher">Teacher — marking + viewing</option>
                  <option value="admin">Admin — operations + gateways</option>
                  <option value="super_admin">Super admin — full control incl. terminal</option>
                </select>
              </div>
              <button type="submit" className={`${accentCls} w-full`} disabled={onboardMutation.isPending}>
                {onboardMutation.isPending ? <LoaderCircle size={15} className="animate-spin" /> : <UserPlus size={15} />}Create account
              </button>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Activity drawer */}
      <Dialog open={activityId != null} onOpenChange={(next) => { if (!next) setActivityId(null); }}>
        <DialogContent className="max-h-[85vh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto border-violet-200/15 bg-popover text-popover-foreground sm:rounded-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-foreground">
              <BriefcaseBusiness size={16} className="text-violet-200" />
              {activity.data?.staff.name ?? "Staff member"} — activity
            </DialogTitle>
            <DialogDescription className="text-violet-200/55">Latest audited actions and review decisions.</DialogDescription>
          </DialogHeader>
          {activity.isLoading ? (
            <div className="space-y-2">{[0, 1, 2].map((i) => <div key={i} className="h-12 animate-pulse rounded-lg bg-violet-200/[0.07]" />)}</div>
          ) : activity.isError || !activity.data ? (
            <p className="text-sm text-rose-300">Activity could not be loaded.</p>
          ) : (
            <div className="space-y-4">
              {activity.data.decisions.length > 0 && (
                <div>
                  <p className="mb-2 text-xs font-semibold text-violet-200/75">Review decisions ({activity.data.decisions.length} latest)</p>
                  <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                    {activity.data.decisions.map((d) => (
                      <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-200/[0.09] bg-violet-200/[0.025] px-3 py-2">
                        <span className="text-xs text-foreground">{d.studentName ?? "unknown student"} · {(d.confidence * 100).toFixed(0)}%</span>
                        <span className={`rounded px-2 py-0.5 text-[9px] font-semibold uppercase ${d.status === "approved" ? "bg-emerald-300/10 text-emerald-200" : "bg-rose-300/10 text-rose-200"}`}>{d.status}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div>
                <p className="mb-2 text-xs font-semibold text-violet-200/75">Audited actions ({activity.data.actions.length} latest)</p>
                <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                  {activity.data.actions.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-200/[0.07] bg-violet-200/[0.02] px-3 py-1.5">
                      <span className="font-mono text-[11px] text-violet-200/80">{a.action}</span>
                      <span className="font-mono text-[10px] text-violet-200/40">{format(new Date(a.createdAt), "MMM d HH:mm:ss")}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
