import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronRight, LoaderCircle, TerminalSquare, Trash2, Wifi, WifiOff } from "lucide-react";
import { post } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";

/**
 * AttendX Ops Terminal — a real operator shell over the HTTP API.
 * Super-admin only on the backend; every keystroke command is audit-logged.
 * Local features: command history (↑/↓), tab completion, Ctrl+L clear,
 * CRT scanline presentation, tone-colored output.
 */

export interface TermLine {
  text: string;
  tone: "ok" | "warn" | "err" | "dim" | "acc" | "plain";
}

interface ExecResponse {
  lines: TermLine[];
  data?: unknown;
}

const TONE_CLASS: Record<TermLine["tone"], string> = {
  ok: "text-emerald-300",
  warn: "text-amber-300",
  err: "text-rose-300",
  dim: "text-violet-200/45",
  acc: "text-violet-200 font-semibold",
  plain: "text-violet-100/85",
};

const HINTS = [
  "help", "banner", "status", "provider", "gateways", "devices", "queue",
  "failed", "stuck", "dead", "retry", "retry-all", "rescue", "reconcile",
  "send", "logs", "settings get", "settings set", "templates", "students",
  "today", "audit", "staff", "reach", "score", "uptime", "date", "clear", "whoami",
];

const BOOT_LINES: TermLine[] = [
  { text: "  ╔══════════════════════════════════════════════════════════╗", tone: "acc" },
  { text: "  ║   A T T E N D X   —   O P S   T E R M I N A L   v2.0     ║", tone: "acc" },
  { text: "  ║   Parent-alert pipeline — Gateways — Recovery — Reach    ║", tone: "acc" },
  { text: "  ╚══════════════════════════════════════════════════════════╝", tone: "acc" },
  { text: "  booting … gateway registry online", tone: "dim" },
  { text: "  audit logger attached — every command is recorded", tone: "dim" },
  { text: "  type `help` for the command list, Tab completes, ↑/↓ walks history", tone: "dim" },
];

