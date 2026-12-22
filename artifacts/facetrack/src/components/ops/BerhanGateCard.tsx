import { useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, ArrowUpFromLine, Link2, RefreshCw, ShieldAlert, ShieldCheck, Sun } from "lucide-react";
import { api } from "@/lib/api";

/**
 * BERHAN GATE (Phase 11) — Proof-of-Crossing ledger, live in Operations.
 * Reads GET /gate/berhan/summary: crossings the Uno+Pi node proved
 * physically (sensor order = direction), including batches that synced
 * after a blackout. The hash chain is the point: offline history that
 * cannot be quietly edited before it reaches the server.
 */
export function BerhanGateCard() {
  const query = useQuery({
    queryKey: ["berhan-summary"],
    queryFn: api.berhanSummary,
    refetchInterval: 15_000,
  });
  const data = query.data;
  const confirmed = data?.byVerdict.confirmed ?? 0;
  const tailgate = data?.byVerdict.tailgate ?? 0;
  const suspect = (data?.byVerdict.suspect ?? 0) + (data?.byVerdict.loiter ?? 0);
  const entries = data?.byDirection.entry ?? 0;
  const exits = data?.byDirection.exit ?? 0;

  const metric = (label: string, value: number, sub: string) => (
    <div className="rounded-xl border border-violet-200/[0.08] bg-muted p-3">
      <p className="text-[11px] font-semibold text-violet-200/55">{label}</p>
      <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-foreground">{value}</p>
      <p className="mt-0.5 text-[11px] text-violet-200/45">{sub}</p>
    </div>
  );

  return (
    <article className="gx-panel rounded-2xl p-5 sm:p-6" aria-label="Berhan Gate">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold text-violet-200/55">Phase 11 · ብርሃን</p>
          <h2 className="mt-1 flex items-center gap-2 text-lg font-semibold tracking-tight text-foreground">
            <Sun size={18} className="text-amber-300" aria-hidden />
            Berhan Gate — Proof-of-Crossing
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-violet-200/55">
            One Arduino Uno proves the physical crossing, the Raspberry Pi seals it in a
            hash-chained offline ledger, and AttendX syncs it exactly once — blackout or not.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
          className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-violet-200/15 bg-violet-200/[0.06] px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-violet-200/[0.12] disabled:opacity-45"
          aria-label="Refresh Berhan Gate summary"
        >
          <RefreshCw size={14} className={query.isFetching ? "animate-spin" : ""} aria-hidden />
          Refresh
        </button>
      </div>

      {query.isLoading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-hidden>
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-[92px] animate-pulse rounded-xl bg-violet-200/[0.07]" />
          ))}
        </div>
      ) : query.isError ? (
        <p className="rounded-xl border border-rose-300/15 bg-rose-300/[0.06] p-3 text-sm text-rose-300/80" role="alert">
          Berhan summary is temporarily unavailable. The gate node keeps recording offline regardless.
        </p>
      ) : !data || data.total === 0 ? (
        <div className="rounded-xl border border-dashed border-violet-200/15 px-4 py-6 text-center">
          <ShieldCheck size={20} className="mx-auto text-amber-200/70" aria-hidden />
          <p className="mt-2 text-sm font-medium text-foreground">No Berhan crossings synced yet</p>
          <p className="mx-auto mt-1 max-w-xl text-xs leading-relaxed text-violet-200/45">
            Flash <span className="font-mono">AttendXBerhanGate.ino</span> from the Arduino Lab,
            wire the HC-SR04 outside and the IR beam on the threshold line, and crossings will
            appear here — including any recorded while the school was offline.
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {metric("Confirmed crossings", confirmed, "last 24 hours, both sensors agreed")}
            {metric("Entries / exits", entries, `${exits} exits in the same window`)}
            {metric("Tailgate alarms", tailgate, "second body on one proof")}
            {metric("Suspect / loiter", suspect, "sent to review, never guessed")}
          </div>
          <div className="mt-4 rounded-xl border border-violet-200/[0.08] bg-muted p-3">
            <p className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Link2 size={14} className="text-amber-300" aria-hidden />
              Latest sealed crossings
              <span className="font-normal text-violet-200/40">({data.total} in the ledger)</span>
            </p>
            <ul className="mt-2 space-y-1.5">
              {data.recent.map((row) => (
                <li
                  key={row.eventId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-violet-200/65"
                >
                  {row.direction === "exit" ? (
                    <ArrowUpFromLine size={13} className="text-violet-300" aria-hidden />
                  ) : (
                    <ArrowDownToLine size={13} className="text-emerald-300" aria-hidden />
                  )}
                  <span className="font-medium capitalize text-foreground/85">
                    {row.direction} · {row.verdict.replaceAll("_", " ")}
                  </span>
                  <span className="font-mono">{row.sensorOrder}</span>
                  <span>{row.confidence}% confidence</span>
                  <span>{new Date(row.occurredAt).toLocaleString()}</span>
                  <span className="ml-auto hidden font-mono text-[10px] text-violet-200/35 sm:inline">
                    #{row.eventHash.slice(0, 10)}
                  </span>
                  {row.verdict === "tailgate" && (
                    <ShieldAlert size={13} className="text-rose-300" aria-label="Tailgate alarm" />
                  )}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </article>
  );
}
