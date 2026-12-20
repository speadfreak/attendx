import { lazy, Suspense } from "react";
import { Switch, Route, Redirect } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { LiveEventsProvider } from "@/hooks/useLiveEvents";
import { Layout } from "@/components/Layout";
import { CommandPalette } from "@/components/CommandPalette";
import { ShieldOff } from "lucide-react";
import NotFound from "@/pages/not-found";

/* ── Performance: route-level code splitting ─────────────────────────────
   Every page is lazy-loaded so the initial bundle only carries the shell.
   Heavy surfaces (face-api, WebUSB, terminal, camera) are fetched on demand
   instead of being parsed on first paint of every visit. */
const LoginPage = lazy(() => import("@/pages/LoginPage"));
const DashboardPage = lazy(() => import("@/pages/DashboardPage"));
const AttendancePage = lazy(() => import("@/pages/AttendancePage"));
const StudentsPage = lazy(() => import("@/pages/StudentsPage"));
const ClassroomsPage = lazy(() => import("@/pages/ClassroomsPage"));
const ReportsPage = lazy(() => import("@/pages/ReportsPage"));
const SmsLogsPage = lazy(() => import("@/pages/SmsLogsPage"));
const AdminsPage = lazy(() => import("@/pages/AdminsPage"));
const OperationsPage = lazy(() => import("@/pages/OperationsPage"));
const ReviewQueuePage = lazy(() => import("@/pages/ReviewQueuePage"));
const FraudSignalsPage = lazy(() => import("@/pages/FraudSignalsPage"));
const GatesPage = lazy(() => import("@/pages/GatesPage"));
const QrTerminalPage = lazy(() => import("@/pages/QrTerminalPage"));
const QrManagerPage = lazy(() => import("@/pages/QrManagerPage"));
const SmsTemplatesPage = lazy(() => import("@/pages/SmsTemplatesPage"));
const AuditPage = lazy(() => import("@/pages/AuditPage"));
const CameraNodePage = lazy(() => import("@/pages/CameraNodePage"));
const ArduinoPage = lazy(() => import("@/pages/ArduinoPage"));
const OpsTerminalPage = lazy(() => import("@/pages/OpsTerminalPage"));
const HrPage = lazy(() => import("@/pages/HrPage"));

/* ── Performance: sane query cache defaults ──────────────────────────────
   Default TanStack Query behavior (staleTime 0 + refetchOnWindowFocus) made
   every page refetch and re-render its whole dataset on every tab focus —
   a major source of the "everything lags" feel. These defaults keep data
   warm for 30s, refetch in the background at most once per focus, and cap
   retries so failed calls don't hammer the API. */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

function RouteSuspenseFallback() {
  return (
    <div className="min-h-[60vh] flex items-center justify-center">
      <div className="flex flex-col items-center gap-3">
        <div className="w-8 h-8 border-[3px] border-primary border-t-transparent rounded-full animate-spin" />
        <p className="text-xs text-muted-foreground/60">Loading surface…</p>
      </div>
    </div>
  );
}

function Forbidden() {
  return (
    <div className="min-h-[50vh] flex flex-col items-center justify-center gap-4 text-center">
      <div className="w-16 h-16 rounded-2xl bg-red-500/10 border border-red-500/20 flex items-center justify-center">
        <ShieldOff className="w-7 h-7 text-red-500 dark:text-red-400" />
      </div>
      <div>
        <h2 className="text-xl font-bold text-foreground/80">Access restricted</h2>
        <p className="text-sm text-muted-foreground mt-1">Your role doesn't have access to this surface. Ask a super admin if you need it.</p>
      </div>
    </div>
  );
}

function ProtectedRoute({
  component: Component,
  roles,
}: {
  component: React.ComponentType;
  roles?: Array<"super_admin" | "admin" | "teacher">;
}) {
  const { isAuthenticated, isLoading, admin } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!isAuthenticated) return <Redirect to="/login" />;

  if (roles && admin && roles.length && !roles.includes(admin.role as "super_admin" | "admin" | "teacher")) {
    return (
      <Layout>
        <Forbidden />
      </Layout>
    );
  }

  return (
    <Layout>
      <Suspense fallback={<RouteSuspenseFallback />}>
        <Component />
      </Suspense>
    </Layout>
  );
}

function Router() {
  return (
    <Switch>
      <Route path="/login">{() => <Suspense fallback={<RouteSuspenseFallback />}><LoginPage /></Suspense>}</Route>
      <Route path="/">
        <Redirect to="/dashboard" />
      </Route>
      <Route path="/dashboard">{() => <ProtectedRoute component={DashboardPage} />}</Route>
      <Route path="/attendance">{() => <ProtectedRoute component={AttendancePage} />}</Route>
      <Route path="/qr-terminal">{() => <ProtectedRoute component={QrTerminalPage} />}</Route>
      <Route path="/qr-manager">{() => <ProtectedRoute component={QrManagerPage} />}</Route>
      <Route path="/students">{() => <ProtectedRoute component={StudentsPage} />}</Route>
      <Route path="/classrooms">{() => <ProtectedRoute component={ClassroomsPage} />}</Route>
      <Route path="/review-queue">{() => <ProtectedRoute component={ReviewQueuePage} />}</Route>
      <Route path="/fraud">{() => <ProtectedRoute component={FraudSignalsPage} />}</Route>
      <Route path="/reports">{() => <ProtectedRoute component={ReportsPage} />}</Route>
      <Route path="/sms-logs">{() => <ProtectedRoute component={SmsLogsPage} />}</Route>
      <Route path="/sms-templates">{() => <ProtectedRoute component={SmsTemplatesPage} roles={["super_admin", "admin"]} />}</Route>
      <Route path="/audit">{() => <ProtectedRoute component={AuditPage} roles={["super_admin", "admin"]} />}</Route>
      <Route path="/admins">{() => <ProtectedRoute component={AdminsPage} roles={["super_admin", "admin"]} />}</Route>
      <Route path="/operations">{() => <ProtectedRoute component={OperationsPage} roles={["super_admin", "admin"]} />}</Route>
      <Route path="/terminal">{() => <ProtectedRoute component={OpsTerminalPage} roles={["super_admin"]} />}</Route>
      <Route path="/hr">{() => <ProtectedRoute component={HrPage} roles={["super_admin", "admin"]} />}</Route>
      <Route path="/gates">{() => <ProtectedRoute component={GatesPage} roles={["super_admin", "admin"]} />}</Route>
      {/* Phase 7 — phone gate camera node: PUBLIC route, authenticated by its
          paired device token (the phone has no admin login). Renders outside
          the admin Layout shell, full-screen kiosk style. */}
      <Route path="/camera-node">{() => <Suspense fallback={<RouteSuspenseFallback />}><CameraNodePage /></Suspense>}</Route>
      {/* Phase 7 — Arduino Gate Controller Studio (Web Serial flasher + IR
          sensor monitor) for the geofence hardware side of the gates. */}
      <Route path="/arduino">{() => <ProtectedRoute component={ArduinoPage} roles={["super_admin", "admin"]} />}</Route>
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <AuthProvider>
            <LiveEventsProvider>
              <Router />
              <CommandPalette />
            </LiveEventsProvider>
          </AuthProvider>
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

export default App;