export function OpsTerminal({ compact = false }: { compact?: boolean }) {
  const { admin } = useAuth();
  const isSuper = admin?.role === "super_admin";
  const [lines, setLines] = useState<TermLine[]>([]);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const [bootsSeen, setBootsSeen] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Boot sequence — animate the banner once per mount (and per un-lock).
  useEffect(() => {
    if (!isSuper || bootsSeen > 0) return;
    let i = 0;
    const timer = setInterval(() => {
      setLines((prev) => [...prev, BOOT_LINES[i]]);
      i += 1;
      if (i >= BOOT_LINES.length) {
        clearInterval(timer);
        setBootsSeen((b) => b + 1);
      }
    }, 90);
    return () => clearInterval(timer);
  }, [isSuper, bootsSeen]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const exec = useMutation({
    mutationFn: async (command: string) => {
      const res = await post<ExecResponse>("/ops-console/terminal", { command });
      return { command, ...res };
    },
    onSuccess: ({ command, lines: out }) => {
      setLines((prev) => [
        ...prev,
        { text: `attendx@ops:~$ ${command}`, tone: "dim" },
        ...out,
      ]);
      setHistory((h) => [...h.filter((c) => c !== command), command]);
      setHistoryIdx(null);
    },
    onError: (err: Error) => {
      setLines((prev) => [
        ...prev,
        { text: `terminal error: ${err.message}`, tone: "err" },
      ]);
    },
  });

  const submit = useCallback(() => {
    const cmd = input.trim();
    setInput("");
    if (!cmd) return;
    if (cmd === "clear" || cmd === "cls") {
      setLines([]);
      setHistory((h) => [...h.filter((c) => c !== cmd), cmd]);
      return;
    }
    exec.mutate(cmd);
  }, [input, exec]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (history.length === 0) return;
      const idx = historyIdx == null ? history.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(idx);
      setInput(history[idx] ?? "");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (historyIdx == null) return;
      const idx = historyIdx + 1;
      if (idx >= history.length) {
        setHistoryIdx(null);
        setInput("");
      } else {
        setHistoryIdx(idx);
        setInput(history[idx] ?? "");
      }
    } else if (e.key === "Tab") {
      e.preventDefault();
      const current = input.trim();
      if (!current) return;
      const match = HINTS.find((h) => h.startsWith(current) && h !== current);
      if (match) setInput(match + " ");
    } else if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      setLines([]);
    } else if (e.key === "c" && e.ctrlKey) {
      e.preventDefault();
      setLines((prev) => [...prev, { text: "^C", tone: "dim" }]);
      setInput("");
    }
  };

  if (!isSuper) {
    return (
      <div className="gx-panel rounded-2xl p-6 text-center">
        <TerminalSquare size={22} className="mx-auto mb-2 text-violet-200/40" />
        <p className="text-sm font-medium text-foreground">Ops Terminal is a super-admin surface</p>
        <p className="mt-1 text-xs text-violet-200/55">The shell can re-send parent SMS, edit settings and inspect every gateway — super admins only.</p>
      </div>
    );
  }

  return (
    <div className={`gx-panel relative overflow-hidden rounded-2xl ${compact ? "p-4" : "p-5 sm:p-6"}`}>
      {/* CRT scanline overlay */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-[0.35]"
        style={{ background: "repeating-linear-gradient(0deg, rgba(139,146,160,0.05) 0px, rgba(139,146,160,0.05) 1px, transparent 1px, transparent 3px)" }}
      />
      <div className="relative mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-violet-200/15 bg-violet-200/[0.06]">
            <TerminalSquare size={16} className="text-violet-200" />
          </span>
          <div>
            <p className="font-mono text-sm font-semibold tracking-wide text-foreground">attendx@ops:~</p>
            <p className="text-[10px] text-violet-200/45">operator shell — audit-logged</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-300/20 bg-emerald-300/[0.08] px-2 py-1 font-mono text-[10px] text-emerald-200">
            {exec.isPending ? <LoaderCircle size={11} className="animate-spin" /> : <Wifi size={11} />}
            {exec.isPending ? "executing" : "connected"}
          </span>
          <button
            type="button"
            onClick={() => setLines([])}
            className="inline-flex items-center gap-1.5 rounded-md border border-violet-200/15 bg-violet-200/[0.05] px-2 py-1 text-[10px] font-medium text-violet-200/70 hover:bg-violet-200/[0.1]"
            aria-label="Clear terminal"
          >
            <Trash2 size={11} />clear
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        role="log"
        aria-label="Terminal output"
        onClick={() => inputRef.current?.focus()}
        className={`relative cursor-text overflow-y-auto rounded-xl border border-violet-200/[0.12] bg-[#0b0614]/90 p-3.5 font-mono text-[12.5px] leading-relaxed shadow-[inset_0_0_40px_rgba(139,146,160,0.06)] ${compact ? "h-[300px]" : "h-[420px]"}`}
      >
        {lines.map((l, i) => (
          <pre key={i} className={`whitespace-pre-wrap break-words ${TONE_CLASS[l?.tone ?? "plain"] ?? ""}`}>{l?.text ?? ""}</pre>
        ))}
        {exec.isPending && <pre className="whitespace-pre-wrap text-violet-200/40">▌ executing…</pre>}
      </div>

      <div className="relative mt-3 flex items-center gap-2 rounded-xl border border-violet-200/[0.14] bg-[#0b0614]/90 px-3 py-2.5 focus-within:border-violet-300/40">
        <ChevronRight size={15} className="shrink-0 text-violet-300" />
        <span className="shrink-0 font-mono text-xs text-violet-200/60">attendx@ops:~$</span>
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={exec.isPending}
          maxLength={500}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-label="Terminal command input"
          placeholder={exec.isPending ? "running…" : "type a command — help, status, rescue, send +2519…"}
          className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-violet-50 outline-none placeholder:text-violet-200/30"
        />
        <span className="h-4 w-2 animate-pulse bg-violet-300/80" aria-hidden="true" />
      </div>

      <div className="relative mt-2 flex flex-wrap gap-1.5">
        {HINTS.slice(0, 12).map((h) => (
          <button
            key={h}
            type="button"
            onClick={() => { setInput(h + " "); inputRef.current?.focus(); }}
            className="rounded-md border border-violet-200/[0.1] bg-violet-200/[0.03] px-2 py-0.5 font-mono text-[10px] text-violet-200/55 transition-colors hover:bg-violet-200/[0.09] hover:text-violet-100"
          >
            {h}
          </button>
        ))}
        <span className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-mono text-[10px] text-violet-200/35">
          ↑/↓ history — Tab complete — Ctrl+L clear
        </span>
      </div>
    </div>
  );
}
