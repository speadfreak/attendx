import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertOctagon, CheckCircle2, HeartPulse, Inbox, LoaderCircle, RotateCcw, ShieldAlert, Timer, XCircle, Zap } from "lucide-react";
import { get, post } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

/**
 * Recovery Center — everything about parent notifications that DIDN'T land:
 * queue health, stuck messages, dead letters, and a one-click rescue sweep
 * (reconcile → rescue stuck → retry failed) with a transparent run log.
 */

interface RecoveryResponse {
  statusCounts: Record<string, number>;
  providerBreakdown7d: Array<{ provider: string; total: number }>;
  failed24h: number;
  retryable: number;
  stuck: number;
  stuckMinutes: number;
  stuckRows: Array<{ id: number; studentName: string | null; parentPhone: string; message: string; provider: string; sentAt: string }>;
  pending: number;
  deadLetters: Array<{
    id: number;
    studentName: string | null;
    parentPhone: string;
    message: string;
    status: string;
    provider: string;
    errorCode: string | null;
    errorMessage: string | null;
    attempts: number;
    sentAt: string;
  }>;
  delivered7d: number;
  finished7d: number;
  deliveryRate7d: number | null;
  avgDeliverySeconds: number | null;
  errorCodes: Array<{ code: string | null; total: number }>;
}

interface RescueResponse {
  ok: boolean;
  mode: string;
  log: Array<{ step: string; detail: string }>;
  remaining: { retryable: number; stuck: number };
}

