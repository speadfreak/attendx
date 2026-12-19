import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, TerminalSquare } from "lucide-react";
import { Link } from "wouter";
import { get } from "@/lib/api";
import { OpsTerminal } from "@/components/ops/OpsTerminal";

/**
 * Full-page immersive Ops Terminal — same audit-logged shell as the
 * Operations page embed, with room to breathe (taller output pane).
 */

interface ReadinessResponse {
  score: number;
  max: number;
  grade: string;
  checks: Array<{ key: string; label: string; weight: number; score: number; detail: string }>;
}

export default function OpsTerminalPage() {
  const readiness = useQuery({ queryKey: ["ops-console", "readiness"], queryFn: () => get<ReadinessResponse>("/ops-console/readiness"), refetchInterval: 60_000 });
  const r = readiness.data;

  return (
    <div className="mx-auto w-full max-w-[1200px] min-w-0 space-y-4 pb-10">
      <header className="gx-top-sheen relative overflow-hidden rounded-2xl border border-violet-200/10 bg-[radial-gradient(ellipse_at_top_right,rgba(139,92,246,0.16),transparent_48%),linear-gradient(120deg,hsl(var(--card)),hsl(var(--background)))] px-5 py-6 sm:px-7">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="mb-3 flex items-center gap-2 text-violet-200/60">
              <span className="h-1.5 w-1.5 rounded-full bg-violet-300" />
              <span className="text-[11px] font-semibold uppercase tracking-[0.15em]">AttendX / Administration</span>
            </div>
            <h1 className="gx-title-gradient flex items-center gap-3 text-3xl font-semibold tracking-[-0.04em] sm:text-4xl">
              <TerminalSquare size={30} className="text-violet-200" />Ops Terminal
            </h1>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-violet-200/60">
              Direct operator access to the parent-alert pipeline: gateways, queue recovery, live sends, settings — every command audit-logged.
            </p>
          </div>
          <Link href="/operations" className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-violet-200/15 bg-violet-200/[0.06] px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-violet-200/[0.12]">
            <ArrowLeft size={15} />Back to Operations
          </Link>
        </div>
      </header>

      <OpsTerminal />

      {/* Readiness strip — instant context for the shell session */}
      {r && (
        <div className="gx-panel rounded-2xl p-4">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-3xl font-bold text-foreground">{r.score}</span>
              <span className="font-mono text-sm text-violet-200/50">/{r.max}</span>
              <span className={`rounded-lg px-2.5 py-1 font-mono text-sm font-bold ${r.grade === "A" ? "bg-emerald-300/10 text-emerald-200" : r.grade === "B" ? "bg-violet-300/10 text-violet-200" : r.grade === "C" ? "bg-amber-300/10 text-amber-200" : "bg-rose-300/10 text-rose-200"}`}>{r.grade}</span>
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap gap-x-4 gap-y-1">
              {r.checks.map((c) => (
                <span key={c.key} className="inline-flex items-center gap-1.5 text-[10.5px] text-violet-200/60" title={c.detail}>
                  <span className={`h-1.5 w-1.5 rounded-full ${c.score >= c.weight ? "bg-emerald-300" : c.score > 0 ? "bg-amber-300" : "bg-rose-300"}`} />
                  {c.label}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
