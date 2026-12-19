import { useQuery } from "@tanstack/react-query";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AlertTriangle, PhoneOff, Users } from "lucide-react";
import { get } from "@/lib/api";

/**
 * Parent Reach — the data-quality + delivery analytics layer for the parent
 * notification system. In the Ethiopian context the silent killer of school
 * messaging is an unreachable parent: a phone number that cannot normalize
 * to E.164 never gets an alert and nobody notices. This panel makes the
 * invisible visible.
 */

interface ReachResponse {
  totalStudents: number;
  reachableStudents: number;
  unreachableCount: number;
  unreachable: Array<{ id: number; name: string; studentId: string; parentPhone: string; classroomName: string | null }>;
  volume14d: Array<{ day: string; total: number; delivered: number; failed: number }>;
  defaultCountry: string;
}

export function ParentReach() {
  const query = useQuery({ queryKey: ["ops-console", "reach"], queryFn: () => get<ReachResponse>("/ops-console/reach"), refetchInterval: 60_000 });
  const data = query.data;
  const coverage = data && data.totalStudents > 0 ? data.reachableStudents / data.totalStudents : null;

  return (
    <article className="gx-panel rounded-2xl p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Every parent, reached</p>
          <h2 className="mt-0.5 text-lg font-semibold text-foreground">Parent Reach</h2>
          <p className="mt-1 max-w-xl text-sm text-violet-200/60">Who would actually receive an alert today? Numbers that cannot normalize to E.164 (+{data?.defaultCountry ?? "251"} …) silently never get a message.</p>
        </div>
        <div className="flex gap-3">
          <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.025] px-4 py-2.5 text-center">
            <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45">Students</p>
            <p className="mt-0.5 font-mono text-xl font-semibold text-foreground">{data?.totalStudents ?? "…"}</p>
          </div>
          <div className={`rounded-xl border px-4 py-2.5 text-center ${coverage != null && coverage < 0.9 ? "border-amber-300/25 bg-amber-300/[0.06]" : "border-emerald-300/20 bg-emerald-300/[0.06]"}`}>
            <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45">Reachable</p>
            <p className="mt-0.5 font-mono text-xl font-semibold text-foreground">{coverage != null ? `${Math.round(coverage * 100)}%` : "…"}</p>
          </div>
        </div>
      </div>

      {query.isLoading ? (
        <div className="mt-4 grid gap-3 lg:grid-cols-[1.4fr_1fr]">
          <div className="h-52 animate-pulse rounded-xl bg-violet-200/[0.07]" />
          <div className="h-52 animate-pulse rounded-xl bg-violet-200/[0.07]" />
        </div>
      ) : query.isError || !data ? (
        <p className="mt-4 rounded-xl border border-rose-300/15 bg-rose-300/[0.06] p-3 text-sm text-rose-300">Parent reach could not be loaded.</p>
      ) : (
        <div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_1fr]">
          <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.02] p-3">
            <p className="mb-2 text-xs font-semibold text-violet-200/70">Notification volume — 14 days</p>
            {data.volume14d.length === 0 ? (
              <p className="flex h-44 items-center justify-center text-xs text-violet-200/45">No notifications sent in the last 14 days.</p>
            ) : (
              <div className="h-44">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data.volume14d} margin={{ top: 4, right: 8, bottom: 0, left: -18 }}>
                    <defs>
                      <linearGradient id="reachTotal" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#a78bfa" stopOpacity={0.45} />
                        <stop offset="100%" stopColor="#a78bfa" stopOpacity={0.03} />
                      </linearGradient>
                      <linearGradient id="reachDelivered" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#34d399" stopOpacity={0.4} />
                        <stop offset="100%" stopColor="#34d399" stopOpacity={0.03} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(139,92,246,0.12)" />
                    <XAxis dataKey="day" tick={{ fontSize: 9, fill: "rgba(196,181,253,0.55)" }} tickFormatter={(v: string) => v.slice(5)} />
                    <YAxis tick={{ fontSize: 9, fill: "rgba(196,181,253,0.55)" }} allowDecimals={false} />
                    <Tooltip
                      contentStyle={{ background: "#170f26", border: "1px solid rgba(139,92,246,0.3)", borderRadius: 10, fontSize: 12 }}
                      labelStyle={{ color: "#c4b5fd" }}
                    />
                    <Area type="monotone" dataKey="total" stroke="#a78bfa" fill="url(#reachTotal)" strokeWidth={2} name="sent" />
                    <Area type="monotone" dataKey="delivered" stroke="#34d399" fill="url(#reachDelivered)" strokeWidth={2} name="delivered" />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.02] p-3">
            <p className="flex items-center gap-2 text-xs font-semibold text-amber-200">
              <PhoneOff size={14} />Unreachable parents ({data.unreachableCount})
            </p>
            {data.unreachableCount === 0 ? (
              <p className="mt-3 rounded-lg border border-emerald-300/15 bg-emerald-300/[0.05] px-3 py-3 text-xs text-emerald-200/85">Every parent phone parses to a dialable number — full alert coverage.</p>
            ) : (
              <div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto pr-1">
                {data.unreachable.slice(0, 50).map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 rounded-lg border border-amber-300/15 bg-amber-300/[0.04] px-2.5 py-1.5">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-foreground">{s.name}</p>
                      <p className="font-mono text-[10px] text-violet-200/50">{s.studentId} · {s.classroomName ?? "no class"}</p>
                    </div>
                    <span className="shrink-0 rounded bg-amber-300/10 px-1.5 py-0.5 font-mono text-[9px] text-amber-200">{s.parentPhone || "EMPTY"}</span>
                  </div>
                ))}
              </div>
            )}
            {data.unreachableCount > 0 && (
              <p className="mt-2 flex items-start gap-1.5 text-[10px] leading-relaxed text-violet-200/45">
                <AlertTriangle size={11} className="mt-0.5 shrink-0 text-amber-300" />
                Fix these on the Students page — until then, {data.unreachableCount} familie{data.unreachableCount === 1 ? "y is" : "s are"} silently cut off from absence alerts.
              </p>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
