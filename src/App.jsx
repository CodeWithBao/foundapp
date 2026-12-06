import SavedItemsPage from './pages/user/SavedItemsPage';
import { Routes, Route } from 'react-router-dom';
import { ProtectedRoute, RoleRoute } from './routes/guards';
import { PERMISSIONS } from './routes/permissions';
import { ROLES } from './constants';
import { RouteMetadata } from './seo/RouteMetadata';

// Layouts
import UserLayout from './components/layout/UserLayout';
import StaffLayout from './components/layout/StaffLayout';
import AdminLayout from './components/layout/AdminLayout';

// Public Pages
import HomePage from './pages/public/HomePage';
import LoginPage from './pages/public/LoginPage';
import AdminLoginPage from './pages/public/AdminLoginPage';
import PasswordResetPage from './pages/public/PasswordResetPage';
import RegisterPage from './pages/public/RegisterPage';
import SearchPage from './pages/public/SearchPage';
import ItemDetailPage from './pages/public/ItemDetailPage';
import GuidePage from './pages/public/GuidePage';
import CampusMapPage from './pages/public/CampusMapPage';

// User Pages
import ReportLostPage from './pages/user/ReportLostPage';
import ReportFoundPage from './pages/user/ReportFoundPage';
import ProfilePage from './pages/user/ProfilePage';
import MyPostsPage from './pages/user/MyPostsPage';
import MyClaimsPage from './pages/user/MyClaimsPage';
import MatchesPage from './pages/user/MatchesPage';
import NotificationsPage from './pages/user/NotificationsPage';
import StudentCardPage from './pages/user/StudentCardPage';
import MessagesPage from './pages/user/MessagesPage';

// Staff Pages
import StaffDashboard from './pages/staff/StaffDashboard';
import StaffItems from './pages/staff/StaffItems';
import StaffClaims from './pages/staff/StaffClaims';
import StaffClaimDetail from './pages/staff/StaffClaimDetail';
import StaffHandovers from './pages/staff/StaffHandovers';
import StaffTickets from './pages/staff/StaffTickets';

// Admin Pages
import AdminDashboard from './pages/admin/AdminDashboard';
import AdminUsers from './pages/admin/AdminUsers';
import AdminCategories from './pages/admin/AdminCategories';
import AdminLocations from './pages/admin/AdminLocations';
import AdminPosts from './pages/admin/AdminPosts';
import AdminAuditLogs from './pages/admin/AdminAuditLogs';
import AdminStatistics from './pages/admin/AdminStatistics';
import AdminReports from './pages/admin/AdminReports';
import AdminSettings from './pages/admin/AdminSettings';
import AdminServerStatus from './pages/admin/AdminServerStatus';

// Error Pages
import ForbiddenPage from './pages/error/ForbiddenPage';
import NotFoundPage from './pages/error/NotFoundPage';

export default function App() {
  return (
    <>
    <RouteMetadata />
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
            <Route path="/saved-items" element={<ProtectedRoute><SavedItemsPage /></ProtectedRoute>} />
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
          <Route path="/reset-password" element={<PasswordResetPage />} />
          <Route path="/register" element={<RegisterPage />} />

      {/* Staff Routes */}
      <Route path="/staff" element={<RoleRoute roles={[ROLES.STAFF]}><StaffLayout /></RoleRoute>}>
            <Route index element={<StaffDashboard />} />
            <Route path="items" element={<RoleRoute permission={PERMISSIONS.INVENTORY_MANAGE}><StaffItems /></RoleRoute>} />
            <Route path="claims" element={<RoleRoute permission={PERMISSIONS.CLAIMS_REVIEW}><StaffClaims /></RoleRoute>} />
            <Route path="claims/:id" element={<RoleRoute permission={PERMISSIONS.CLAIMS_REVIEW}><StaffClaimDetail /></RoleRoute>} />
            <Route path="handovers" element={<RoleRoute permission={PERMISSIONS.HANDOVERS_COMPLETE}><StaffHandovers /></RoleRoute>} />
            <Route path="tickets" element={<RoleRoute permission={PERMISSIONS.TICKETS_RESPOND}><StaffTickets /></RoleRoute>} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>

      {/* Admin Routes */}
      <Route path="/admin" element={<RoleRoute roles={[ROLES.ADMIN]}><AdminLayout /></RoleRoute>}>
        <Route index element={<RoleRoute permission={PERMISSIONS.STATS_READ}><AdminDashboard /></RoleRoute>} />
        <Route path="users" element={<RoleRoute permission={PERMISSIONS.USERS_READ}><AdminUsers /></RoleRoute>} />
        <Route path="categories" element={<RoleRoute permission={PERMISSIONS.SYSTEM_CONFIGURE}><AdminCategories /></RoleRoute>} />
        <Route path="locations" element={<RoleRoute permission={PERMISSIONS.SYSTEM_CONFIGURE}><AdminLocations /></RoleRoute>} />
        <Route path="posts" element={<RoleRoute permission={PERMISSIONS.CONTENT_MODERATE}><AdminPosts /></RoleRoute>} />
        <Route path="reports" element={<RoleRoute permission={PERMISSIONS.CONTENT_MODERATE}><AdminReports /></RoleRoute>} />
        <Route path="audit-logs" element={<RoleRoute permission={PERMISSIONS.AUDIT_READ}><AdminAuditLogs /></RoleRoute>} />
        <Route path="statistics" element={<RoleRoute permission={PERMISSIONS.STATS_READ}><AdminStatistics /></RoleRoute>} />
        <Route path="server-status" element={<RoleRoute permission={PERMISSIONS.SYSTEM_CONFIGURE}><AdminServerStatus /></RoleRoute>} />
        <Route path="settings" element={<RoleRoute permission={PERMISSIONS.SYSTEM_CONFIGURE}><AdminSettings /></RoleRoute>} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>

      {/* Error Routes */}
      <Route path="/403" element={<ForbiddenPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
    </>
  );
}
