import { Navigate } from "react-router-dom";
import useAuthStore from "../../store/authStore";

const ProtectedRoute = ({ children, adminOnly = false, staffOrAdmin = false, staffOnly = false }) => {
  const { isAuthenticated, user, authChecked } = useAuthStore();

  if (!authChecked) return null;

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  // ✅ Admin only routes
  if (adminOnly && user?.role !== "ADMIN") {
    // If staff tries to access admin — redirect to their scanner
    if (user?.role === "STAFF") return <Navigate to="/staff/scanner" replace />;
    return <Navigate to="/" replace />;
  }

  // ✅ Staff or Admin routes
  if (staffOrAdmin && user?.role !== "ADMIN" && user?.role !== "STAFF") {
    return <Navigate to="/" replace />;
  }

   // ✅ Staff only routes
  if (staffOnly && user?.role !== "STAFF") {
    // If admin tries to access a staff-only page — send them to their dashboard
    if (user?.role === "ADMIN") return <Navigate to="/admin" replace />;
    return <Navigate to="/" replace />;
  }

  return children;
};

export default ProtectedRoute;