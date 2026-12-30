import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { offlineQueryConfig, offlineMutationConfig } from "@/lib/queryConfig";
import { queryCachePersister, QUERY_CACHE_MAX_AGE } from "@/lib/queryPersistAdapter";
import { setQueryClient } from "@/lib/apiService";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { useState, useEffect } from "react";
import { AuthProvider, useAuth } from "@/hooks/useCognitoAuth";
import { OrganizationProvider } from "@/hooks/useOrganization";
import { AppSettingsProvider } from "@/hooks/useAppSettings";
import { useSessionMonitor } from "@/hooks/useSessionMonitor";
import { useCacheInvalidation } from "@/hooks/useCacheInvalidation";
import { TokenRefreshIndicator } from "@/components/TokenRefreshIndicator";
import { ConnectionStatusIndicator } from "@/components/ConnectionStatusIndicator";
import ProtectedRoute from "@/components/ProtectedRoute";
import AdminRoute from "@/components/AdminRoute";
import LeadershipRoute from "@/components/LeadershipRoute";
import SuperAdminRoute from "@/components/SuperAdminRoute";
import FeatureGuardRoute from "@/components/FeatureGuardRoute";
import { GlobalMaxwellFAB } from "@/components/GlobalMaxwellFAB";
import { MaxwellRecordHighlightProvider } from "@/contexts/MaxwellRecordHighlightContext";
import Index from "./pages/Index";
import Auth from "./pages/Auth";
import Dashboard from "./pages/Dashboard";
import PositiveSum from "./pages/PositiveSum";


import InventorySummary from "./pages/InventorySummary";
import CombinedAssets from "./pages/CombinedAssets";
import AssetPage from "./pages/AssetPage";
import AssetDetailsPage from "./pages/AssetDetailsPage";
import AddObservation from "./pages/AddObservation";
import ObservationsList from "./pages/ObservationsList";
import Actions from "./pages/Actions";
import ActionPage from "./pages/ActionPage";
import ExperiencePage from "./pages/ExperiencePage";
import Experiences from "./pages/Experiences";
import Policies from "./pages/Policies";
import PublicPolicyPage from "./pages/PublicPolicyPage";
import Explorations from "./pages/Explorations";
import Audit from "./pages/Audit";
import AuditTool from "./pages/AuditTool";
import ScoringPrompts from "./pages/ScoringPrompts";
import Organization from "./pages/Organization";
import AdminOrganizations from "./pages/AdminOrganizations";
import NotFound from "./pages/NotFound";
import AnalyticsDashboard from "./pages/AnalyticsDashboard";
import AcceptInvite from "./pages/AcceptInvite";
import CardLogin from "./pages/CardLogin";
import CardAdmin from "./pages/CardAdmin";
import SettingsPage from "./pages/Settings";
import UploadDebug from "./pages/UploadDebug";
import UploadMobileTest from "./pages/UploadMobileTest";
import SariSariChat from "./pages/SariSariChat";
import StateSpacePage from "./pages/StateSpacePage";
import RecordFinancialRecord from "./pages/RecordFinancialRecord";
import FinancialRecordDetail from "./pages/FinancialRecordDetail";
import Finances from "./pages/Finances";
import QuizPage from "./pages/QuizPage";
import UserProfile from "./pages/UserProfile";
import GroupCoverage from "./pages/GroupCoverage";
import StateTransitionGraph from "./pages/StateTransitionGraph";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      ...offlineQueryConfig,
      retry: (failureCount, error) => {
        // Don't retry on 4xx errors, but retry on network errors
        if (error instanceof Error && error.message.includes('fetch')) {
          return failureCount < 3;
        }
        return false;
      },
    },
    mutations: {
      ...offlineMutationConfig,
      retry: (failureCount, error) => {
        // Retry mutations on network errors only
        if (error instanceof Error && error.message.includes('fetch')) {
          return failureCount < 3;
        }
        return false;
      },
    },
  },
});

