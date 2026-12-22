import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  type FraudSignal,
  type FraudSignalSeverity,
  type FraudSignalStatus,
  type FraudSummary,
} from "@/lib/api";
import { GlowCard, MeshBackground, SectionTitle, GlowEmpty } from "@/components/gx/Primitives";
import { FeedSkeletonRow } from "@/components/gx/Skeletons";
import { useToast } from "@/hooks/use-toast";
import { formatDistanceToNow } from "date-fns";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  Rocket,
  Users,
  MapPinOff,
  Network,
  Check,
  X,
  EyeOff,
  RotateCcw,
  ChevronDown,
  Fingerprint,
  Search,
  Radar,
  Gauge,
  Layers3,
} from "lucide-react";

/**
 * FRAUD RADAR — Phase 6 proxy-fraud signals (lib/fraud.ts engine output).
 * Staff triage: filter, review evidence, then acknowledge / resolve / dismiss
 * each signal. Summary tiles poll every 30s; list uses offset pagination.
 */

const PAGE_SIZE = 25;

const KIND_META: Record<string, { label: string; icon: typeof TrendingUp }> = {
  impossible_travel: { label: "Impossible travel", icon: TrendingUp },
  burst_scan: { label: "Burst scan", icon: Rocket },
  badge_sharing: { label: "Badge sharing", icon: Users },
  proxy_farm: { label: "Proxy farm", icon: Network },
  geofence_violation: { label: "Geofence violation", icon: MapPinOff },
};

const KINDS = Object.keys(KIND_META) as Array<keyof typeof KIND_META>;

/** severity → chip class + score-bar fill (no blue/indigo: red/amber/slate family). */
const SEVERITY_META: Record<FraudSignalSeverity, { label: string; chip: string; bar: string }> = {
  critical: { label: "Critical", chip: "st-badge st-badge-red", bar: "bg-red-500" },
  high: { label: "High", chip: "st-badge st-badge-amber", bar: "bg-amber-500" },
  medium: {
    label: "Medium",
    chip: "st-badge border-amber-500/15 bg-amber-500/[0.06] text-amber-200/80",
    bar: "bg-amber-500/60",
  },
  low: { label: "Low", chip: "st-badge st-badge-slate", bar: "bg-slate-500" },
};

const STATUS_KEYS = ["open", "acknowledged", "resolved", "dismissed"] as const;
const SEVERITY_KEYS = ["critical", "high", "medium", "low"] as const;

const STATUS_META: Record<FraudSignalStatus, { label: string; chip: string }> = {
  open: { label: "Open", chip: "bg-red-500/10 border-red-500/30 text-red-300" },
  acknowledged: { label: "Ack", chip: "bg-amber-500/10 border-amber-500/30 text-amber-300" },
  resolved: { label: "Resolved", chip: "bg-emerald-500/10 border-emerald-500/30 text-emerald-300" },
  dismissed: { label: "Dismissed", chip: "bg-foreground/[0.04] border-foreground/10 text-foreground/40" },
};

/** Radix Select can't use empty-string values — "all" is the sentinel. */
const ALL = "all";

/** Parse the structured evidence JSON into compact key/value chips. */
function evidencePairs(evidence: string | null): Array<[string, string]> {
  if (!evidence) return [];
  try {
    const obj = JSON.parse(evidence) as Record<string, unknown>;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return Object.entries(obj)
        .slice(0, 4)
        .map(([k, v]) => [k, String(v)] as [string, string]);
    }
    return [];
  } catch {
    return [[ "raw", evidence.slice(0, 80) ] as [string, string]];
  }
}

function relTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return formatDistanceToNow(new Date(iso), { addSuffix: true });
  } catch {
    return "—";
  }
}

