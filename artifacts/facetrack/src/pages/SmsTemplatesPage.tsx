import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { GlowCard, SectionTitle, MeshBackground, GlowEmpty } from "@/components/gx/Primitives";
import { GlowSkeleton } from "@/components/gx/Skeletons";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import { MessageSquare, Save, Loader2, Variable, Eye, AlertTriangle, Languages } from "lucide-react";

/**
 * SMS TEMPLATE MANAGER — the present/late/absent messages were hardcoded.
 * They're now editable with variable placeholders and the absent template
 * is fully wired to the absent sweep + manual absent marks.
 *
 * Phase 8 adds the escalation family: tier 1 (Notice), tier 2 (Concern),
 * tier 3 (Urgent), the improvement recognition message and the weekly
 * digest — all wired into the escalation engine, all editable here, and all
 * covered by the four multilingual presets (Amharic, Afaan Oromoo,
 * Tigrinya, English). New placeholders: {absence_count} {late_count}
 * {window_days} {attendance_rate}.
 */

type Templates = {
  present: string; late: string; absent: string;
  escalation_t1: string; escalation_t2: string; escalation_t3: string;
  improvement: string; weekly_digest: string;
};

const VARIABLES = [
  "{student_name}", "{time}", "{classroom}", "{status}", "{date}", "{school}",
  "{absence_count}", "{late_count}", "{window_days}", "{attendance_rate}",
];

const DEFAULTS: Templates = {
  present: "AttendX: {student_name} arrived in class at {time}. All is well.",
  late: "AttendX: {student_name} arrived late to class at {time}.",
  absent: "AttendX alert: {student_name} has not arrived in class. Please check immediately.",
  escalation_t1: "AttendX notice: your child {student_name} has been absent {absence_count} times in the last {window_days} days. Please follow up.",
  escalation_t2: "AttendX: this is a repeat notice — {student_name} has now missed {absence_count} days. Please contact the school office to discuss.",
  escalation_t3: "AttendX URGENT: {student_name}'s attendance requires immediate parent follow-up — {absence_count} absences in {window_days} days. Please contact the school today.",
  improvement: "AttendX: good news — {student_name}'s attendance has improved over the last {window_days} days. Thank you for your support.",
  weekly_digest: "AttendX weekly summary: {student_name} — {absence_count} absences and {late_count} late arrivals in the last {window_days} days ({attendance_rate}% attendance).",
};

/**
 * Multilingual presets — Ethiopia's parents speak Amharic, Afaan Oromo and
 * Tigrinya. One tap fills ALL EIGHT templates in the chosen language so the
 * alert that lands on a parent's phone reads natively. An absence alert in
 * the family's language gets answered; an English one gets ignored.
 */
