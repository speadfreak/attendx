import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ReviewCandidates, type ReviewRow } from "@/lib/api";
import { GlowCard, SectionTitle, StatusBadge, StatusDot, ConfidenceChip, MeshBackground, GlowEmpty, confidenceTone } from "@/components/gx/Primitives";
import { FeedSkeletonRow, GlowSkeleton } from "@/components/gx/Skeletons";
import { useToast } from "@/hooks/use-toast";
import { useLiveEvents } from "@/hooks/useLiveEvents";
import { format } from "date-fns";
import {
  ShieldAlert, Check, X, Repeat, ScanFace, MapPin, Fingerprint, Gavel, AlertTriangle,
  Search, Timer, Gauge, Keyboard, Trophy,
} from "lucide-react";

/**
 * REVIEW QUEUE — every ambiguous face match awaiting an admin decision.
 * Card shows the descriptor fingerprint, expected seat hint (tie-breaker,
 * never auto-applied), top-3 candidates with scores, and one-click
 * approve / reject / reassign.
 */

/** Deterministic face-fingerprint visual from the review id (stable artwork). */
function FingerprintArt({ seed, tone }: { seed: number; tone: string }) {
  const bars = useMemo(() => {
    let x = seed * 9301 + 49297;
    const rand = () => {
      x = (x * 9301 + 49297) % 233280;
      return x / 233280;
    };
    return Array(24).fill(0).map(() => 25 + rand() * 75);
  }, [seed]);
  return (
    <div className="flex items-end gap-[2px] h-16">
      {bars.map((h, i) => (
        <div
          key={i}
          className="flex-1 rounded-t"
          style={{
            height: `${h}%`,
            background: `linear-gradient(180deg, rgb(var(--st-${tone}) / 0.9), rgb(var(--st-${tone}) / 0.25))`,
          }}
        />
      ))}
    </div>
  );
}

