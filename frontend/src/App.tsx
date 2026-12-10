import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, Outlet } from 'react-router-dom';
import { LazyMotion } from 'motion/react';
import { Toaster } from 'react-hot-toast';

// Deferred: only fetched once the first `m.*` element actually mounts, instead
// of being part of the eager entry chunk every visitor downloads up front.
const loadMotionFeatures = () => import('./lib/motionFeatures').then((mod) => mod.domAnimation);
import { Loader2 } from 'lucide-react';
import Sidebar from './components/layout/Sidebar';
import MobileBottomNav from './components/layout/MobileBottomNav';
import InstallPwaBanner from './components/pwa/InstallPwaBanner';
import { getCurrentUser, isAdminUser, isCustomerUser } from './utils/userAccess';
import { clearAuthSession, getStoredUser, hasStoredSession, setAuthSession } from './utils/authStorage';
import { getSessionUser } from './api/auth.api';

const LoginView = React.lazy(() => import('./views/LoginView'));
const DashboardView = React.lazy(() => import('./views/DashboardView'));
const ProductsView = React.lazy(() => import('./views/ProductsView'));
const SalesView = React.lazy(() => import('./views/SalesView'));
const CustomerView = React.lazy(() => import('./views/CustomerView'));
const CustomerDebtsView = React.lazy(() => import('./views/CustomerDebtsView'));
const MyStatementView = React.lazy(() => import('./views/MyStatementView'));
const SettingsView = React.lazy(() => import('./views/SettingsView'));
const CatalogView = React.lazy(() => import('./views/CatalogView'));
const ReportsView = React.lazy(() => import('./views/ReportsView'));
const ExpensesView = React.lazy(() => import('./views/ExpensesView'));
const RemindersView = React.lazy(() => import('./views/RemindersView'));
const HistoryView = React.lazy(() => import('./views/HistoryView'));
const POSView = React.lazy(() => import('./views/POSView'));
const CustomerOrdersView = React.lazy(() => import('./views/CustomerOrdersView'));
const MenuView = React.lazy(() => import('./views/MenuView'));
const StaffView = React.lazy(() => import('./views/StaffView'));
const MyCashView = React.lazy(() => import('./views/MyCashView'));
const CashControlView = React.lazy(() => import('./views/CashControlView'));

const RouteLoading = () => (
  <div className="flex min-h-[40vh] items-center justify-center">
    <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm font-semibold text-slate-600">
      <Loader2 size={18} className="animate-spin text-slate-400" />
      <span>Загрузка страницы...</span>
    </div>
  </div>
);

const PrivateRoute = ({ children }: { children: React.ReactNode }) => {
  return hasStoredSession() ? <>{children}</> : <Navigate to="/login" />;
};

// Every guard reads the signed-in user when its route renders, never once in App's own
// render: signing in navigates without reloading App, so a value computed there would still
// describe the signed-out state and keep redirecting an administrator.
const AdminRoute = ({ children, fallback = '/pos' }: { children: React.ReactNode; fallback?: string }) => {
  const user = getCurrentUser();
  return isAdminUser(user) ? <>{children}</> : <Navigate to={fallback} replace />;
};

const StaffRoute = ({ children }: { children: React.ReactNode }) => {
  const user = getCurrentUser();
  return isCustomerUser(user) ? <Navigate to="/catalog" replace /> : <>{children}</>;
};

// The customer portal's own pages; staff have the full customer screens instead.
const CustomerOnlyRoute = ({ children }: { children: React.ReactNode }) => {
  const user = getCurrentUser();
  return isCustomerUser(user) ? <>{children}</> : <Navigate to="/" replace />;
};

const RootRoute = () => {
  const user = getCurrentUser();
  if (isCustomerUser(user)) {
    return <Navigate to="/catalog" replace />;
  }
  return <Navigate to="/pos" replace />;
};

const Layout = () => {
  const [isSidebarOpen, setIsSidebarOpen] = React.useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = React.useState(() => {
    if (typeof window === 'undefined') {
      return false;
    }

    return localStorage.getItem('sidebar_collapsed') === 'true';
  });

  React.useEffect(() => {
    localStorage.setItem('sidebar_collapsed', String(isSidebarCollapsed));
  }, [isSidebarCollapsed]);

  React.useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth >= 1024) {
        setIsSidebarOpen(false);
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  return (
    <div className="flex h-screen overflow-hidden bg-canvas">
      <Sidebar
        isOpen={isSidebarOpen}
        isCollapsed={isSidebarCollapsed}
        onClose={() => setIsSidebarOpen(false)}
        onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
      />

      <div className="relative flex min-w-0 flex-1 flex-col">
        <main className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-3 pb-[calc(4rem+1rem+env(safe-area-inset-bottom))] sm:px-4 sm:pt-4 lg:p-0">
          <div className="min-h-full">
            <React.Suspense fallback={<RouteLoading />}>
              <Outlet />
            </React.Suspense>
          </div>
        </main>

        <MobileBottomNav />
      </div>
    </div>
  );
};