const LANGUAGE_PRESETS: Array<{ name: string; note: string; templates: Templates }> = [
  {
    name: "English",
    note: "default",
    templates: DEFAULTS,
  },
  {
    name: "አማርኛ — Amharic",
    note: "widely spoken in Addis Ababa & highlands",
    templates: {
      present: "AttendX: {student_name} ወደ ትምህርት ቤት ደረሰ። ሰዓት {time}። ሁሉም በሰላም ነው።",
      late: "AttendX: {student_name} ወደ ትምህርት ቤት አሳልፎ ደረሰ። ሰዓት {time}።",
      absent: "AttendX ማሳሰቢያ፦ {student_name} ወደ ትምህርት ቤት አልደረሰም። እባክዎ ወዲያውኑ ይመልከቱ።",
      escalation_t1: "AttendX ማሳሰቢያ፦ ልጅዎ {student_name} ባለፉት {window_days} ቀናት {absence_count} ጊዜ ወደ ትምህርት ቤት አልገባም። እባክዎ ይከታተሉ።",
      escalation_t2: "AttendX፦ ይህ ድገማ ማሳሰቢያ ነው — {student_name} {absence_count} ቀናትን አሳልፏል። እባክዎ ከትምህርት ቤቱ ቢሮ ጋር ይነጋገሩ።",
      escalation_t3: "AttendX አስቸኳይ፦ የ{student_name} ከታችነት ወዲያውኑ የወላጅ ተኳካሄ ይጠይቃል — ባለፉት {window_days} ቀናት {absence_count} ጊዜ። እባክዎ ዛሬ ይደውሉ።",
      improvement: "AttendX በሩክ ዜና፦ {student_name} የተሻለ ከታችነት አሳይቷል። እናመሰግናለን።",
      weekly_digest: "AttendX ሳምንታዊ ሪፖርት፦ {student_name} — ባለፉት {window_days} ቀናት {absence_count} ጊዜ ጎድሏል፣ {late_count} ጊዜ አሳልፏል ({attendance_rate}% ከታችነት)።",
    },
  },
  {
    name: "Afaan Oromoo",
    note: "widest first language in Ethiopia",
    templates: {
      present: "AttendX: {student_name} gara manaa barumsaa nagee dhufe. Sa'aatiin {time}.",
      late: "AttendX: {student_name} daabee gara manaa barumsaa dhufe. Sa'aatiin {time}.",
      absent: "AttendX: {student_name} gara manaa barumsaa hin dhufne. Maaloo akka dhiyeessan nu beeksisaa.",
      escalation_t1: "AttendX yaada: ijilleen keessan {student_name} guyyoota {window_days} darban yeroo {absence_count} manaa barumsaatti hin dhuftu. Maaloo hordofaa.",
      escalation_t2: "AttendX: kun yaada itti-fufaa dha — {student_name} guyyoota {absence_count} dabale. Maaloo waajjira manaa barumsaa waliin haasawaa.",
      escalation_t3: "AttendX BITOO: {student_name} irratti hordofiin warra abbootii dbarsituu barbaachisa — guyyoota {window_days} keessatti yeroo {absence_count} dhorkite. Maaloo har'a nu qunnii.",
      improvement: "AttendX odeeffannoo gaarii: {student_name} dhorkii fooyyu'e agarsiise. Galatooma deeggarsa keessaniif.",
      weekly_digest: "AttendX gabaasa ji'aa: {student_name} — guyyoota {window_days} darban yeroo {absence_count} dhokate yeroo {absence_count} daabee ({attendance_rate}% dhorkii).",
    },
  },
  {
    name: "ትግርኛ — Tigrinya",
    note: "Tigray region",
    templates: {
      present: "AttendX: {student_name} ናብ ቤት ትምህርቲ በቲ ሕሉፍ ደኣሪ ኣብ ትምህርቲ ተሰሚዑ። ሰዓት {time}።",
      late: "AttendX: {student_name} ድሕሪ ሰዓት ናብ ቤት ትምህርቲ ኣተዉ። ሰዓት {time}።",
      absent: "AttendX ሓብኣር፦ {student_name} ናብ ቤት ትምህርቲ ከይደኣሪ ኣይረኺብናን። በጃኹም ቐሊሑኩም ረኽቡ።",
      escalation_t1: "AttendX ሓብኣር፦ ቅዉሕኩም {student_name} ኣብ ውሽጢ ምዕራብ {window_days} መዓልታት {absence_count} ግዜ ናብ ቤት ትምህርቲ ኣይኣተወን። በጃኹም ተኸታተሉ።",
      escalation_t2: "AttendX፦ እዚ ድጋሚ ሓብኣር እዩ — {student_name} {absence_count} መዓልታት ሓሊፉ ኣሎ። በጃኹም ምስ ቢሮ ቤት ትምህርቲ ዘላግጡ።",
      escalation_t3: "AttendX ኣጣዕሳብኣይ፦ {student_name} ክሳብ ዓብያተ ወላጅ ዕድሚ ኣይኮነን — ኣብ ውሽጢ {window_days} መዓልታት {absence_count} ግዜ። በጃኹም ሎሚ ደውሉ።",
      improvement: "AttendX ግሩም ዜና፦ {student_name} ኣብ ክንወሃብ ከምዝማዔሉ ርእይና። ነቲ ደገፍኩም ኣመስግና።",
      weekly_digest: "AttendX ሳምንታዊ ጽሑፍ፦ {student_name} — ኣብ ውሽጢ {window_days} መዓልታት {absence_count} ግዜ ዘይተሃልዓ {late_count} ግዜ ድሕሪ ሰዓት ({attendance_rate}% ክንወሃብ)።",
    },
  },
];

