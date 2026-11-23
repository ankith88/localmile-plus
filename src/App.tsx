import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { LpoProvider, useLpo } from './context/LpoContext';
import Sidebar from './components/Sidebar';
import BottomNav from './components/BottomNav';
import LoadingScreen from './components/LoadingScreen';
import SignIn from './pages/Auth/SignIn';
import SignUp from './pages/Auth/SignUp';
import Dashboard from './pages/Dashboard/Dashboard';
import NewJobForm from './pages/Jobs/NewJobForm';

import ServiceArea from './pages/ServiceArea/ServiceArea';
import ShareLink from './pages/ShareLink/ShareLink';
import RequestPage from './pages/Jobs/RequestPage';
import CustomerHub from './pages/Customers/CustomerHub';
import Schedules from './pages/Jobs/Schedules';
import AwaitingTCPage from './pages/Jobs/AwaitingTCPage';
import Reports from './pages/Admin/Reports';
import SupportCenter from './pages/Help/SupportCenter';
import Invoices from './pages/Invoices/Invoices';

import Profile from './pages/Auth/Profile';
import ResetPassword from './pages/Auth/ResetPassword';
import UserManagement from './pages/Admin/UserManagement';
import AdminCommunications from './pages/Admin/AdminCommunications';
import ActivateAccount from './pages/Auth/ActivateAccount';
import OperatorSignIn from './pages/Auth/OperatorSignIn';
import ProofUploadPage from './pages/Operator/ProofUploadPage';
import OperatorProofsPage from './pages/Operator/OperatorProofsPage';
import ProofsViewerPage from './pages/Operator/ProofsViewerPage';
import { hasCompany1868657UploadAccess, isCompany1868657ParentViewer } from './utils/operatorAccess';

import OnboardingTour from './components/OnboardingTour';

const PrivateRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, userData, isAdmin, loading } = useLpo();
  const [checkingOperatorOnly, setCheckingOperatorOnly] = React.useState(false);
  const [operatorOnly, setOperatorOnly] = React.useState(false);

  const isOperatorRole = userData?.role === 'operator' && !isAdmin;

  React.useEffect(() => {
    if (loading || !user || userData || isAdmin) {
      setCheckingOperatorOnly(false);
      setOperatorOnly(false);
      return;
    }
    let active = true;
    setCheckingOperatorOnly(true);
    hasCompany1868657UploadAccess(null, false, user.email).then((allowed) => {
      if (active) {
        setOperatorOnly(allowed);
        setCheckingOperatorOnly(false);
      }
    });
    return () => {
      active = false;
    };
  }, [user, userData, isAdmin, loading]);

  if (loading || checkingOperatorOnly) return <LoadingScreen />;
  if (!user) return <Navigate to="/signin" />;
  if (isOperatorRole || operatorOnly) return <Navigate to="/operator/upload" replace />;

  return <>{children}</>;
};

const AdminRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, isAdmin, loading } = useLpo();
  
  if (loading) return <LoadingScreen />;
  if (!user) return <Navigate to="/signin" />;
  if (!isAdmin) return <Navigate to="/dashboard" />;
  
  return <>{children}</>;
};

const OperatorRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, userData, isAdmin, loading } = useLpo();
  const [checking, setChecking] = React.useState(true);
  const [allowed, setAllowed] = React.useState(false);

  React.useEffect(() => {
    if (loading) return;
    if (!user) {
      setAllowed(false);
      setChecking(false);
      return;
    }
    let active = true;
    hasCompany1868657UploadAccess(userData, isAdmin, user.email).then((res) => {
      if (active) {
        setAllowed(res);
        setChecking(false);
      }
    });
    return () => {
      active = false;
    };
  }, [user, userData, isAdmin, loading]);

  if (loading || checking) return <LoadingScreen />;
  if (!user) return <Navigate to="/operator/signin" />;
  if (!allowed) return <Navigate to="/dashboard" />;

  return <>{children}</>;
};

const ParentProofsRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, userData, isAdmin, loading } = useLpo();

  if (loading) return <LoadingScreen />;
  if (!user) return <Navigate to="/signin" />;
  if (!isCompany1868657ParentViewer(userData, isAdmin)) return <Navigate to="/dashboard" />;

  return <>{children}</>;
};

import { DevContextSwitcher } from './components/DevContextSwitcher';
import TermsAndConditionsModal from './components/TermsAndConditionsModal';
import AbnEntryModal from './components/AbnEntryModal';

const AppLayout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isSidebarPinned } = useLpo();
  
  return (
    <div className={`app-container ${!isSidebarPinned ? 'sidebar-unpinned' : ''}`}>
      <TermsAndConditionsModal />
      <AbnEntryModal />
      <OnboardingTour />
      <DevContextSwitcher />
      <Sidebar />
      <main className="main-content">
        {children}
      </main>
      <BottomNav />
    </div>
  );
};

const App: React.FC = () => {
  return (
    <LpoProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/signin" element={<SignIn />} />
          <Route path="/operator/signin" element={<OperatorSignIn />} />
          <Route path="/register" element={<SignUp />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/activate/:uid" element={<ActivateAccount />} />

          <Route path="/operator/upload" element={
            <OperatorRoute>
              <ProofUploadPage />
            </OperatorRoute>
          } />

          <Route path="/operator/proofs" element={
            <OperatorRoute>
              <OperatorProofsPage />
            </OperatorRoute>
          } />

          <Route path="/proofs" element={
            <ParentProofsRoute>
              <AppLayout>
                <ProofsViewerPage />
              </AppLayout>
            </ParentProofsRoute>
          } />
          
          <Route path="/dashboard" element={
            <PrivateRoute>
              <AppLayout>
                <Dashboard />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/new-job" element={
            <PrivateRoute>
              <AppLayout>
                <NewJobForm />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/service-area" element={
            <PrivateRoute>
              <AppLayout>
                <ServiceArea />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/share" element={
            <PrivateRoute>
              <AppLayout>
                <ShareLink />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/customers" element={
            <PrivateRoute>
              <AppLayout>
                <CustomerHub />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/request/:id" element={
            <RequestPage />
          } />

          <Route path="/schedules" element={
            <PrivateRoute>
              <AppLayout>
                <Schedules />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/awaiting-tc" element={
            <PrivateRoute>
              <AppLayout>
                <AwaitingTCPage />
              </AppLayout>
            </PrivateRoute>
          } />
          
          <Route path="/reports" element={
            <PrivateRoute>
              <AppLayout>
                <Reports />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/invoices" element={
            <PrivateRoute>
              <AppLayout>
                <Invoices />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/help" element={
            <PrivateRoute>
              <AppLayout>
                <SupportCenter />
              </AppLayout>
            </PrivateRoute>
          } />
          


          <Route path="/profile" element={
            <PrivateRoute>
              <AppLayout>
                <Profile />
              </AppLayout>
            </PrivateRoute>
          } />

          <Route path="/admin/users" element={
            <AdminRoute>
              <AppLayout>
                <UserManagement />
              </AppLayout>
            </AdminRoute>
          } />

          <Route path="/admin/communications" element={
            <AdminRoute>
              <AppLayout>
                <AdminCommunications />
              </AppLayout>
            </AdminRoute>
          } />

          <Route path="/" element={<Navigate to="/dashboard" />} />
          
          {/* Placeholder routes */}
          <Route path="*" element={
            <PrivateRoute>
              <AppLayout>
                <div className="card text-center">
                  <h2>Section Coming Soon</h2>
                  <p>This module is currently under development.</p>
                </div>
              </AppLayout>
            </PrivateRoute>
          } />
        </Routes>
      </BrowserRouter>
    </LpoProvider>
  );
};

export default App;