export default function App() {
  const [isBootstrappingSession, setIsBootstrappingSession] = React.useState(() => Boolean(getStoredUser()));

  React.useEffect(() => {
    if (localStorage.getItem('token')) {
      localStorage.removeItem('token');
    }
  }, []);

  React.useEffect(() => {
    let isMounted = true;

    const bootstrapSession = async () => {
      if (!getStoredUser()) {
        if (isMounted) {
          setIsBootstrappingSession(false);
        }
        return;
      }

      try {
        const user = await getSessionUser();
        if (isMounted) {
          setAuthSession(null, user);
        }
      } catch {
        if (isMounted) {
          clearAuthSession();
        }
      } finally {
        if (isMounted) {
          setIsBootstrappingSession(false);
        }
      }
    };

    bootstrapSession();

    return () => {
      isMounted = false;
    };
  }, []);

  if (isBootstrappingSession) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas">
        <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm font-semibold text-slate-600">
          <Loader2 size={18} className="animate-spin text-slate-400" />
          <span>Проверяем сессию...</span>
        </div>
      </div>
    );
  }

  return (
    <LazyMotion features={loadMotionFeatures} strict>
    <Router>
      <Toaster
        position="top-right"
        toastOptions={{
          duration: 3200,
          style: {
            borderRadius: '10px',
            border: '1px solid #e2e4ea',
            background: '#ffffff',
            color: '#14161f',
            fontSize: '13px',
            fontWeight: 500,
            boxShadow: '0 2px 8px rgba(20, 22, 31, 0.08)',
          },
          success: { iconTheme: { primary: '#0f7a5c', secondary: '#ffffff' } },
          error: { iconTheme: { primary: '#e11d48', secondary: '#ffffff' } },
        }}
      />
      <InstallPwaBanner />
      <Routes>
        <Route
          path="/login"
          element={
            <React.Suspense fallback={<RouteLoading />}>
              <LoginView />
            </React.Suspense>
          }
        />
        <Route path="/register" element={<Navigate to="/login" replace />} />
        <Route
          element={
            <PrivateRoute>
              <Layout />
            </PrivateRoute>
          }
        >
          <Route path="/" element={<RootRoute />} />
          <Route
            path="/dashboard"
            element={
              <AdminRoute>
                <DashboardView />
              </AdminRoute>
            }
          />
          <Route path="/menu" element={<MenuView />} />
          <Route
            path="/products"
            element={
              <StaffRoute>
                <ProductsView />
              </StaffRoute>
            }
          />
          <Route path="/catalog" element={<CatalogView />} />
          <Route
            path="/my-statement"
            element={
              <CustomerOnlyRoute>
                <MyStatementView />
              </CustomerOnlyRoute>
            }
          />
          <Route
            path="/sales"
            element={
              <StaffRoute>
                <SalesView />
              </StaffRoute>
            }
          />
          <Route path="/pos" element={<POSView />} />
          <Route
            path="/customer-orders"
            element={
              <StaffRoute>
                <CustomerOrdersView />
              </StaffRoute>
            }
          />
          <Route
            path="/customers"
            element={
              <StaffRoute>
                <CustomerView />
              </StaffRoute>
            }
          />
          <Route
            path="/customers/debts"
            element={
              <StaffRoute>
                <AdminRoute fallback="/customers">
                  <CustomerDebtsView />
                </AdminRoute>
              </StaffRoute>
            }
          />
          <Route
            path="/expenses"
            element={
              <AdminRoute>
                <ExpensesView />
              </AdminRoute>
            }
          />
          <Route
            path="/analytics"
            element={<Navigate to="/dashboard" replace />}
          />
          <Route
            path="/reports"
            element={
              <AdminRoute>
                <ReportsView />
              </AdminRoute>
            }
          />
          <Route
            path="/staff"
            element={
              <AdminRoute>
                <StaffView />
              </AdminRoute>
            }
          />
          <Route
            path="/my-cash"
            element={
              <StaffRoute>
                <MyCashView />
              </StaffRoute>
            }
          />
          <Route
            path="/cash"
            element={
              <AdminRoute>
                <CashControlView />
              </AdminRoute>
            }
          />
          <Route
            path="/reminders"
            element={
              <StaffRoute>
                <RemindersView />
              </StaffRoute>
            }
          />
          <Route
            path="/history"
            element={
              <AdminRoute>
                <HistoryView />
              </AdminRoute>
            }
          />
          <Route
            path="/settings"
            element={
              <AdminRoute>
                <SettingsView />
              </AdminRoute>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Router>
    </LazyMotion>
  );
}