function renderPreview(tpl: string): string {
  return tpl
    .replace("{student_name}", "Abebe Girma")
    .replace("{time}", "8:42 AM")
    .replace("{classroom}", "11-Natural-A")
    .replace("{status}", "present")
    .replace("{absence_count}", "4")
    .replace("{late_count}", "3")
    .replace("{window_days}", "30")
    .replace("{attendance_rate}", "87")
    .replace("{date}", new Date().toISOString().slice(0, 10))
    .replace("{school}", "AttendX");
}

const TEMPLATE_ROWS: Array<{ key: keyof Templates; label: string; tone: string; hint: string }> = [
  { key: "present", label: "PRESENT ARRIVAL", tone: "green", hint: "Auto-sent after every new present check-in (face, QR, gate camera or manual)." },
  { key: "late", label: "LATE ARRIVAL", tone: "amber", hint: "Auto-sent after every new late check-in." },
  { key: "absent", label: "ABSENT ALERT", tone: "red", hint: "Wired in: fires from the end-of-day absent sweep and manual absent marks." },
  { key: "escalation_t1", label: "ESCALATION TIER 1 — NOTICE", tone: "slate", hint: "Phase 8: factual, calm. Fires when rolling absence/late counts first cross the warning threshold." },
  { key: "escalation_t2", label: "ESCALATION TIER 2 — CONCERN", tone: "amber", hint: "Phase 8: repeat notice. Fires when the student is still above threshold after tier 1." },
  { key: "escalation_t3", label: "ESCALATION TIER 3 — URGENT", tone: "red", hint: "Phase 8: fires only past the admin's second, higher urgent threshold." },
  { key: "improvement", label: "IMPROVEMENT RECOGNITION", tone: "green", hint: "Phase 8: ONE positive message when a previously escalated student sustains a healthy streak." },
  { key: "weekly_digest", label: "WEEKLY DIGEST", tone: "purple", hint: "Phase 8: opt-in per-student weekly summary (cheaper, less alarm fatigue for borderline cases)." },
];