const pct = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v * 100)}%`);

function Tile({ label, value, tone = "plain", hint }: { label: string; value: string | number; tone?: "plain" | "good" | "warn" | "bad"; hint?: string }) {
  const valueCls = tone === "good" ? "text-emerald-200" : tone === "warn" ? "text-amber-200" : tone === "bad" ? "text-rose-200" : "text-foreground";
  return (
    <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.025] px-3.5 py-3">
      <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45">{label}</p>
      <p className={`mt-1 font-mono text-xl font-semibold ${valueCls}`}>{value}</p>
      {hint && <p className="mt-0.5 text-[10px] text-violet-200/40">{hint}</p>}
    </div>
  );
}

export function RecoveryCenter() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["ops-console", "recovery"], queryFn: () => get<RecoveryResponse>("/ops-console/recovery"), refetchInterval: 20_000 });
  const data = query.data;

  const rescueMutation = useMutation({
    mutationFn: (mode: string) => post<RescueResponse>("/ops-console/recovery/rescue", { mode }),
    onSuccess: (res) => {
      toast({ title: "Recovery sweep finished", description: res.log.map((l) => l.detail).join(" ") });
      void qc.invalidateQueries({ queryKey: ["ops-console", "recovery"] });
    },
    onError: (err: Error) => toast({ title: "Recovery failed", description: err.message, variant: "destructive" }),
  });

  const cancelMutation = useMutation({
    mutationFn: (id: number) => post<{ ok: boolean }>(`/ops-console/recovery/cancel/${id}`),
    onSuccess: () => {
      toast({ title: "Message canceled", description: "It can never reach a parent now." });
      void qc.invalidateQueries({ queryKey: ["ops-console", "recovery"] });
    },
    onError: (err: Error) => toast({ title: "Cancel failed", description: err.message, variant: "destructive" }),
  });

  const retryOneMutation = useMutation({
    mutationFn: (id: number) => post<{ ok: boolean }>(`/sms-logs/${id}/retry`),
    onSuccess: () => {
      toast({ title: "Retry queued", description: "A fresh attempt row was created with retry lineage." });
      void qc.invalidateQueries({ queryKey: ["ops-console", "recovery"] });
    },
    onError: (err: Error) => toast({ title: "Retry refused", description: err.message, variant: "destructive" }),
  });

  const counts = data?.statusCounts ?? {};
  const deliveryRate = data?.deliveryRate7d;
  const rateTone = deliveryRate == null ? "plain" : deliveryRate >= 0.9 ? "good" : deliveryRate >= 0.7 ? "warn" : "bad";

  return (
    <article className="gx-panel rounded-2xl p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Parent alert reliability</p>
          <h2 className="mt-0.5 text-lg font-semibold text-foreground">Recovery Center</h2>
          <p className="mt-1 max-w-xl text-sm text-violet-200/60">Messages that failed, got stuck without a verdict, or died even after a retry — with one-click rescue. Honest history: a retry never rewrites the original failure.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-violet-200/15 bg-violet-200/[0.06] px-3.5 text-sm font-medium text-foreground hover:bg-violet-200/[0.12]" onClick={() => rescueMutation.mutate("reconcile")} disabled={rescueMutation.isPending}>
            <HeartPulse size={14} />Sync statuses
          </button>
          <button type="button" className="gx-btn-accent inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-3.5 text-sm font-semibold text-white disabled:opacity-45" onClick={() => rescueMutation.mutate("full")} disabled={rescueMutation.isPending}>
            {rescueMutation.isPending ? <LoaderCircle size={15} className="animate-spin" /> : <Zap size={15} />}Run full rescue
          </button>
        </div>
      </div>

      {query.isLoading ? (
        <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => <div key={i} className="h-20 animate-pulse rounded-xl bg-violet-200/[0.07]" />)}
        </div>
      ) : query.isError || !data ? (
        <p className="mt-4 rounded-xl border border-rose-300/15 bg-rose-300/[0.06] p-3 text-sm text-rose-300">Recovery health could not be loaded.</p>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
            <Tile label="Queued" value={counts.queued ?? 0} tone={(counts.queued ?? 0) > 0 ? "warn" : "plain"} />
            <Tile label="Sent" value={counts.sent ?? 0} />
            <Tile label="Delivered" value={counts.delivered ?? 0} tone="good" />
            <Tile label="Failed" value={counts.failed ?? 0} tone={(counts.failed ?? 0) > 0 ? "bad" : "plain"} hint={`${data.failed24h} in 24h`} />
            <Tile label="Retryable" value={data.retryable} tone={data.retryable > 0 ? "warn" : "good"} hint="failed, no newer attempt" />
            <Tile label="Stuck" value={data.stuck} tone={data.stuck > 0 ? "bad" : "good"} hint={`queued >${data.stuckMinutes}m`} />
            <Tile label="Delivery rate" value={pct(deliveryRate)} tone={rateTone} hint="7-day truth" />
          </div>

          {data.errorCodes.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45">Top failure codes (7d):</span>
              {data.errorCodes.map((e) => (
                <span key={e.code ?? "?"} className="rounded-md border border-rose-300/15 bg-rose-300/[0.06] px-2 py-0.5 font-mono text-[10px] text-rose-200/80">{e.code ?? "?"} ×{e.total}</span>
              ))}
            </div>
          )}

          {/* Rescue run log */}
          {rescueMutation.data?.log && rescueMutation.data.log.length > 0 && (
            <div className="mt-3 rounded-xl border border-violet-200/[0.1] bg-[#0b0614]/80 p-3 font-mono text-[11.5px]">
              <p className="mb-1.5 text-violet-200/70">rescue run log</p>
              {rescueMutation.data.log.map((l, i) => (
                <p key={i} className="text-violet-100/80"><span className="text-emerald-300">[{l.step}]</span> {l.detail}</p>
              ))}
              <p className="mt-1 text-violet-200/45">remaining: retryable {rescueMutation.data.remaining.retryable} · stuck {rescueMutation.data.remaining.stuck}</p>
            </div>
          )}

          {/* Stuck rows */}
          {data.stuckRows.length > 0 && (
            <div className="mt-4">
              <p className="flex items-center gap-2 text-sm font-semibold text-amber-200"><Timer size={15} />Stuck in queue — no gateway verdict for {data.stuckMinutes}+ minutes</p>
              <div className="mt-2 max-h-48 space-y-2 overflow-y-auto pr-1">
                {data.stuckRows.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/20 bg-amber-300/[0.04] px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-foreground">#{r.id} · {r.studentName ?? "unknown"} → {r.parentPhone}</p>
                      <p className="truncate font-mono text-[10px] text-violet-200/50">{r.provider} · {new Date(r.sentAt).toLocaleString()} · {r.message.slice(0, 60)}</p>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button type="button" className="inline-flex items-center gap-1 rounded-md border border-violet-200/15 bg-violet-200/[0.06] px-2.5 py-1 text-[11px] text-foreground hover:bg-violet-200/[0.12]" onClick={() => rescueMutation.mutate("stuck")} disabled={rescueMutation.isPending}>
                        <Zap size={11} />Rescue
                      </button>
                      <button type="button" className="inline-flex items-center gap-1 rounded-md border border-rose-300/20 bg-rose-400/10 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-400/15" onClick={() => cancelMutation.mutate(r.id)} disabled={cancelMutation.isPending}>
                        <XCircle size={11} />Cancel
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Dead letters */}
          <div className="mt-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-rose-200"><AlertOctagon size={15} />Dead letters — failed even after a retry ({data.deadLetters.length})</p>
            {data.deadLetters.length === 0 ? (
              <p className="mt-2 flex items-center gap-2 rounded-lg border border-emerald-300/15 bg-emerald-300/[0.05] px-3 py-2.5 text-xs text-emerald-200/85"><CheckCircle2 size={14} />No dead letters — the automated pipeline is winning.</p>
            ) : (
              <div className="mt-2 max-h-72 space-y-2 overflow-y-auto pr-1">
                {data.deadLetters.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-300/15 bg-rose-300/[0.04] px-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs font-semibold text-foreground">#{r.id} · {r.studentName ?? "unknown"}</p>
                        <span className="font-mono text-[10px] text-violet-200/55">{r.parentPhone}</span>
                        {r.errorCode && <span className="rounded bg-rose-300/10 px-1.5 py-0.5 font-mono text-[9px] text-rose-200">{r.errorCode}</span>}
                        <span className="rounded bg-violet-200/[0.08] px-1.5 py-0.5 text-[9px] text-violet-200/60">{r.attempts} attempt{r.attempts === 1 ? "" : "s"}</span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[10.5px] leading-relaxed text-violet-200/55">{r.errorMessage ?? r.message.slice(0, 120)}</p>
                    </div>
                    <button type="button" className="inline-flex shrink-0 items-center gap-1 rounded-md border border-violet-200/15 bg-violet-200/[0.06] px-2.5 py-1 text-[11px] text-foreground hover:bg-violet-200/[0.12]" onClick={() => retryOneMutation.mutate(r.id)} disabled={retryOneMutation.isPending}>
                      <RotateCcw size={11} />Retry once more
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Provider mix */}
          {data.providerBreakdown7d.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.15em] text-violet-200/45">Carrier mix (7d):</span>
              {data.providerBreakdown7d.map((p) => (
                <span key={p.provider} className="inline-flex items-center gap-1 rounded-md border border-violet-200/[0.1] bg-violet-200/[0.04] px-2 py-0.5 text-[10px] text-violet-200/70">
                  <Inbox size={10} />{p.provider} ×{p.total}
                </span>
              ))}
              {data.avgDeliverySeconds != null && (
                <span className="inline-flex items-center gap-1 rounded-md border border-emerald-300/15 bg-emerald-300/[0.05] px-2 py-0.5 text-[10px] text-emerald-200/80">
                  <ShieldAlert size={10} />avg time-to-deliver {data.avgDeliverySeconds < 90 ? `${Math.round(data.avgDeliverySeconds)}s` : `${Math.round(data.avgDeliverySeconds / 60)}m`}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </article>
  );
}
