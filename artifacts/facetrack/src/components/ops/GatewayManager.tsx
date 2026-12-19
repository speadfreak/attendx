import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Battery, BatteryCharging, CheckCircle2, KeyRound, LoaderCircle, MessageSquare, RefreshCw, Save, SignalHigh, Smartphone, TestTube2, XCircle, Zap } from "lucide-react";
import { get, patch, post } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

/**
 * Gateway Manager — configure and health-check every parent-notification
 * gateway from the browser: TextBee (DB-editable API key / device / SIM),
 * AfroMessage, Twilio, and the preferred-provider order. No Vercel env
 * redeploy needed for TextBee anymore.
 */

interface GatewayDevice {
  id: string;
  name: string | null;
  model: string | null;
  brand: string | null;
  enabled: boolean;
  isDefault: boolean;
  lastHeartbeat: string | null;
  battery: number | null;
  charging: boolean | null;
  networkType: string | null;
  simCarriers: Array<string | null>;
  simStates: Array<string | null>;
  sentCount: number | null;
}

interface GatewaysResponse {
  activeProvider: string;
  preferredProvider: string | null;
  envProviderLock: string | null;
  textbee: {
    enabled: boolean;
    source: "db" | "env" | "none";
    apiKeyMasked: string | null;
    deviceId: string | null;
    simSubscriptionId: number | null;
    baseUrl: string;
    webhookUrl: string | null;
    webhookSecretConfigured: boolean;
    callbackConfigured: boolean;
    devices: GatewayDevice[];
    devicesError: string | null;
  };
  afro: { enabled: boolean; identifierMasked: string | null; senderName: string | null };
  twilio: { enabled: boolean; whatsappOptIn: boolean; channelMode: string; hasMessagingService: boolean; hasFromNumber: boolean };
  simulation: boolean;
}

interface TestConnectionResponse {
  ok: boolean;
  error?: string;
  configSource?: string;
  latencyMs?: number;
  deviceCount?: number;
  enabledCount?: number;
  devices?: Array<{ id: string; name: string | null; model: string | null; enabled: boolean; lastHeartbeat: string | null; battery: number | null; networkType: string | null }>;
}

const inputCls = "min-h-10 w-full rounded-lg border border-violet-200/15 bg-muted px-3 text-sm text-foreground outline-none placeholder:text-violet-200/30 focus:border-violet-300/45 focus:ring-2 focus:ring-violet-300/15";
const actionCls = "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-violet-200/15 bg-violet-200/[0.06] px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-violet-200/[0.12] disabled:pointer-events-none disabled:opacity-45";
const accentCls = "gx-btn-accent inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-3.5 text-sm font-semibold text-white transition-all disabled:pointer-events-none disabled:opacity-45";