export default function ReviewQueuePage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { lastEvent } = useLiveEvents();
  const [candidates, setCandidates] = useState<Record<number, ReviewCandidates | null>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [band, setBand] = useState<"all" | "near" | "risky" | "unknown">("all");
  const [sort, setSort] = useState<"oldest" | "confidence" | "newest">("oldest");
  const [focusedId, setFocusedId] = useState<number | null>(null);
  const [decidedCount, setDecidedCount] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, []);

  const { data: reviews, isLoading, isError, error, refetch } = useQuery<ReviewRow[]>({
    queryKey: ["reviews"],
    queryFn: () => api.reviews(),
    refetchInterval: 15000,
  });

  useEffect(() => {
    if (lastEvent?.type === "review.created" || lastEvent?.type === "review.decided") {
      void refetch();
    }
  }, [lastEvent, refetch]);

  const loadCandidates = async (id: number) => {
    if (candidates[id] !== undefined) return;
    try {
      const data = await api.reviewCandidates(id);
      setCandidates((prev) => ({ ...prev, [id]: data }));
    } catch {
      setCandidates((prev) => ({ ...prev, [id]: null }));
    }
  };

  useEffect(() => {
    for (const r of reviews ?? []) void loadCandidates(r.id);
  }, [reviews]);

  const decide = async (id: number, decision: "approve" | "reject" | "reassign", studentId?: number) => {
    setBusyId(id);
    try {
      const result = await api.reviewDecision(id, decision, studentId ?? null);
      const labels = { approve: "approved", reject: "rejected", reassign: "reassigned" };
      toast({
        title: `Match ${labels[decision]}`,
        description: result.attendance
          ? `Attendance ${result.attendance.alreadyMarked ? "already existed" : "committed"} for today.`
          : "Review resolved.",
      });
      setDecidedCount((n) => n + 1);
      void refetch();
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    } catch (e: any) {
      toast({ title: "Decision failed", description: e.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const pendingCount = reviews?.length ?? 0;

  const stats = useMemo(() => {
    const rows = reviews ?? [];
    const avg = rows.length ? rows.reduce((a, r) => a + r.confidence, 0) / rows.length : 0;
    const oldest = rows.length ? Math.min(...rows.map((r) => +new Date(r.createdAt))) : null;
    return {
      avg,
      risky: rows.filter((r) => r.confidence < 0.6).length,
      near: rows.filter((r) => r.confidence >= 0.6).length,
      unknown: rows.filter((r) => !r.studentId).length,
      oldestWaitMin: oldest ? Math.max(0, Math.round((now - oldest) / 60000)) : 0,
    };
  }, [reviews, now]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    let rows = [...(reviews ?? [])];
    if (band === "near") rows = rows.filter((r) => r.confidence >= 0.6);
    if (band === "risky") rows = rows.filter((r) => r.confidence < 0.6);
    if (band === "unknown") rows = rows.filter((r) => !r.studentId);
    if (q) rows = rows.filter((r) =>
      [r.studentName ?? "", r.classroomName ?? "", r.source, String(r.id)].join(" ").toLowerCase().includes(q));
    if (sort === "oldest") rows.sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
    if (sort === "newest") rows.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
    if (sort === "confidence") rows.sort((a, b) => a.confidence - b.confidence);
    return rows;
  }, [reviews, search, band, sort]);

  // Operator keyboard mode: J/K move focus, A approves, X rejects the focused card.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (!visible.length) return;
      const idx = Math.max(0, visible.findIndex((r) => r.id === focusedId));
      if (e.key === "j" || e.key === "J") setFocusedId(visible[Math.min(visible.length - 1, idx + 1)].id);
      else if (e.key === "k" || e.key === "K") setFocusedId(visible[Math.max(0, idx - 1)].id);
      else if ((e.key === "a" || e.key === "A") && focusedId != null) {
        const row = visible.find((r) => r.id === focusedId);
        if (row?.studentId && busyId !== row.id) void decide(row.id, "approve");
      } else if ((e.key === "x" || e.key === "X") && focusedId != null) {
        const row = visible.find((r) => r.id === focusedId);
        if (row && busyId !== row.id) void decide(row.id, "reject");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, focusedId, busyId]);

  return (
    <div className="relative">
      <MeshBackground />
      <div className="relative z-10 space-y-5 max-w-6xl mx-auto">
        <div className="gx-page-header flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <SectionTitle className="gx-title-gradient" sub="Ambiguous face matches — one-click decisions">
            Review queue
          </SectionTitle>
          <div className="flex items-center gap-2">
            {decidedCount > 0 && (
              <span className="gx-chip gx-chip-emerald"><Trophy size={11} /> {decidedCount} decided this session</span>
            )}
            <span className="gx-chip gx-chip-amber">
              <ShieldAlert size={11} /> {pendingCount} pending
            </span>
          </div>
        </div>

        {/* ── Triage command strip ── */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { label: "Awaiting decision", value: String(pendingCount), sub: pendingCount ? "oldest first by default" : "queue clear", icon: Gavel, tone: "text-amber-300" },
            { label: "Average confidence", value: pendingCount ? `${Math.round(stats.avg * 100)}%` : "—", sub: `${stats.near} near-miss · ${stats.risky} risky`, icon: Gauge, tone: "text-cyan-300" },
            { label: "Oldest wait", value: pendingCount ? `${stats.oldestWaitMin}m` : "—", sub: stats.oldestWaitMin >= 30 ? "decide the oldest now" : "within target", icon: Timer, tone: stats.oldestWaitMin >= 30 ? "text-red-300" : "text-emerald-300" },
            { label: "Unknown faces", value: String(stats.unknown), sub: "no enrolled match attached", icon: Fingerprint, tone: "text-purple-300" },
          ].map((t) => (
            <GlowCard key={t.label} variant="gradient" className="p-3.5">
              <p className="flex items-center gap-1.5 text-[10px] text-foreground/40"><t.icon size={11} className={t.tone} /> {t.label}</p>
              <p className={`mt-1 text-2xl font-black font-mono ${t.tone}`}>{t.value}</p>
              <p className="text-[10px] text-foreground/35">{t.sub}</p>
            </GlowCard>
          ))}
        </div>

        <GlowCard hover={false} variant="gradient" className="p-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
              <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-foreground/30" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search student, classroom, source…"
                className="h-11 w-full rounded-lg border border-foreground/10 bg-muted pl-9 pr-3 text-xs text-foreground/80 focus:outline-none focus:border-amber-500/45"
                aria-label="Search review queue"
              />
            </div>
            {([
              { id: "all", label: `All ${pendingCount}` },
              { id: "near", label: `Near-miss ≥60% (${stats.near})` },
              { id: "risky", label: `Risky <60% (${stats.risky})` },
              { id: "unknown", label: `Unknown (${stats.unknown})` },
            ] as const).map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setBand(b.id)}
                className={`min-h-11 rounded-lg border px-3 text-xs font-semibold transition-all ${band === b.id ? "border-amber-500/40 bg-amber-500/15 text-amber-200" : "border-foreground/10 bg-foreground/[0.03] text-foreground/50 hover:text-foreground/80"}`}
              >
                {b.label}
              </button>
            ))}
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="h-11 rounded-lg border border-foreground/10 bg-muted px-3 text-xs text-foreground/70 focus:outline-none"
              aria-label="Sort review queue"
            >
              <option value="oldest">Oldest first</option>
              <option value="confidence">Lowest confidence</option>
              <option value="newest">Newest first</option>
            </select>
            <span className="ml-auto hidden items-center gap-1.5 text-[10px] text-foreground/30 lg:flex">
              <Keyboard size={12} /> J/K focus · A approve · X reject
            </span>
          </div>
        </GlowCard>

        {isLoading ? (
          <div className="space-y-3"><FeedSkeletonRow rows={4} /></div>
        ) : isError ? (
          <GlowCard variant="gradient" className="gx-empty-tint p-6">
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-6 py-8 text-center"
              role="alert"
            >
              <AlertTriangle size={26} className="text-destructive shrink-0" />
              <div>
                <p className="text-sm font-medium text-destructive">Failed to load review queue</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {error instanceof Error ? error.message : "Unknown error"} — pending matches are NOT lost, retry to reload them.
                </p>
              </div>
              <button type="button" onClick={() => void refetch()} className="st-badge st-badge-slate px-4 py-2">
                Retry
              </button>
            </div>
          </GlowCard>
        ) : !visible.length ? (
          <GlowCard variant="gradient" className="gx-empty-tint p-6">
            <GlowEmpty
              icon={<ScanFace size={26} />}
              title={pendingCount ? "Nothing matches this filter" : "Queue is clear"}
              hint={pendingCount ? "Clear the search or pick another confidence band." : "Low-confidence gate matches land here automatically — approve, reject or reassign them."}
            />
          </GlowCard>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {visible.map((review) => {
              const cands = candidates[review.id];
              const tone = confidenceTone(review.confidence);
              return (
                <GlowCard
                  key={review.id}
                  accent
                  variant="gradient"
                  className={`p-5 cursor-pointer transition-all ${focusedId === review.id ? "ring-2 ring-amber-400/60" : ""}`}
                >
                  <div onClick={() => setFocusedId(review.id)}>
                  <div className="flex items-start justify-between gap-3 mb-4">
                    <div className="flex items-center gap-3">
                      <div
                        className="w-11 h-11 rounded-xl flex items-center justify-center"
                        style={{
                          background: `rgba(var(--st-${tone}),0.10)`,
                          border: `1px solid rgba(var(--st-${tone}),0.25)`,
                          boxShadow: `0 0 14px rgba(var(--st-${tone}),0.2)`,
                        }}
                      >
                        <Fingerprint size={18} className={`st-${tone}`} />
                      </div>
                      <div>
                        <p className="text-sm font-semibold text-foreground/85">{review.studentName ?? "Unknown face"}</p>
                        <p className="text-[10px] text-foreground/35">
                          {review.classroomName ?? "no classroom"} — {review.source} — {format(new Date(review.createdAt), "HH:mm")}
                          {" · waiting "}{Math.max(0, Math.round((now - +new Date(review.createdAt)) / 60000))}m
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-1.5">
                      <ConfidenceChip confidence={review.confidence} />
                      {review.expectedSeat && (
                        <span className="st-badge st-badge-cyan" title="Seating-map tie-breaker hint — never auto-applied">
                          <MapPin size={10} /> seat {review.expectedSeat}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* descriptor fingerprint */}
                  <div className="rounded-xl bg-muted border border-foreground/10 p-3 mb-4">
                    <p className="text-[9px] text-foreground/30 mb-2">Captured face signature</p>
                    <FingerprintArt seed={review.id} tone={tone} />
                  </div>

                  {/* candidates */}
                  <div className="space-y-1.5 mb-4">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <p className="text-[9px] text-foreground/30">Top candidates</p>
                      {cands && cands.candidates.length >= 2 && (
                        <span className={`st-badge ${cands.candidates[0].confidence - cands.candidates[1].confidence >= 0.12 ? "st-badge-green" : "st-badge-amber"}`}>
                          {cands.candidates[0].confidence - cands.candidates[1].confidence >= 0.12
                            ? `clear leader +${Math.round((cands.candidates[0].confidence - cands.candidates[1].confidence) * 100)}%`
                            : "too close to call — look carefully"}
                        </span>
                      )}
                    </div>
                    {!cands ? (
                      <GlowSkeleton className="h-16 !rounded-lg" />
                    ) : cands.candidates.length === 0 ? (
                      <p className="text-xs text-foreground/30 italic">No face encodings to compare against.</p>
                    ) : (
                      cands.candidates.map((c, i) => (
                        <div
                          key={c.studentId}
                          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-foreground/[0.02] border border-foreground/10"
                        >
                          <span className="text-[10px] font-mono text-foreground/25 w-4">#{i + 1}</span>
                          <span className="text-xs text-foreground/75 flex-1 truncate">{c.name}</span>
                          <span className="text-[10px] font-mono text-foreground/30">d={c.distance}</span>
                          <ConfidenceChip confidence={c.confidence} />
                          <button
                            className="st-badge st-badge-purple"
                            disabled={busyId === review.id}
                            onClick={() => decide(review.id, "reassign", c.studentId)}
                            title="Mark this student present instead"
                          >
                            <Repeat size={10} /> assign
                          </button>
                        </div>
                      ))
                    )}
                  </div>

                  {/* actions */}
                  <div className="flex gap-2">
                    <button
                      disabled={busyId === review.id || !review.studentId}
                      onClick={() => decide(review.id, "approve")}
                      className="flex-1 py-2 rounded-lg text-xs font-semibold text-emerald-200 bg-emerald-500/12 border border-emerald-500/25 hover:bg-emerald-500/20 transition-all disabled:opacity-40"
                    >
                      <Check size={12} className="inline mr-1" /> Approve
                    </button>
                    <button
                      disabled={busyId === review.id}
                      onClick={() => decide(review.id, "reject")}
                      className="flex-1 py-2 rounded-lg text-xs font-semibold text-red-300 bg-red-500/12 border border-red-500/25 hover:bg-red-500/20 transition-all disabled:opacity-40"
                    >
                      <X size={12} className="inline mr-1" /> Reject
                    </button>
                  </div>
                  </div>
                </GlowCard>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