// Initialize apiService with query client for automatic cache updates
setQueryClient(queryClient);

function AppContent() {
  useSessionMonitor();
  useCacheInvalidation(); // Subscribe to real-time cache invalidation via WebSocket
  const { user } = useAuth();
  const [isHydrated, setIsHydrated] = useState(false);

  useEffect(() => {
    // Mark as hydrated after first render to prevent flash
    setIsHydrated(true);
  }, []);

  return (
    <div style={{ opacity: isHydrated ? 1 : 0, transition: 'opacity 0.1s' }}>
      <TokenRefreshIndicator />
      {user && (
        <div className="fixed bottom-1 left-1 z-50 pointer-events-none opacity-60 px-2.5 py-1.5">
          <ConnectionStatusIndicator />
        </div>
      )}
      <MaxwellRecordHighlightProvider>
      <Routes>
        <Route path="/auth" element={<Auth />} />
        <Route path="/accept-invite" element={<AcceptInvite />} />
        <Route path="/card/:secret" element={<CardLogin />} />
        {/* Open to anyone: shows only a policy shared with Public */}
        <Route path="/policies/:policyId" element={<PublicPolicyPage />} />
        <Route path="/cards" element={<AdminRoute><CardAdmin /></AdminRoute>} />
        <Route
          path="/"
          element={
            <ProtectedRoute>
              <Dashboard />
            </ProtectedRoute>
          }
        />
        <Route
          path="/welcome"
          element={
            <ProtectedRoute>
              <Index />
            </ProtectedRoute>
          }
        />
        <Route
          path="/dashboard"
          element={
            <ProtectedRoute>
              <Dashboard />
            </ProtectedRoute>
          }
        />
        <Route
          path="/tools"
          element={<Navigate to="/combined-assets" replace />}
        />
        <Route
          path="/tools/:toolId/edit"
          element={<Navigate to="/combined-assets" replace />}
        />
        <Route
          path="/combined-assets"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="assets" featureName="Assets">
                <CombinedAssets />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/combined-assets/:id"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="assets" featureName="Assets">
                <AssetPage />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/combined-assets/:id/details"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="assets" featureName="Assets">
                <AssetDetailsPage />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/observations"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="observations" featureName="Observations">
                <ObservationsList />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/observations/new"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="observations" featureName="Observations">
                <AddObservation />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/combined-assets/:assetType/:id/observation"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="observations" featureName="Observations">
                <AddObservation />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/combined-assets/:entityType/:entityId/state-space"
          element={
            <ProtectedRoute>
              <StateSpacePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/observations/edit/:observationId"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="observations" featureName="Observations">
                <AddObservation />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/inventory"
          element={<Navigate to="/combined-assets?view=stock" replace />}
        />
        <Route
          path="/inventory/summary"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="assets" featureName="Assets">
                <InventorySummary />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/actions"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="actions" featureName="Actions">
                <Actions />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/positive-sum/:orgId"
          element={
            <ProtectedRoute>
              <PositiveSum />
            </ProtectedRoute>
          }
        />
        <Route
          path="/actions/new"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="actions" featureName="Actions">
                <ActionPage />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/actions/:actionId"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="actions" featureName="Actions">
                <ActionPage />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        {/* Experiences: one page for both new and existing, matching the
            /actions/new + /actions/:actionId pattern above. */}
        <Route
          path="/experiences"
          element={
            <ProtectedRoute>
              <Experiences />
            </ProtectedRoute>
          }
        />
        <Route
          path="/policies"
          element={
            <ProtectedRoute>
              <Policies />
            </ProtectedRoute>
          }
        />
        <Route
          path="/experiences/new"
          element={
            <ProtectedRoute>
              <ExperiencePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/experiences/:experienceId"
          element={
            <ProtectedRoute>
              <ExperiencePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/explorations"
          element={
            <ProtectedRoute>
              <Explorations />
            </ProtectedRoute>
          }
        />
        <Route
          path="/issues"
          element={<Navigate to="/combined-assets" replace />}
        />
        <Route
          path="/audit"
          element={
            <ProtectedRoute>
              <Audit />
            </ProtectedRoute>
          }
        />
        <Route
          path="/audit/tool/:toolId"
          element={
            <ProtectedRoute>
              <AuditTool />
            </ProtectedRoute>
          }
        />
        <Route
          path="/prompts"
          element={
            <ProtectedRoute>
              <ScoringPrompts />
            </ProtectedRoute>
          }
        />
        <Route
          path="/dashboard/analytics"
          element={
            <LeadershipRoute>
              <FeatureGuardRoute featureKey="analytics" featureName="Analytics">
                <AnalyticsDashboard />
              </FeatureGuardRoute>
            </LeadershipRoute>
          }
        />
        <Route
          path="/settings"
          element={
            <ProtectedRoute>
              <SettingsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/organization"
          element={
            <LeadershipRoute>
              <FeatureGuardRoute featureKey="organization" featureName="Organization Settings">
                <Organization />
              </FeatureGuardRoute>
            </LeadershipRoute>
          }
        />
        <Route
          path="/organization/:organizationId"
          element={
            <LeadershipRoute>
              <FeatureGuardRoute featureKey="organization" featureName="Organization Settings">
                <Organization />
              </FeatureGuardRoute>
            </LeadershipRoute>
          }
        />
        <Route
          path="/admin/organizations"
          element={
            <SuperAdminRoute>
              <FeatureGuardRoute featureKey="organizations" featureName="Organizations">
                <AdminOrganizations />
              </FeatureGuardRoute>
            </SuperAdminRoute>
          }
        />
        <Route
          path="/debug/upload"
          element={
            <ProtectedRoute>
              <UploadDebug />
            </ProtectedRoute>
          }
        />
        <Route
          path="/debug/upload-mobile-test"
          element={
            <ProtectedRoute>
              <UploadMobileTest />
            </ProtectedRoute>
          }
        />
        <Route
          path="/sari-sari-chat"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="sari-sari-chat" featureName="Sari Sari Store">
                <SariSariChat />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/actions/:actionId/state-space"
          element={
            <ProtectedRoute>
              <StateSpacePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/group-coverage"
          element={
            <ProtectedRoute>
              <GroupCoverage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/state-transition-graph"
          element={
            <ProtectedRoute>
              <StateTransitionGraph />
            </ProtectedRoute>
          }
        />
        <Route
          path="/finances"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="finances" featureName="Expenses">
                <Finances />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/financial-records/new"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="finances" featureName="Expenses">
                <RecordFinancialRecord />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/financial-records/:id"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="finances" featureName="Expenses">
                <FinancialRecordDetail />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        <Route
          path="/actions/:actionId/quiz/:axisKey"
          element={
            <ProtectedRoute>
              <QuizPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/user/:userId"
          element={
            <ProtectedRoute>
              <FeatureGuardRoute featureKey="profile" featureName="My Profile">
                <UserProfile />
              </FeatureGuardRoute>
            </ProtectedRoute>
          }
        />
        {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
        <Route path="*" element={<NotFound />} />
      </Routes>
      <GlobalMaxwellFAB />
      </MaxwellRecordHighlightProvider>
    </div>
  );
}

const App = () => (
  <BrowserRouter basename={import.meta.env.VITE_BASE_PATH || "/"}>
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister: queryCachePersister,
        maxAge: QUERY_CACHE_MAX_AGE,
      }}
    >
      <AuthProvider>
        <OrganizationProvider>
          <AppSettingsProvider>
            <TooltipProvider>
              <Toaster />
              <Sonner />
              <AppContent />
            </TooltipProvider>
          </AppSettingsProvider>
        </OrganizationProvider>
      </AuthProvider>
    </PersistQueryClientProvider>
  </BrowserRouter>
);

export default App;