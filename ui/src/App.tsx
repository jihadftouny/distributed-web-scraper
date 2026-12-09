import { Navigate, NavLink, Outlet, Route, Routes, useLocation } from "react-router";

import { useAuth } from "./auth";
import { Loading } from "./components/Feedback";
import { AskPage } from "./pages/AskPage";
import { DashboardPage } from "./pages/DashboardPage";
import { DocumentPage } from "./pages/DocumentPage";
import { DocumentsPage } from "./pages/DocumentsPage";
import { GraphPage } from "./pages/GraphPage";
import { LoginPage } from "./pages/LoginPage";
import { SearchPage } from "./pages/SearchPage";

/**
 * The pages (the brief's four needs, plus the documents list):
 *   /login            sign in
 *   /                 the dashboard (admin: start crawls, retry failed jobs)
 *   /search           keyword search with a site filter
 *   /documents        every document, "next page" after the last one seen
 *   /documents/:id    one document, its content and its versions
 *   /ask              Phase 2: a question, a cited answer, RAG or GraphRAG
 *   /graph            Phase 2: find a node, see its neighbourhood, click an edge for its source
 * Everything but /login sits behind RequireAuth.
 */
export function App() {
  return (
    <>
      <NavBar />
      <main className="container py-4">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route element={<RequireAuth />}>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/documents" element={<DocumentsPage />} />
            <Route path="/documents/:id" element={<DocumentPage />} />
            <Route path="/ask" element={<AskPage />} />
            <Route path="/graph" element={<GraphPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </>
  );
}

/**
 * The guard in front of every page but /login: waits for the first "who's
 * signed in?", then shows the page, or the login page. It remembers where
 * the user was going (a link opened while signed out, or a page whose
 * session ran out), to come back after signing in; not after Sign out, so
 * the next person starts on the dashboard.
 */
function RequireAuth() {
  const { user, checking, signedOut } = useAuth();
  const location = useLocation();
  if (checking) return <Loading label="Checking who's signed in…" />;
  if (!user) return <Navigate to="/login" replace state={signedOut ? null : { from: location.pathname + location.search }} />;
  return <Outlet />;
}

function NavBar() {
  const { user, logout } = useAuth();
  return (
    <nav className="navbar navbar-expand bg-dark" data-bs-theme="dark">
      <div className="container">
        <span className="navbar-brand">Course crawler</span>
        {user && (
          <>
            <ul className="navbar-nav me-auto">
              <li className="nav-item">
                <NavLink to="/" end className="nav-link">
                  Dashboard
                </NavLink>
              </li>
              <li className="nav-item">
                <NavLink to="/search" className="nav-link">
                  Search
                </NavLink>
              </li>
              <li className="nav-item">
                <NavLink to="/documents" className="nav-link">
                  Documents
                </NavLink>
              </li>
              <li className="nav-item">
                <NavLink to="/ask" className="nav-link">
                  Ask
                </NavLink>
              </li>
              <li className="nav-item">
                <NavLink to="/graph" className="nav-link">
                  Graph
                </NavLink>
              </li>
            </ul>
            <span className="navbar-text me-3">
              {user.username} <span className={`badge ${user.role === "admin" ? "text-bg-warning" : "text-bg-secondary"}`}>{user.role}</span>
            </span>
            <button type="button" className="btn btn-outline-light btn-sm" onClick={() => void logout()}>
              Sign out
            </button>
          </>
        )}
      </div>
    </nav>
  );
}
