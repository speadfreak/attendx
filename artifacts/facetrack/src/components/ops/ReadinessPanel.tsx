import { useQuery } from "@tanstack/react-query";
import { Activity } from "lucide-react";
import { get } from "@/lib/api";

/**
 * School Readiness Score — one composite number a director (or a judge)
 * can read at a glance: is this school's attendance + parent-alert
 * pipeline actually healthy today? Seven weighted checks: live gateway,
 * gateway-device heartbeat, 7-day delivery rate, queue backlog, parent
 * phone data quality, review backlog, background job health.
 */

interface ReadinessCheck {
  key: string;
  label: string;
  weight: number;
  score: number;
  detail: string;
}

interface ReadinessResponse {
  score: number;
  max: number;
  grade: string;
  checks: ReadinessCheck[];
}

function checkTone(ratio: number): "green" | "amber" | "red" {
  if (ratio >= 0.85) return "green";
  if (ratio >= 0.4) return "amber";
  return "red";
}

export function ReadinessPanel() {
  const query = useQuery({
    queryKey: ["ops-console", "readiness"],
    queryFn: () => get<ReadinessResponse>("/ops-console/readiness"),
    refetchInterval: 120_000,
    retry: false,
  });
  const data = query.data;

  if (query.isLoading) {
    return (
      <article className="gx-panel rounded-xl p-5 sm:p-6" aria-busy="true">
        <div className="h-5 w-40 animate-pulse rounded bg-muted" />
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {Array(6).fill(0).map((_, i) => <div key={i} className="h-12 animate-pulse rounded-lg bg-muted/70" />)}
        </div>
      </article>
    );
  }

  if (query.isError || !data) {
    return (
      <article className="gx-panel rounded-xl p-5 sm:p-6">
        <p className="text-sm text-muted-foreground">Readiness score could not be loaded right now.</p>
      </article>
    );
  }

  const pct = data.max > 0 ? Math.round((data.score / data.max) * 100) : 0;
  const tone = checkTone(pct / 100);

  return (
    <article className="gx-panel rounded-xl p-5 sm:p-6" aria-label="School readiness score">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-foreground">School readiness score</h2>
          <p className="mt-1 max-w-xl text-sm text-muted-foreground">
            One composite number for the whole pipeline: gateway, device heartbeat, delivery rate, queue backlog,
            parent phone data quality, review backlog and job health.
          </p>
        </div>
        <div className="flex items-center gap-4">
          <p className="counter-num text-4xl tab-nums text-[rgb(242,169,59)]">
            {pct}<span className="text-base text-muted-foreground">/100</span>
          </p>
          <span className={`st-badge st-badge-${tone} h-fit`}>Grade {data.grade}</span>
        </div>
      </div>

      <div className="mt-5 grid gap-3 md:grid-cols-2">
        {data.checks.map((c) => {
          const ratio = c.weight > 0 ? c.score / c.weight : 0;
          const bar = ratio >= 0.85 ? "rgb(74, 222, 128)" : ratio >= 0.4 ? "rgb(242, 169, 59)" : "rgb(232, 82, 79)";
          return (
            <div key={c.key} className="rounded-lg border border-border bg-foreground/5 p-3.5">
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs font-medium text-foreground/80">{c.label}</p>
                <p className="font-mono text-[11px] tab-nums text-muted-foreground">{c.score}/{c.weight}</p>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-foreground/10">
                <div
                  className="h-full rounded-full transition-all duration-700"
                  style={{ width: `${Math.max(4, Math.round(ratio * 100))}%`, background: bar }}
                />
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{c.detail}</p>
            </div>
          );
        })}
      </div>

      <p className="mt-4 flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Activity size={12} />
        Refreshes every two minutes. Run the Recovery sweep below when the queue or delivery checks are dragging the score down.
      </p>
    </article>
  );
}