export default function SmsTemplatesPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [templates, setTemplates] = useState<Templates | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    setLoadError(null);
    api.smsTemplates()
      .then((t) => setTemplates({ ...DEFAULTS, ...t }))
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : "Unknown error"));
  }, [reloadTick]);

  const update = (key: keyof Templates, value: string) => {
    setTemplates((prev) => (prev ? { ...prev, [key]: value } : prev));
    setDirty(true);
  };

  const save = async () => {
    if (!templates) return;
    setSaving(true);
    try {
      await api.saveSmsTemplates(templates);
      toast({ title: "Templates saved", description: "New messages apply to every future SMS job, including escalation tiers." });
      setDirty(false);
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    } catch (e: any) {
      toast({ title: "Save failed", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="relative">
      <MeshBackground />
      <div className="relative z-10 space-y-5 max-w-4xl mx-auto">
        <div className="gx-page-header flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <SectionTitle className="gx-title-gradient" sub="Parent notifications — statuses, escalation tiers, digests">
            SMS templates
          </SectionTitle>
          <button
            onClick={save}
            disabled={!dirty || saving}
            className="gx-btn-accent gx-gradient-pan gx-focus-ring inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 disabled:pointer-events-none"
          >
            {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save templates
          </button>
        </div>

        {/* language presets */}
        <GlowCard variant="gradient" className="p-4">
          <div className="flex items-center gap-2 mb-2">
            <Languages size={13} className="text-emerald-400" />
            <span className="text-[10px] text-foreground/40">Language presets — fill all eight templates at once (statuses + escalation tiers + digest)</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {LANGUAGE_PRESETS.map((p) => (
              <button
                key={p.name}
                className="st-badge st-badge-green"
                title={p.note}
                onClick={() => {
                  setTemplates((prev) => (prev ? { ...p.templates } : { ...p.templates }));
                  setDirty(true);
                  toast({ title: `${p.name} presets loaded`, description: "Review the preview texts, then save." });
                }}
              >
                {p.name}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[10px] text-foreground/35">Parents read these on a 2–3 USD phone — an absence alert in the family's language gets answered, an English one gets ignored.</p>
        </GlowCard>

        {/* variables palette */}
        <GlowCard variant="gradient" className="p-4">
          <div className="flex items-center gap-2 mb-2">
            <Variable size={13} className="text-cyan-400" />
            <span className="text-[10px] text-foreground/40">Variables — click to copy</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {VARIABLES.map((v) => (
              <button
                key={v}
                className="st-badge st-badge-cyan font-mono"
                onClick={() => {
                  navigator.clipboard?.writeText(v).catch(() => {});
                  toast({ title: "Copied", description: v });
                }}
              >
                {v}
              </button>
            ))}
          </div>
        </GlowCard>

        {loadError && !templates ? (
          <GlowCard variant="gradient" className="p-5">
            <div
              className="gx-empty-tint flex flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-6 py-10 text-center"
              role="alert"
            >
              <AlertTriangle size={26} className="text-destructive shrink-0" />
              <div>
                <p className="text-sm font-medium text-destructive">Failed to load SMS templates</p>
                <p className="mt-1 text-xs text-muted-foreground">{loadError}</p>
              </div>
              <button type="button" className="st-badge st-badge-slate px-4 py-2" onClick={() => setReloadTick((t) => t + 1)}>
                Retry
              </button>
            </div>
          </GlowCard>
        ) : !templates ? (
          <div className="space-y-3">
            {Array(4).fill(0).map((_, i) => <GlowSkeleton key={i} className="h-32" />)}
          </div>
        ) : (
          <div className="space-y-4">
            {TEMPLATE_ROWS.map((row) => (
              <GlowCard key={row.key} accent variant="gradient" className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <MessageSquare size={14} className={`st-${row.tone}`} />
                    <span className="text-xs font-semibold text-foreground/60">{row.label}</span>
                  </div>
                  <span className={`st-badge st-badge-${row.tone}`}>active</span>
                </div>
                <textarea
                  value={templates[row.key]}
                  onChange={(e) => update(row.key, e.target.value)}
                  rows={2}
                  className="w-full bg-muted border border-purple-500/15 rounded-lg p-3 text-sm text-foreground/80 focus:outline-none focus:border-purple-500/45 font-mono"
                />
                <div className="flex items-start gap-2 mt-2 text-[11px] text-foreground/35">
                  <Eye size={12} className="mt-0.5 shrink-0 text-purple-400" />
                  <p>
                    <span className="text-foreground/50">Preview:</span> {renderPreview(templates[row.key])}
                  </p>
                </div>
                <p className="mt-1.5 text-[10px] text-foreground/30">{row.hint}</p>
              </GlowCard>
            ))}
          </div>
        )}

        <GlowCard variant="gradient" className="p-4">
          <p className="text-[11px] text-foreground/35 leading-relaxed">
            <strong className="text-foreground/60">How sending works:</strong> present, late &amp; absent marks enqueue an SMS job; the escalation
            engine renders the tier templates with live counts ({"{absence_count}"}, {"{late_count}"}, {"{window_days}"}, {"{attendance_rate}"}) and delivers
            through the active gateway (TextBee Android-SIM, AfroMessage or Twilio) — otherwise messages are recorded as simulated deliveries in SMS Logs.
            The end-of-day absent sweep marks every student without a record and notifies each parent with the absent template.
          </p>
        </GlowCard>
      </div>
    </div>
  );
}