/** Score mini progress bar (0-100) tinted by severity. */
function ScoreBar({ score, severity }: { score: number; severity: FraudSignalSeverity }) {
  const pct = Math.max(0, Math.min(100, score));
  return (
    <div className="flex items-center gap-2 min-w-0">
      <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden" role="presentation">
        <div className={`h-full rounded-full ${SEVERITY_META[severity].bar}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="text-[10px] font-mono text-foreground/40 w-8 text-right shrink-0">{pct}</span>
    </div>
  );
}

type DecideAction = "acknowledged" | "resolved" | "dismissed";

export default function FraudSignalsPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // ── filters ──
  const [status, setStatus] = useState<FraudSignalStatus | typeof ALL>(ALL);
  const [kind, setKind] = useState<string>(ALL);
  const [severity, setSeverity] = useState<FraudSignalSeverity | typeof ALL>(ALL);

  // ── decide dialog ──
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"newest" | "score" | "severity">("severity");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [decideTarget, setDecideTarget] = useState<{ signal: FraudSignal; action: DecideAction } | null>(null);
  const [decideNote, setDecideNote] = useState("");
  const [deciding, setDeciding] = useState(false);

  // ── queries ──
  const summaryQuery = useQuery<FraudSummary>({
    queryKey: ["fraud-summary"],
    queryFn: api.fraudSummary,
    refetchInterval: 30000, // summary only — list refetches on decide / filters
  });

  const filters = {
    status: status === ALL ? undefined : status,
    kind: kind === ALL ? undefined : kind,
    severity: severity === ALL ? undefined : severity,
    limit: PAGE_SIZE,
  };
  const filtersKey = JSON.stringify(filters);

  const listQuery = useInfiniteQuery({
    queryKey: ["fraud-signals", filtersKey],
    queryFn: ({ pageParam }) => api.listFraudSignals({ ...filters, offset: pageParam as number }),
    initialPageParam: 0,
    getNextPageParam: (last, allPages) =>
      last.length === PAGE_SIZE ? allPages.length * PAGE_SIZE : undefined,
  });

  const signals = useMemo(
    () => listQuery.data?.pages.flatMap((p) => p) ?? [],
    [listQuery.data],
  );

  const summary = summaryQuery.data;

  // ── threat model: one honest number for the whole campus ──
  const openCount = summary?.byStatus?.open ?? 0;
  const ackCount = summary?.byStatus?.acknowledged ?? 0;
  const criticalOpen = summary?.openCritical ?? 0;
  const threat =
    criticalOpen > 0
      ? { label: "CRITICAL", tone: "text-red-300", ring: "rgba(232,82,79,0.55)", hint: `${criticalOpen} critical signal${criticalOpen === 1 ? "" : "s"} still open — decide these first.` }
      : openCount > 0
        ? { label: "ELEVATED", tone: "text-amber-300", ring: "rgba(242,169,59,0.5)", hint: `${openCount} open signal${openCount === 1 ? "" : "s"} awaiting triage.` }
        : ackCount > 0
          ? { label: "WATCHING", tone: "text-cyan-300", ring: "rgba(45,212,191,0.45)", hint: "Everything open has been acknowledged — close them out." }
          : { label: "CLEAR", tone: "text-emerald-300", ring: "rgba(52,211,153,0.45)", hint: "No open proxy-fraud signals. The radar keeps sweeping every scan." };

  const kindRows = useMemo(() => {
    const byKind = summary?.byKind ?? {};
    const max = Math.max(1, ...Object.values(byKind));
    return KINDS.map((k) => ({ kind: k, count: byKind[k] ?? 0, pct: ((byKind[k] ?? 0) / max) * 100 }))
      .sort((a, b) => b.count - a.count);
  }, [summary]);

  const visibleSignals = useMemo(() => {
    const q = search.trim().toLowerCase();
    const sevRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    const filtered = q
      ? signals.filter((s) =>
          [s.studentName ?? "", String(s.id), s.kind, s.detail ?? "", s.terminalId ?? "", s.gateId ?? ""]
            .join(" ").toLowerCase().includes(q))
      : [...signals];
    if (sort === "score") filtered.sort((a, b) => b.score - a.score);
    else if (sort === "severity")
      filtered.sort((a, b) => (sevRank[a.severity] ?? 4) - (sevRank[b.severity] ?? 4) || b.score - a.score);
    else filtered.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
    return filtered;
  }, [signals, search, sort]);

  const toggleSelected = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const bulkDecide = async (action: DecideAction) => {
    const ids = [...selected];
    if (!ids.length || bulkBusy) return;
    setBulkBusy(true);
    let ok = 0;
    for (const id of ids) {
      try {
        await api.decideFraudSignal(id, { status: action, note: "Bulk triage from Fraud Radar" });
        ok += 1;
      } catch { /* counted below */ }
    }
    setBulkBusy(false);
    setSelected(new Set());
    toast({
      title: `Bulk ${action}: ${ok}/${ids.length}`,
      description: ok === ids.length ? "All selected signals updated." : "Some signals failed — refresh and retry the rest.",
      variant: ok === ids.length ? "default" : "destructive",
    });
    void queryClient.invalidateQueries({ queryKey: ["fraud-signals"] });
    void queryClient.invalidateQueries({ queryKey: ["fraud-summary"] });
    void queryClient.invalidateQueries({ queryKey: ["fraud-summary-nav"] });
  };

  const openDecide = (signal: FraudSignal, action: DecideAction) => {
    setDecideNote("");
    setDecideTarget({ signal, action });
  };

  const submitDecide = async () => {
    if (!decideTarget) return;
    setDeciding(true);
    try {
      await api.decideFraudSignal(decideTarget.signal.id, {
        status: decideTarget.action,
        note: decideNote.trim() || undefined,
      });
      toast({
        title: `Signal ${decideTarget.action}`,
        description: `#${decideTarget.signal.id} marked ${decideTarget.action}.`,
      });
      setDecideTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["fraud-signals"] });
      void queryClient.invalidateQueries({ queryKey: ["fraud-summary"] });
      void queryClient.invalidateQueries({ queryKey: ["fraud-summary-nav"] }); // sidebar badge
    } catch (e: any) {
      toast({ title: "Decision failed", description: e.message, variant: "destructive" });
    } finally {
      setDeciding(false);
    }
  };

  const hasFilters = status !== ALL || kind !== ALL || severity !== ALL;
  const resetFilters = () => {
    setStatus(ALL);
    setKind(ALL);
    setSeverity(ALL);
  };

  const actionable = (s: FraudSignal) => s.status === "open" || s.status === "acknowledged";

  return (
    <div className="relative">
      <MeshBackground />
      <div className="relative z-10 space-y-5 max-w-6xl mx-auto pb-6">
        <div className="gx-page-header">
          <SectionTitle className="gx-title-gradient" sub="Proxy-fraud signals — triage & decide">Fraud radar</SectionTitle>
        </div>

        {/* ── Threat hero: radar sweep + campus threat level ── */}
        <GlowCard variant="gradient" className="p-4 sm:p-5">
          <div className="flex flex-col md:flex-row md:items-center gap-5">
            <div className="relative mx-auto md:mx-0 h-32 w-32 shrink-0" aria-hidden="true">
              <div className="absolute inset-0 rounded-full border" style={{ borderColor: threat.ring }} />
              <div className="absolute inset-[18%] rounded-full border border-foreground/10" />
              <div className="absolute inset-[36%] rounded-full border border-foreground/10" />
              <div
                className="absolute inset-0 rounded-full motion-reduce:hidden"
                style={{
                  background: `conic-gradient(from 0deg, ${threat.ring} 0deg, transparent 70deg, transparent 360deg)`,
                  animation: "spin 5s linear infinite",
                  maskImage: "radial-gradient(circle, black 0%, black 68%, transparent 70%)",
                  WebkitMaskImage: "radial-gradient(circle, black 0%, black 68%, transparent 70%)",
                }}
              />
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <Radar size={18} className={threat.tone} />
                <span className={`text-sm font-black tracking-widest ${threat.tone}`}>{threat.label}</span>
                <span className="text-[9px] text-foreground/35">campus threat</span>
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground/85 flex items-center gap-2">
                <Gauge size={14} className={threat.tone} /> {threat.hint}
              </p>
              <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                {[
                  { label: "Open", value: openCount, tone: "text-red-300" },
                  { label: "Critical open", value: criticalOpen, tone: "text-red-300" },
                  { label: "Acknowledged", value: ackCount, tone: "text-amber-300" },
                  { label: "Resolved", value: summary?.byStatus?.resolved ?? 0, tone: "text-emerald-300" },
                ].map((t) => (
                  <div key={t.label} className="rounded-xl border border-foreground/10 bg-foreground/[0.02] px-2 py-2.5">
                    <p className={`text-xl font-black font-mono ${t.tone}`}>{t.value}</p>
                    <p className="text-[9px] text-foreground/35">{t.label}</p>
                  </div>
                ))}
              </div>
              <div className="mt-3 space-y-1.5">
                {kindRows.filter((r) => r.count > 0).map((r) => (
                  <button
                    key={r.kind}
                    type="button"
                    onClick={() => setKind(kind === r.kind ? ALL : r.kind)}
                    className="flex w-full items-center gap-2 text-left group"
                    title={`Filter to ${KIND_META[r.kind].label}`}
                  >
                    <span className="w-32 shrink-0 truncate text-[10px] text-foreground/45 group-hover:text-foreground/80">
                      {KIND_META[r.kind].label}
                    </span>
                    <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                      <span className="block h-full rounded-full bg-amber-500/70" style={{ width: `${r.pct}%` }} />
                    </span>
                    <span className="w-8 shrink-0 text-right font-mono text-[10px] text-foreground/40">{r.count}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </GlowCard>

        {/* ── Summary chips ─────────────────────────────── */}
        <div className="flex flex-wrap items-center gap-2">
          {STATUS_KEYS.map((k) => {
            const meta = STATUS_META[k];
            const count = summary?.byStatus?.[k] ?? 0;
            const active = status === k;
            return (
              <button
                key={k}
                onClick={() => setStatus(active ? ALL : k)}
                className={`min-h-11 inline-flex items-center gap-2 px-3.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer ${
                  active
                    ? meta.chip + " ring-1 ring-foreground/20"
                    : meta.chip + " opacity-80 hover:opacity-100"
                }`}
              >
                {meta.label}
                <span className="font-mono text-[11px] opacity-70">{count}</span>
              </button>
            );
          })}
          {(summary?.openCritical ?? 0) > 0 && (
            <span
              className="min-h-11 inline-flex items-center gap-2 px-3.5 rounded-xl border border-red-500/50 bg-red-500/20 text-red-300 text-xs font-bold"
              style={{ boxShadow: "0 0 18px rgba(232,82,79,0.25)" }}
            >
              <ShieldAlert size={14} className="animate-pulse" />
              {summary!.openCritical} critical open
            </span>
          )}
        </div>

        {/* ── Filters ───────────────────────────────────── */}
        <GlowCard hover={false} variant="gradient" className="p-3 sm:p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={status} onValueChange={(v) => setStatus(v as FraudSignalStatus | typeof ALL)}>
              <SelectTrigger className="h-11 w-[150px] text-xs bg-muted border-foreground/10" aria-label="Filter by status">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All statuses</SelectItem>
                {STATUS_KEYS.map((k) => (
                  <SelectItem key={k} value={k}>{STATUS_META[k].label}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={kind} onValueChange={setKind}>
              <SelectTrigger className="h-11 w-[180px] text-xs bg-muted border-foreground/10" aria-label="Filter by kind">
                <SelectValue placeholder="Kind" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All kinds</SelectItem>
                {KINDS.map((k) => (
                  <SelectItem key={k} value={k}>{KIND_META[k].label}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={severity} onValueChange={(v) => setSeverity(v as FraudSignalSeverity | typeof ALL)}>
              <SelectTrigger className="h-11 w-[150px] text-xs bg-muted border-foreground/10" aria-label="Filter by severity">
                <SelectValue placeholder="Severity" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All severities</SelectItem>
                {SEVERITY_KEYS.map((k) => (
                  <SelectItem key={k} value={k}>{SEVERITY_META[k].label}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Button
              variant="ghost"
              onClick={resetFilters}
              disabled={!hasFilters}
              className="h-11 px-3 text-xs text-foreground/40 hover:text-foreground/80 hover:bg-foreground/5"
            >
              <RotateCcw size={13} className="mr-1.5" /> Reset
            </Button>

            <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
              <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-foreground/30" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search student, #id, gate, terminal…"
                className="h-11 w-full rounded-lg border border-foreground/10 bg-muted pl-9 pr-3 text-xs text-foreground/80 focus:outline-none focus:border-amber-500/45"
                aria-label="Search fraud signals"
              />
            </div>
            <Select value={sort} onValueChange={(v) => setSort(v as typeof sort)}>
              <SelectTrigger className="h-11 w-[160px] text-xs bg-muted border-foreground/10" aria-label="Sort signals">
                <SelectValue placeholder="Sort" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="severity">Severity first</SelectItem>
                <SelectItem value="score">Highest score</SelectItem>
                <SelectItem value="newest">Newest first</SelectItem>
              </SelectContent>
            </Select>
            <button
              type="button"
              onClick={() => { setStatus("open"); setSeverity("critical"); }}
              className="min-h-11 rounded-lg border border-red-500/30 bg-red-500/10 px-3 text-xs font-semibold text-red-300 hover:bg-red-500/20"
            >
              Critical open
            </button>
            <span className="ml-auto text-[10px] font-mono text-foreground/25 hidden sm:block">
              {visibleSignals.length} shown
            </span>
          </div>
        </GlowCard>

        {/* ── Signal list ───────────────────────────────── */}
        {listQuery.isLoading ? (
          <div className="space-y-3"><FeedSkeletonRow rows={4} /></div>
        ) : listQuery.isError ? (
          <GlowCard variant="gradient" className="gx-empty-tint p-6">
            <GlowEmpty
              icon={<ShieldAlert size={26} />}
              title="Couldn't load signals"
              hint={(listQuery.error as Error).message}
            />
          </GlowCard>
        ) : visibleSignals.length === 0 ? (
          <GlowCard variant="gradient" className="gx-empty-tint p-6">
            <GlowEmpty
              icon={<ShieldCheck size={26} />}
              title={hasFilters ? "No signals match these filters" : "No signals — campus is clean"}
              hint={
                hasFilters
                  ? "Try widening the filters or reset them."
                  : "The fraud engine watches every scan for proxy patterns — anything suspicious lands here."
              }
            />
          </GlowCard>
        ) : (
          <div className="space-y-3">
            {selected.size > 0 && (
              <div className="sticky top-2 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-background/90 px-3 py-2 backdrop-blur">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-amber-200">
                  <Layers3 size={13} /> {selected.size} selected
                </span>
                {(["acknowledged", "resolved", "dismissed"] as const).map((a) => (
                  <button
                    key={a}
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => void bulkDecide(a)}
                    className="min-h-9 rounded-lg border border-foreground/15 bg-foreground/[0.04] px-3 text-[11px] font-semibold text-foreground/75 hover:bg-foreground/10 disabled:opacity-40"
                  >
                    {bulkBusy ? "Working…" : a === "acknowledged" ? "Acknowledge all" : a === "resolved" ? "Resolve all" : "Dismiss all"}
                  </button>
                ))}
                <button type="button" onClick={() => setSelected(new Set())} className="ml-auto text-[11px] text-foreground/40 hover:text-foreground/80">
                  Clear
                </button>
              </div>
            )}
            {visibleSignals.map((s) => {
              const sev = (SEVERITY_KEYS as readonly string[]).includes(s.severity)
                ? (s.severity as FraudSignalSeverity)
                : "low";
              const kindMeta = KIND_META[s.kind] ?? { label: s.kind, icon: Fingerprint };
              const KindIcon = kindMeta.icon;
              const stKey = (STATUS_KEYS as readonly string[]).includes(s.status)
                ? (s.status as FraudSignalStatus)
                : null;
              const evPairs = evidencePairs(s.evidence);
              const related = s.relatedScanIds?.length ?? 0;
              return (
                <GlowCard key={s.id} variant="gradient" className="gx-glow-hover p-4 sm:p-5">
                  {/* header row */}
                  <div className="flex items-start gap-3">
                    {actionable(s) && (
                      <input
                        type="checkbox"
                        checked={selected.has(s.id)}
                        onChange={() => toggleSelected(s.id)}
                        className="mt-2.5 h-4 w-4 shrink-0 accent-amber-500"
                        aria-label={`Select signal ${s.id} for bulk triage`}
                      />
                    )}
                    <div
                      className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                      style={{
                        background: sev === "critical" ? "rgba(232,82,79,0.10)" : "rgba(242,169,59,0.10)",
                        border: `1px solid ${sev === "critical" ? "rgba(232,82,79,0.25)" : "rgba(242,169,59,0.25)"}`,
                      }}
                    >
                      <KindIcon size={17} className={sev === "critical" ? "text-red-400" : "text-amber-400"} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <p className="text-sm font-semibold text-foreground/85 truncate">
                          {s.studentName ?? "Unknown student"}
                        </p>
                        <span className="text-[11px] text-foreground/35">{kindMeta.label}</span>
                        <span className={SEVERITY_META[sev].chip}>{SEVERITY_META[sev].label}</span>
                        {stKey && (
                          <span className={`st-badge ${STATUS_META[stKey].chip}`}>{STATUS_META[stKey].label}</span>
                        )}
                      </div>
                      <p className="text-[10px] text-foreground/30 mt-0.5">
                        #{s.id} — {relTime(s.createdAt)}
                      </p>
                    </div>
                  </div>

                  {/* detail */}
                  {s.detail && (
                    <p className="text-xs text-foreground/50 mt-3 leading-relaxed break-words">{s.detail}</p>
                  )}

                  {/* score bar */}
                  <div className="mt-3">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-[9px] text-foreground/30">Fraud score</span>
                    </div>
                    <ScoreBar score={s.score} severity={sev} />
                  </div>

                  {/* meta chips */}
                  <div className="flex flex-wrap items-center gap-1.5 mt-3">
                    {s.terminalId && <span className="st-badge st-badge-slate font-mono">term {s.terminalId}</span>}
                    {s.gateId && <span className="st-badge st-badge-cyan font-mono">gate {s.gateId}</span>}
                    {related > 0 && (
                      <span className="st-badge st-badge-slate" title={`Related scan ids: ${s.relatedScanIds.join(", ")}`}>
                        +{related} related scan{related === 1 ? "" : "s"}
                      </span>
                    )}
                    {evPairs.map(([k, v]) => (
                      <span key={k} className="st-badge st-badge-slate font-mono text-[9px]">
                        {k}: {v}
                      </span>
                    ))}
                  </div>

                  {/* resolution info or actions */}
                  {actionable(s) ? (
                    <div className="flex flex-col sm:flex-row gap-2 mt-4">
                      {s.status === "open" && (
                        <button
                          disabled={listQuery.isFetching}
                          onClick={() => openDecide(s, "acknowledged")}
                          className="min-h-11 flex-1 py-2.5 rounded-lg text-xs font-semibold text-amber-200 bg-amber-500/12 border border-amber-500/25 hover:bg-amber-500/20 transition-all disabled:opacity-40"
                        >
                          <Check size={13} className="inline mr-1.5" /> Acknowledge
                        </button>
                      )}
                      <button
                        disabled={listQuery.isFetching}
                        onClick={() => openDecide(s, "resolved")}
                        className="min-h-11 flex-1 py-2.5 rounded-lg text-xs font-semibold text-emerald-200 bg-emerald-500/12 border border-emerald-500/25 hover:bg-emerald-500/20 transition-all disabled:opacity-40"
                      >
                        <Check size={13} className="inline mr-1.5" /> Resolve
                      </button>
                      <button
                        disabled={listQuery.isFetching}
                        onClick={() => openDecide(s, "dismissed")}
                        className="min-h-11 flex-1 py-2.5 rounded-lg text-xs font-semibold text-foreground/60 bg-foreground/[0.04] border border-foreground/10 hover:bg-foreground/10 transition-all disabled:opacity-40"
                      >
                        <EyeOff size={13} className="inline mr-1.5" /> Dismiss
                      </button>
                    </div>
                  ) : (
                    (s.resolvedAt || s.resolveNote) && (
                      <p className="text-[10px] text-foreground/30 mt-3">
                        {s.resolveNote ? `Note: ${s.resolveNote} — ` : ""}
                        decided {relTime(s.resolvedAt)}
                      </p>
                    )
                  )}
                </GlowCard>
              );
            })}

            {/* load more */}
            {listQuery.hasNextPage && (
              <div className="flex justify-center pt-1">
                <Button
                  variant="ghost"
                  onClick={() => void listQuery.fetchNextPage()}
                  disabled={listQuery.isFetchingNextPage}
                  className="min-h-11 px-6 text-xs text-foreground/50 hover:text-foreground/85 hover:bg-foreground/5 border border-foreground/10"
                >
                  {listQuery.isFetchingNextPage ? (
                    "Loading…"
                  ) : (
                    <>
                      Load more <ChevronDown size={14} className="ml-1.5" />
                    </>
                  )}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Decide confirm dialog ──────────────────────── */}
      <Dialog open={!!decideTarget} onOpenChange={(o) => { if (!o) setDecideTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-foreground/90">
              <ShieldAlert size={16} className="text-amber-400" />
              {decideTarget?.action === "acknowledged" && "Acknowledge signal"}
              {decideTarget?.action === "resolved" && "Resolve signal"}
              {decideTarget?.action === "dismissed" && "Dismiss signal"}
            </DialogTitle>
            <DialogDescription>
              {decideTarget?.action === "acknowledged" &&
                "Mark that you've seen this signal. It stays on the radar but leaves the open queue."}
              {decideTarget?.action === "resolved" &&
                "Close this signal as handled — use this when fraud was confirmed and dealt with."}
              {decideTarget?.action === "dismissed" &&
                "Dismiss as a false positive. The dedupe window still applies until it expires."}
              {decideTarget && (
                <span className="block mt-2 text-foreground/50">
                  Signal #{decideTarget.signal.id}
                  {decideTarget.signal.studentName ? ` — ${decideTarget.signal.studentName}` : ""}
                  {" — "}
                  {KIND_META[decideTarget.signal.kind]?.label ?? decideTarget.signal.kind}
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={decideNote}
            onChange={(e) => setDecideNote(e.target.value)}
            placeholder="Optional note (max 500 chars) — context for the audit trail…"
            rows={3}
            maxLength={500}
            className="text-xs"
          />
          <DialogFooter className="gap-2">
            <Button
              variant="ghost"
              onClick={() => setDecideTarget(null)}
              disabled={deciding}
              className="min-h-11 text-foreground/50 hover:text-foreground/85"
            >
              <X size={14} className="mr-1.5" /> Cancel
            </Button>
            <Button
              onClick={() => void submitDecide()}
              disabled={deciding}
              className="min-h-11 bg-purple-600 hover:bg-purple-500 text-white"
            >
              <Check size={14} className="mr-1.5" />
              {deciding ? "Saving…" : "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

