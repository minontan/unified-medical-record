import { Toaster } from "@/components/ui/toaster"
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClientInstance } from '@/lib/query-client'
import NavigationTracker from '@/lib/NavigationTracker'
import { pagesConfig } from './pages.config'
import { BrowserRouter as Router, Route, Routes } from 'react-router-dom';
import PageNotFound from './lib/PageNotFound';
import LabResults from './pages/LabResults.jsx';
import ScreeningDashboard from './pages/ScreeningDashboard.jsx';
import CardiometabolicInsights from './pages/CardiometabolicInsights.jsx';
import Contact from './pages/Contact.jsx';
import CaregiverAccess from './pages/CaregiverAccess.jsx';
import Notifications from './pages/Notifications.jsx';
import MusculoskeletalHealth from './pages/MusculoskeletalHealth.jsx';
import MedicalDocuments from './pages/MedicalDocuments.jsx';
import DrugGlossaryAdmin from './pages/DrugGlossaryAdmin.jsx';
import DigitalTwin from './pages/DigitalTwin.jsx';
import FamilyHub from './pages/FamilyHub.jsx';
import About from './pages/About.jsx';
import { AuthProvider, useAuth } from '@/lib/AuthContext';
import UserNotRegisteredError from '@/components/UserNotRegisteredError';

const { Pages, Layout, mainPage } = pagesConfig;
const mainPageKey = mainPage ?? Object.keys(Pages)[0];
const MainPage = mainPageKey ? Pages[mainPageKey] : <></>;

const LayoutWrapper = ({ children, currentPageName }) => Layout ?
  <Layout currentPageName={currentPageName}>{children}</Layout>
  : <>{children}</>;

const AuthenticatedApp = () => {
  const { isLoadingAuth, isLoadingPublicSettings, authError, navigateToLogin } = useAuth();

  // Show loading spinner while checking app public settings or auth
  if (isLoadingPublicSettings || isLoadingAuth) {
    return (
      <div className="fixed inset-0 flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-slate-200 border-t-slate-800 rounded-full animate-spin"></div>
      </div>
    );
  }

  // Handle authentication errors: ANY set authError is terminal - never fall
  // through to the route tree for an unrecognized error type (SENT-W52-18).
  // A generic failure ('unknown': network/5xx while loading public settings)
  // is not a sign-in problem: offer a Retry (reload) so the card is not dead.
  if (authError) {
    if (authError.type === 'user_not_registered') {
      return <UserNotRegisteredError />;
    }
    if (authError.type === 'auth_required') {
      // Redirect to login automatically
      navigateToLogin();
      return null;
    }
    const isTransientFailure = authError.type === 'unknown';
    return (
      <div className="fixed inset-0 flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-4">
          <h1 className="text-xl font-semibold text-slate-900">
            {isTransientFailure ? "Unable to load the app" : "Unable to verify your session"}
          </h1>
          <p className="text-sm text-slate-500">
            {isTransientFailure
              ? "Something went wrong while loading. Please check your connection and try again."
              : "We could not load your account. Please sign in again to continue."}
          </p>
          {isTransientFailure ? (
            <>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => navigateToLogin()}
                className="w-full rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Sign in
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => navigateToLogin()}
              className="w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800"
            >
              Sign in
            </button>
          )}
        </div>
      </div>
    );
  }

  // Render the main app
  return (
    <Routes>
      <Route path="/" element={
        <LayoutWrapper currentPageName={mainPageKey}>
          <MainPage />
        </LayoutWrapper>
      } />
      {Object.entries(Pages).map(([path, Page]) => (
        <Route
          key={path}
          path={`/${path}`}
          element={
            <LayoutWrapper currentPageName={path}>
              <Page />
            </LayoutWrapper>
          }
        />
      ))}
      <Route path="/LabResults" element={<LayoutWrapper currentPageName="LabResults"><LabResults /></LayoutWrapper>} />
      <Route path="/ScreeningDashboard" element={<LayoutWrapper currentPageName="ScreeningDashboard"><ScreeningDashboard /></LayoutWrapper>} />
      <Route path="/CardiometabolicInsights" element={<LayoutWrapper currentPageName="CardiometabolicInsights"><CardiometabolicInsights /></LayoutWrapper>} />
      <Route path="/Contact" element={<LayoutWrapper currentPageName="Contact"><Contact /></LayoutWrapper>} />
      <Route path="/CaregiverAccess" element={<LayoutWrapper currentPageName="CaregiverAccess"><CaregiverAccess /></LayoutWrapper>} />
      <Route path="/Notifications" element={<LayoutWrapper currentPageName="Notifications"><Notifications /></LayoutWrapper>} />
      <Route path="/MusculoskeletalHealth" element={<LayoutWrapper currentPageName="MusculoskeletalHealth"><MusculoskeletalHealth /></LayoutWrapper>} />
      <Route path="/MedicalDocuments" element={<LayoutWrapper currentPageName="MedicalDocuments"><MedicalDocuments /></LayoutWrapper>} />
      <Route path="/DrugGlossaryAdmin" element={<LayoutWrapper currentPageName="DrugGlossaryAdmin"><DrugGlossaryAdmin /></LayoutWrapper>} />
      <Route path="/DigitalTwin" element={<LayoutWrapper currentPageName="DigitalTwin"><DigitalTwin /></LayoutWrapper>} />
      <Route path="/FamilyHub" element={<LayoutWrapper currentPageName="FamilyHub"><FamilyHub /></LayoutWrapper>} />
      <Route path="/About" element={<LayoutWrapper currentPageName="About"><About /></LayoutWrapper>} />
      <Route path="*" element={<PageNotFound />} />
    </Routes>
  );
};


function App() {

  return (
    <AuthProvider>
      <QueryClientProvider client={queryClientInstance}>
        <Router>
          <NavigationTracker />
          <AuthenticatedApp />
        </Router>
        <Toaster />
      </QueryClientProvider>
    </AuthProvider>
  )
}

export default App