import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type SchoolCalendarResponse } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { CalendarDays, LoaderCircle, Plus, Trash2 } from "lucide-react";

/**
 * Phase 10 — Operations → School Calendar panel.
 *
 * Weekly pattern is a READ-ONLY summary by design: Sunday is off for
 * everyone; Saturday is "conditional" and actually set per-classroom
 * (Classrooms page), not here. The editable surface is the school-holiday
 * list — declared exception days are always non-school days, even on
 * weekdays.
 */

const WEEKDAYS: Array<{ key: keyof SchoolCalendarResponse["operatingDays"]; label: string }> = [
  { key: "sunday", label: "Sun" },
  { key: "monday", label: "Mon" },
  { key: "tuesday", label: "Tue" },
  { key: "wednesday", label: "Wed" },
  { key: "thursday", label: "Thu" },
  { key: "friday", label: "Fri" },
  { key: "saturday", label: "Sat" },
];

export function SchoolCalendarPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [holidayDate, setHolidayDate] = useState("");
  const [holidayLabel, setHolidayLabel] = useState("");

  const calendarQuery = useQuery({
    queryKey: ["school-calendar"],
    queryFn: () => api.schoolCalendar(),
  });

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["school-calendar"] });

  const addHoliday = useMutation({
    mutationFn: () => api.addHoliday(holidayDate, holidayLabel.trim()),
    onSuccess: () => {
      toast({ title: "Holiday declared", description: `${holidayDate} is now a non-school day.` });
      setHolidayDate("");
      setHolidayLabel("");
      invalidate();
    },
    onError: (err: unknown) => toast({ title: "Could not add holiday", description: err instanceof Error ? err.message : "Unknown error", variant: "destructive" }),
  });

  const removeHoliday = useMutation({
    mutationFn: (date: string) => api.removeHoliday(date),
    onSuccess: () => {
      toast({ title: "Holiday removed" });
      invalidate();
    },
    onError: (err: unknown) => toast({ title: "Could not remove holiday", description: err instanceof Error ? err.message : "Unknown error", variant: "destructive" }),
  });

  const cal = calendarQuery.data;

  const dayBadge = (key: keyof SchoolCalendarResponse["operatingDays"]) => {
    if (!cal) return null;
    const value = cal.operatingDays[key];
    if (key === "saturday") {
      const mode = value === true ? "on" : value === false ? "off" : "conditional";
      return (
        <span
          className={`inline-flex min-w-14 justify-center rounded-md border px-2 py-1 text-[10px] font-semibold ${
            mode === "on"
              ? "border-emerald-300/30 bg-emerald-300/10 text-emerald-200"
              : mode === "off"
                ? "border-rose-300/25 bg-rose-300/10 text-rose-200"
                : "border-amber-200/25 bg-amber-200/10 text-amber-200"
          }`}
        >
          {mode === "on" ? "School day" : mode === "off" ? "Off" : "Conditional"}
        </span>
      );
    }
    const on = value === true;
    return (
      <span
        className={`inline-flex min-w-14 justify-center rounded-md border px-2 py-1 text-[10px] font-semibold ${
          on ? "border-emerald-300/30 bg-emerald-300/10 text-emerald-200" : "border-rose-300/25 bg-rose-300/10 text-rose-200"
        }`}
      >
        {on ? "School day" : "Off"}
      </span>
    );
  };

  return (
    <article className="rounded-2xl border border-violet-200/[0.09] bg-violet-200/[0.02] p-5 sm:p-6">
      <div className="mb-4">
        <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-violet-200/45">School calendar</p>
        <h3 className="mt-1 text-base font-semibold text-foreground">Weekly pattern & holidays</h3>
        <p className="mt-1 text-xs text-violet-200/50">
          Sunday is a school-wide day off. Saturday is set per-classroom (Classrooms page) — {cal?.saturdayClassroomIds.length ?? 0} classroom(s) currently run Saturday classes.
        </p>
      </div>

      {calendarQuery.isLoading ? (
        <div className="flex items-center gap-2 text-xs text-violet-200/50"><LoaderCircle size={14} className="animate-spin" /> Loading calendar…</div>
      ) : calendarQuery.isError ? (
        <p className="text-xs text-rose-300">Calendar could not be loaded.</p>
      ) : (
        <>
          {/* weekly pattern — read-only summary */}
          <div className="grid grid-cols-7 gap-1.5">
            {WEEKDAYS.map((d) => (
              <div key={d.key} className="flex flex-col items-center gap-1.5">
                <span className="text-[10px] font-medium text-violet-200/55">{d.label}</span>
                {dayBadge(d.key)}
              </div>
            ))}
          </div>

          {/* holidays */}
          <div className="mt-5 border-t border-violet-200/[0.09] pt-4">
            <p className="text-xs font-semibold text-violet-200/75">School holidays</p>
            <p className="mt-0.5 text-[10px] text-violet-200/40">Declared days are always non-school days — no attendance marking, no absence sweep, no escalation counts.</p>

            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <input
                type="date"
                value={holidayDate}
                onChange={(e) => setHolidayDate(e.target.value)}
                aria-label="Holiday date"
                className="min-h-11 rounded-lg border border-violet-200/15 bg-muted px-3 text-sm text-foreground outline-none focus:border-violet-300/45 sm:w-44"
              />
              <input
                type="text"
                value={holidayLabel}
                onChange={(e) => setHolidayLabel(e.target.value)}
                maxLength={120}
                placeholder="e.g. Meskel — no school"
                aria-label="Holiday label"
                className="min-h-11 flex-1 rounded-lg border border-violet-200/15 bg-muted px-3 text-sm text-foreground outline-none placeholder:text-violet-200/30 focus:border-violet-300/45"
              />
              <button
                type="button"
                onClick={() => { if (holidayDate && holidayLabel.trim()) addHoliday.mutate(); }}
                disabled={!holidayDate || !holidayLabel.trim() || addHoliday.isPending}
                className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg bg-emerald-300/15 px-4 text-xs font-semibold text-emerald-200 hover:bg-emerald-300/25 disabled:opacity-45"
              >
                {addHoliday.isPending ? <LoaderCircle size={14} className="animate-spin" /> : <Plus size={14} />} Declare
              </button>
            </div>

            <div className="mt-3 max-h-40 space-y-1.5 overflow-y-auto pr-1">
              {(cal?.holidays ?? []).length === 0 ? (
                <p className="text-[11px] text-violet-200/35">No holidays declared yet.</p>
              ) : (
                cal?.holidays.map((h) => (
                  <div key={h.date} className="flex items-center justify-between rounded-lg border border-violet-200/[0.09] bg-violet-200/[0.03] px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <CalendarDays size={13} className="shrink-0 text-amber-200/70" aria-hidden="true" />
                      <span className="font-mono text-[11px] text-violet-200/70">{h.date}</span>
                      <span className="truncate text-xs text-foreground/80">{h.label}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeHoliday.mutate(h.date)}
                      disabled={removeHoliday.isPending}
                      aria-label={`Remove holiday ${h.label}`}
                      className="rounded-md p-1.5 text-foreground/35 hover:bg-rose-300/10 hover:text-rose-300 disabled:opacity-45"
                    >
                      {removeHoliday.isPending ? <LoaderCircle size={13} className="animate-spin" /> : <Trash2 size={13} />}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </article>
  );
}
