import { type ReactNode, type HTMLAttributes, type ComponentProps } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Phase 3 design system primitives — the layered glow-card language applied
 * consistently across every surface: soft outer glow + sharp inner border.
 */

export function GlowCard({
  children,
  className,
  accent = false,
  hover = true,
  variant,
  ...rest
}: {
  children: ReactNode;
  accent?: boolean;
  hover?: boolean;
  /** "gradient" adds the aurora gradient border + top sheen. Absent / "default" keeps original look. */
  variant?: "default" | "gradient";
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "gx-card",
        accent && "gx-card-accent",
        !hover && "gx-card-flat",
        variant === "gradient" && "card-gradient-border gx-top-sheen",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/**
 * Page and section titles — one grotesk face, solid ink, normal tracking.
 * Sentence case; no tracked ALL-CAPS, no gradient fills, no Space Grotesk.
 */
export function SectionTitle({
  children,
  sub,
  right,
  size = "page",
  className,
}: {
  children: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
  size?: "page" | "section";
  /** Extra classes for the h1 if a specific surface needs them. */
  className?: string;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-1">
      <div>
        <h1
          className={cn(
            size === "page"
              ? "text-2xl sm:text-3xl font-bold tracking-tight text-foreground"
              : "text-sm font-semibold tracking-normal text-foreground/85",
            className,
          )}
        >
          {children}
        </h1>
        {sub && <p className="text-xs text-muted-foreground mt-1">{sub}</p>}
      </div>
      {right && <div className="flex items-center gap-2">{right}</div>}
    </div>
  );
}

/** Status → color mapping used by every badge, dot and button. */
export type StatusTone = "green" | "amber" | "red" | "purple" | "cyan" | "slate";

export function statusToneFor(value?: string | null): StatusTone {
  switch (value) {
    case "present":
    case "online":
    case "done":
    case "approved":
    case "valid":
    case "sent":
    case "operational":
      return "green";
    case "late":
    case "pending":
    case "review":
    case "warning":
    case "running":
    case "already marked":
    case "duplicate":
      return "amber";
    case "absent":
    case "offline":
    case "failed":
    case "rejected":
    case "revoked":
    case "expired":
    case "error":
    case "no-identity":
      return "red";
    case "face":
    case "ai":
    case "primary":
      return "purple";
    case "qr":
      return "cyan";
    default:
      return "slate";
  }
}

export function StatusBadge({ value, label, tone }: { value?: string | null; label?: string; tone?: StatusTone }) {
  const t = tone ?? statusToneFor(value);
  return (
    <span className={`st-badge st-badge-${t}`}>
      {label ?? value ?? "—"}
    </span>
  );
}

export function StatusDot({ tone = "slate", pulse = false }: { tone?: StatusTone; pulse?: boolean }) {
  return (
    <span className="relative inline-flex">
      {pulse && (
        <span
          className="absolute inline-flex h-full w-full rounded-full opacity-60 animate-ping"
          style={{ background: `rgb(var(--st-${tone === "purple" ? "purple" : tone}))` }}
        />
      )}
      <span className={`st-dot st-dot-${tone} relative inline-flex`} />
    </span>
  );
}

/** Confidence tier → tone (green ≥ accept threshold, amber = review queue). */
export function confidenceTone(confidence: number, acceptThreshold = 0.72): StatusTone {
  if (confidence >= acceptThreshold) return "green";
  if (confidence >= 0.3) return "amber";
  return "red";
}

export function ConfidenceChip({ confidence, threshold }: { confidence: number; threshold?: number }) {
  const tone = confidenceTone(confidence, threshold);
  return (
    <span className={`st-badge st-badge-${tone} font-mono`}>
      {(confidence * 100).toFixed(0)}%
    </span>
  );
}

/** Animated gradient mesh backdrop — subtle, behind content. */
export function MeshBackground({ enabled = true }: { enabled?: boolean }) {
  if (!enabled) return null;
  return <div className="gx-mesh" aria-hidden="true" />;
}

/** Empty state — quiet, neutral. */
export function GlowEmpty({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-muted-foreground/70 text-center">
      <div
        className="w-14 h-14 rounded-xl flex items-center justify-center mb-3"
        style={{
          background: "hsl(var(--muted) / 0.6)",
          border: "1px solid hsl(var(--border))",
        }}
      >
        {icon}
      </div>
      <p className="text-sm text-foreground/55">{title}</p>
      {hint && <p className="text-xs text-muted-foreground/80 mt-1">{hint}</p>}
    </div>
  );
}

/* ============================================================
   PHASE 4 — AURORA PRIMITIVES (violet → fuchsia → rose → amber, teal accents)
   ============================================================ */

/**
 * Primary CTA alias retained for call sites; renders the solid amber button.
 */
export function AuroraBackground({
  enabled = true,
  className,
}: {
  enabled?: boolean;
  className?: string;
}) {
  if (!enabled) return null;
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none fixed inset-0 -z-10 overflow-hidden",
        className,
      )}
    />
  );
}

/**
 * Primary CTA — solid signature amber, graphite text, quiet focus ring.
 * Accepts every native <button> prop; `loading` swaps content for a spinner.
 */
export function GradientButton({
  children,
  className,
  style,
  type = "button",
  disabled,
  loading = false,
  loadingLabel = "Please wait...",
  ...rest
}: {
  children: ReactNode;
  loading?: boolean;
  loadingLabel?: string;
} & ComponentProps<"button">) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      style={{
        backgroundColor: "rgb(242, 169, 59)",
        boxShadow: "0 2px 8px rgba(0, 0, 0, 0.25)",
        ...style,
      }}
      className={cn(
        "gx-focus-ring relative inline-flex items-center justify-center gap-2 overflow-hidden rounded-lg px-5 py-2.5",
        "text-sm font-semibold text-[#0A0C10]",
        "transition-[transform,filter,background-color] duration-200 hover:brightness-95 active:scale-[0.98]",
        "disabled:cursor-not-allowed disabled:opacity-70",
        className,
      )}
      {...rest}
    >
      {loading ? (
        <span className="inline-flex items-center justify-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {loadingLabel}
        </span>
      ) : (
        children
      )}
    </button>
  );
}

/**
 * Glass surface - flat graphite panel + hairline border.
 */
export function GradientCard({
  children,
  className,
  style,
  glow = true,
  sheen = true,
  ...rest
}: {
  children: ReactNode;
  glow?: boolean;
  sheen?: boolean;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "card-gradient-border rounded-xl",
        className,
      )}
      style={{ boxShadow: "var(--gx-glow-outer)", ...style }}
      {...rest}
    >
      {children}
    </div>
  );
}
