import { lazy, Suspense, useLayoutEffect } from 'react';
import { Routes, Route } from 'react-router-dom';
import { ProtectedRoute, RoleRoute } from './routes/guards';
import { ROLES } from './constants';
import { useSitePresence } from './hooks/useSitePresence';
import SeoHead from './components/common/SeoHead';

// Layouts
import UserLayout from './components/layout/UserLayout';

const lazyStaticPage = loadPage => lazy(() => loadPage().then(({ default: Page }) => ({
  default: function StaticPage(props) {
    useLayoutEffect(() => {
      document.getElementById('seo-static-content')?.remove();
    }, []);
    return <Page {...props} />;
  },
})));

// Public Pages
const HomePage = lazyStaticPage(() => import('./pages/public/HomePage'));
const GuidePage = lazyStaticPage(() => import('./pages/public/GuidePage'));
const CampusMapPage = lazyStaticPage(() => import('./pages/public/CampusMapPage'));
const LoginPage = lazy(() => import('./pages/public/LoginPage'));
const AdminLoginPage = lazy(() => import('./pages/public/AdminLoginPage'));
const RegisterPage = lazy(() => import('./pages/public/RegisterPage'));
const ResetPasswordPage = lazy(() => import('./pages/public/ResetPasswordPage'));
const SearchPage = lazyStaticPage(() => import('./pages/public/SearchPage'));
const ItemDetailPage = lazy(() => import('./pages/public/ItemDetailPage'));

// User Pages
const ReportLostPage = lazy(() => import('./pages/user/ReportLostPage'));
const ReportFoundPage = lazy(() => import('./pages/user/ReportFoundPage'));
const ProfilePage = lazy(() => import('./pages/user/ProfilePage'));
const MyPostsPage = lazy(() => import('./pages/user/MyPostsPage'));
const MyClaimsPage = lazy(() => import('./pages/user/MyClaimsPage'));
const MatchesPage = lazy(() => import('./pages/user/MatchesPage'));
const NotificationsPage = lazy(() => import('./pages/user/NotificationsPage'));
const StudentCardPage = lazy(() => import('./pages/user/StudentCardPage'));
const MessagesPage = lazy(() => import('./pages/user/MessagesPage'));

// Staff Pages
const StaffLayout = lazy(() => import('./components/layout/StaffLayout'));
const StaffDashboard = lazy(() => import('./pages/staff/StaffDashboard'));
const StaffItems = lazy(() => import('./pages/staff/StaffItems'));
const StaffClaims = lazy(() => import('./pages/staff/StaffClaims'));
const StaffClaimDetail = lazy(() => import('./pages/staff/StaffClaimDetail'));
const StaffHandovers = lazy(() => import('./pages/staff/StaffHandovers'));
const StaffTickets = lazy(() => import('./pages/staff/StaffTickets'));

// Admin Pages
const AdminLayout = lazy(() => import('./components/layout/AdminLayout'));
const AdminDashboard = lazy(() => import('./pages/admin/AdminDashboard'));
const AdminUsers = lazy(() => import('./pages/admin/AdminUsers'));
const AdminCategories = lazy(() => import('./pages/admin/AdminCategories'));
const AdminLocations = lazy(() => import('./pages/admin/AdminLocations'));
const AdminPosts = lazy(() => import('./pages/admin/AdminPosts'));
const AdminClaims = lazy(() => import('./pages/admin/AdminClaims'));
const AdminAuditLogs = lazy(() => import('./pages/admin/AdminAuditLogs'));
const AdminStatistics = lazy(() => import('./pages/admin/AdminStatistics'));
const AdminReports = lazy(() => import('./pages/admin/AdminReports'));
const AdminSettings = lazy(() => import('./pages/admin/AdminSettings'));

// Error Pages
const ForbiddenPage = lazy(() => import('./pages/error/ForbiddenPage'));
const NotFoundPage = lazyStaticPage(() => import('./pages/error/NotFoundPage'));

export default function App() {
  useSitePresence();
  return (
    <>
      <SeoHead />
      <Suspense fallback={<div className="min-h-[40vh] flex items-center justify-center" role="status">Đang tải trang…</div>}>
        <Routes>
      {/* Public Pages wrapped in UserLayout */}
          <Route element={<UserLayout />}>
            <Route path="/" element={<HomePage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/items/:id" element={<ItemDetailPage />} />
            <Route path="/campus" element={<CampusMapPage />} />
            <Route path="/guide" element={<GuidePage />} />

            {/* Protected User Routes inside UserLayout */}
            <Route path="/report-lost" element={<ProtectedRoute><ReportLostPage /></ProtectedRoute>} />
            <Route path="/report-found" element={<ProtectedRoute><ReportFoundPage /></ProtectedRoute>} />
            <Route path="/profile" element={<ProtectedRoute><ProfilePage /></ProtectedRoute>} />
            <Route path="/my-posts" element={<ProtectedRoute><MyPostsPage /></ProtectedRoute>} />
            <Route path="/my-claims" element={<ProtectedRoute><MyClaimsPage /></ProtectedRoute>} />
            <Route path="/matches" element={<ProtectedRoute><MatchesPage /></ProtectedRoute>} />
            <Route path="/notifications" element={<ProtectedRoute><NotificationsPage /></ProtectedRoute>} />
            <Route path="/messages" element={<ProtectedRoute><MessagesPage /></ProtectedRoute>} />
            <Route path="/student-card" element={<ProtectedRoute><StudentCardPage /></ProtectedRoute>} />
          </Route>

          {/* Standalone Public Pages */}
          <Route path="/login" element={<LoginPage />} />
          <Route path="/admin/login" element={<AdminLoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />

      {/* Staff Routes */}
      <Route path="/staff" element={<RoleRoute roles={[ROLES.STAFF, ROLES.ADMIN]}><StaffLayout /></RoleRoute>}>
            <Route index element={<StaffDashboard />} />
            <Route path="items" element={<StaffItems />} />
            <Route path="claims" element={<StaffClaims />} />
            <Route path="claims/:id" element={<StaffClaimDetail />} />
            <Route path="handovers" element={<StaffHandovers />} />
            <Route path="tickets" element={<StaffTickets />} />
          </Route>

      {/* Admin Routes */}
      <Route path="/admin" element={<RoleRoute roles={[ROLES.ADMIN]}><AdminLayout /></RoleRoute>}>
        <Route index element={<AdminDashboard />} />
        <Route path="users" element={<AdminUsers />} />
        <Route path="categories" element={<AdminCategories />} />
        <Route path="locations" element={<AdminLocations />} />
        <Route path="posts" element={<AdminPosts />} />
        <Route path="claims" element={<AdminClaims />} />
        <Route path="reports" element={<AdminReports />} />
        <Route path="audit-logs" element={<AdminAuditLogs />} />
        <Route path="statistics" element={<AdminStatistics />} />
        <Route path="settings" element={<AdminSettings />} />
      </Route>

      {/* Error Routes */}
      <Route path="/403" element={<ForbiddenPage />} />
      <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </>
  );
}