function heartbeatLabel(value: string | null): string {
  if (!value) return "never";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function ProviderCard({ name, state, detail, icon }: { name: string; state: "live" | "off" | "warn"; detail: string; icon: React.ReactNode }) {
  const chip = state === "live"
    ? "border-emerald-300/25 bg-emerald-300/10 text-emerald-200"
    : state === "warn"
      ? "border-amber-300/25 bg-amber-300/10 text-amber-200"
      : "border-violet-200/10 bg-violet-200/[0.05] text-violet-200/50";
  return (
    <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.025] p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">{icon}{name}</div>
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${chip}`}>
          {state === "live" ? "LIVE" : state === "warn" ? "PARTIAL" : "OFF"}
        </span>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-violet-200/55">{detail}</p>
    </div>
  );
}

export function GatewayManager() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["ops-console", "gateways"], queryFn: () => get<GatewaysResponse>("/ops-console/gateways"), refetchInterval: 30_000 });

  const [apiKey, setApiKey] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [simId, setSimId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [hydratedFor, setHydratedFor] = useState<string | null>(null);

  // Hydrate the form once data arrives (only fill fields the admin hasn't typed into).
  const data = query.data;
  if (data && hydratedFor !== data.textbee.baseUrl) {
    setHydratedFor(data.textbee.baseUrl);
    setDeviceId(data.textbee.deviceId ?? "");
    setSimId(data.textbee.simSubscriptionId != null ? String(data.textbee.simSubscriptionId) : "");
    setBaseUrl(data.textbee.baseUrl);
  }

  const saveMutation = useMutation({
    mutationFn: async () => {
      const body: Record<string, string> = {};
      if (apiKey.trim() !== "") body.apiKey = apiKey.trim();
      body.deviceId = deviceId.trim();
      body.simSubscriptionId = simId.trim();
      body.baseUrl = baseUrl.trim();
      return patch<{ ok: boolean }>("/ops-console/gateways/textbee", body);
    },
    onSuccess: () => {
      setApiKey("");
      toast({ title: "TextBee configuration saved", description: "The gateway picks it up within seconds — no redeploy needed." });
      void qc.invalidateQueries({ queryKey: ["ops-console"] });
    },
    onError: (err: Error) => toast({ title: "Save failed", description: err.message, variant: "destructive" }),
  });

  const providerMutation = useMutation({
    mutationFn: (preferredProvider: string) => patch<{ ok: boolean }>("/ops-console/gateways/provider", { preferredProvider }),
    onSuccess: () => {
      toast({ title: "Preferred gateway saved" });
      void qc.invalidateQueries({ queryKey: ["ops-console"] });
    },
    onError: (err: Error) => toast({ title: "Save failed", description: err.message, variant: "destructive" }),
  });

  const testMutation = useMutation({
    mutationFn: () => post<TestConnectionResponse>("/ops-console/gateways/textbee/test-connection"),
    onSuccess: (res) => {
      if (res.ok) toast({ title: `TextBee answered in ${res.latencyMs ?? "?"}ms`, description: `${res.enabledCount ?? 0}/${res.deviceCount ?? 0} devices enabled.` });
      else toast({ title: "TextBee connection failed", description: res.error ?? "Unknown error", variant: "destructive" });
    },
    onError: (err: Error) => toast({ title: "Test failed", description: err.message, variant: "destructive" }),
  });

  const tb = data?.textbee;

  return (
    <article className="gx-panel rounded-2xl p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Notification backbone</p>
          <h2 className="mt-0.5 text-lg font-semibold text-foreground">Gateway Manager</h2>
          <p className="mt-1 max-w-xl text-sm text-violet-200/60">Every parent SMS leaves through one of these gateways. Configure TextBee without touching server env vars — the key is stored server-side and never shown in full again.</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full border border-violet-200/15 bg-violet-200/[0.06] px-3 py-1.5 text-xs text-violet-200/75">
            active: <span className="font-semibold text-foreground">{data?.activeProvider ?? "…"}</span>
          </span>
          <button type="button" onClick={() => void query.refetch()} className={actionCls} aria-label="Refresh gateway status">
            <RefreshCw size={14} className={query.isFetching ? "animate-spin" : ""} />Refresh
          </button>
        </div>
      </div>

      {query.isLoading ? (
        <div className="mt-4 grid gap-3 md:grid-cols-4">
          {[0, 1, 2, 3].map((i) => <div key={i} className="h-24 animate-pulse rounded-xl bg-violet-200/[0.07]" />)}
        </div>
      ) : query.isError || !data ? (
        <p className="mt-4 rounded-xl border border-rose-300/15 bg-rose-300/[0.06] p-3 text-sm text-rose-300">Gateway status could not be loaded.</p>
      ) : (
        <>
          <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            <ProviderCard
              name="TextBee"
              state={tb?.enabled ? "live" : "off"}
              detail={tb?.enabled
                ? `Android-SIM gateway · key ${tb.apiKeyMasked ?? "?"} (${tb.source}) · device ${tb.deviceId ?? "auto-pick"}`
                : "Not configured — the school's own Android phone sends over the local SIM (recommended for Ethiopia)."}
              icon={<Smartphone size={15} className="text-violet-200" />}
            />
            <ProviderCard
              name="AfroMessage"
              state={data.afro.enabled ? "live" : "off"}
              detail={data.afro.enabled
                ? `Ethiopia-native corridor · id ${data.afro.identifierMasked ?? "?"} · sender ${data.afro.senderName ?? "default short code"}`
                : "Not configured (AFROMESSAGE_TOKEN env)."}
              icon={<MessageSquare size={15} className="text-violet-200" />}
            />
            <ProviderCard
              name="Twilio"
              state={data.twilio.enabled ? (data.twilio.hasMessagingService || data.twilio.hasFromNumber ? "live" : "warn") : "off"}
              detail={data.twilio.enabled
                ? `channel ${data.twilio.channelMode} · ${data.twilio.hasMessagingService ? "messaging service" : data.twilio.hasFromNumber ? "from number" : "NO SENDER SET"}${data.twilio.whatsappOptIn ? " · WhatsApp opt-in" : ""}`
                : "Not configured (env credentials)."}
              icon={<Zap size={15} className="text-violet-200" />}
            />
            <ProviderCard
              name="Simulation"
              state={data.simulation ? "warn" : "off"}
              detail={data.simulation ? "No live gateway configured — parent alerts are logged, not sent." : "Fallback only — a live gateway is active."}
              icon={<TestTube2 size={15} className="text-violet-200" />}
            />
          </div>

          {/* Preferred provider */}
          <div className="mt-4 flex flex-wrap items-end gap-3 rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.025] p-3.5">
            <div className="min-w-48 flex-1">
              <label htmlFor="preferred-provider" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Preferred gateway</label>
              <select
                id="preferred-provider"
                value={data.preferredProvider ?? "auto"}
                onChange={(e) => providerMutation.mutate(e.target.value)}
                className={`${inputCls} mt-1.5`}
              >
                <option value="auto">Automatic (TextBee → AfroMessage → Twilio)</option>
                <option value="textbee">Force TextBee (Android SIM)</option>
                <option value="afromessage">Force AfroMessage</option>
                <option value="twilio">Force Twilio</option>
                <option value="simulation">Simulation only (demo mode)</option>
              </select>
            </div>
            <p className="max-w-md pb-2 text-[11px] leading-relaxed text-violet-200/50">
              {data.envProviderLock ? `Env override SMS_PROVIDER=${data.envProviderLock} wins over this setting.` : "Stored server-side — beats the automatic chain but never breaks a configured gateway."}
            </p>
          </div>

          {/* TextBee editor */}
          <div className="mt-4 grid gap-4 lg:grid-cols-[1.2fr_1fr]">
            <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.025] p-4">
              <p className="flex items-center gap-2 text-sm font-semibold text-foreground"><KeyRound size={15} className="text-violet-200" />TextBee credentials</p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label htmlFor="tb-api-key" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">API key {tb?.apiKeyMasked ? `· stored ${tb.apiKeyMasked}` : "· not stored"}</label>
                  <input id="tb-api-key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={tb?.apiKeyMasked ? "paste a new key to replace" : "paste from textbee.dev → API Keys"} className={`${inputCls} mt-1.5 font-mono`} autoComplete="off" />
                </div>
                <div>
                  <label htmlFor="tb-device-id" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Device ID (optional)</label>
                  <input id="tb-device-id" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} placeholder="auto-pick when empty" className={`${inputCls} mt-1.5 font-mono`} />
                </div>
                <div>
                  <label htmlFor="tb-sim-id" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">SIM subscription (optional)</label>
                  <input id="tb-sim-id" value={simId} onChange={(e) => setSimId(e.target.value)} placeholder="e.g. 2" className={`${inputCls} mt-1.5 font-mono`} inputMode="numeric" />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="tb-base-url" className="text-[11px] font-semibold uppercase tracking-[0.15em] text-violet-200/55">Base URL</label>
                  <input id="tb-base-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.textbee.dev/api/v1" className={`${inputCls} mt-1.5 font-mono`} />
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" className={accentCls} onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? <LoaderCircle size={15} className="animate-spin" /> : <Save size={15} />}Save configuration
                </button>
                <button type="button" className={actionCls} onClick={() => testMutation.mutate()} disabled={testMutation.isPending}>
                  {testMutation.isPending ? <LoaderCircle size={14} className="animate-spin" /> : <TestTube2 size={14} />}Test connection
                </button>
                <span className="text-[11px] text-violet-200/45">Clear a field to fall back to the env var value.</span>
              </div>
              {tb?.webhookUrl && (
                <p className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-violet-200/50">
                  {tb.webhookSecretConfigured ? <CheckCircle2 size={13} className="text-emerald-300" /> : <XCircle size={13} className="text-amber-300" />}
                  Delivery webhook <code className="rounded bg-violet-200/[0.07] px-1.5 py-0.5 font-mono text-[10px] text-violet-200/80">{tb.webhookUrl}</code>
                  {tb.webhookSecretConfigured ? "signed · secret stored" : "no signing secret yet — send one message to auto-register"}
                </p>
              )}
            </div>

            {/* Devices */}
            <div className="rounded-xl border border-violet-200/[0.09] bg-violet-200/[0.025] p-4">
              <p className="text-sm font-semibold text-foreground">Gateway phones</p>
              {tb?.devicesError ? (
                <p className="mt-2 text-xs text-amber-300">{tb.devicesError}</p>
              ) : !tb || tb.devices.length === 0 ? (
                <p className="mt-2 text-xs text-violet-200/50">{tb?.enabled ? "No devices registered on this TextBee account yet." : "Configure the API key to see the school's gateway phones."}</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {tb.devices.map((d) => {
                    const fresh = d.lastHeartbeat && Date.now() - new Date(d.lastHeartbeat).getTime() < 5 * 60 * 1000;
                    return (
                      <div key={d.id} className={`rounded-lg border px-3 py-2.5 ${d.enabled ? "border-violet-200/[0.09] bg-violet-200/[0.02]" : "border-amber-300/20 bg-amber-300/[0.04]"}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-sm font-medium text-foreground">{d.name ?? d.id.slice(0, 8)} {d.isDefault && <span className="ml-1 rounded bg-violet-200/10 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-violet-200/70">default</span>}</p>
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${d.enabled ? "bg-emerald-300/10 text-emerald-200" : "bg-amber-300/10 text-amber-200"}`}>{d.enabled ? "ENABLED" : "DISABLED"}</span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-violet-200/60">
                          <span className={fresh ? "text-emerald-300" : "text-amber-300"}>heartbeat {heartbeatLabel(d.lastHeartbeat)}</span>
                          {d.battery != null && (
                            <span className="inline-flex items-center gap-1">
                              {d.charging ? <BatteryCharging size={11} className="text-emerald-300" /> : <Battery size={11} />}
                              {d.battery}%
                            </span>
                          )}
                          {d.networkType && <span className="inline-flex items-center gap-1"><SignalHigh size={11} />{d.networkType}</span>}
                          {d.simCarriers.filter(Boolean).length > 0 && <span>{d.simCarriers.filter(Boolean).join(" / ")}</span>}
                          {d.model && <span>{d.brand ?? ""} {d.model}</span>}
                          {d.sentCount != null && <span>{d.sentCount} sent</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </article>
  );
}
