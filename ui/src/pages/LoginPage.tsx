import { useState, type FormEvent } from "react";
import { Navigate, useLocation } from "react-router";

import { ApiError, messageOf } from "../api";
import { useAuth } from "../auth";
import { ErrorAlert } from "../components/Feedback";

/** Sign in with one of the two accounts (ADR-013). The API sets the cookie; AuthProvider keeps the user. */
export function LoginPage() {
  const { user, login } = useAuth();
  const location = useLocation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Signed in (now, or already): back to where the user was going.
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  if (user) return <Navigate to={from} replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username, password);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 401 ? "Wrong username or password." : messageOf(failure));
      setBusy(false);
    }
  }

  return (
    <div className="row justify-content-center">
      <div className="col-sm-8 col-md-5 col-lg-4">
        <h1 className="h3 mb-3">Sign in</h1>
        <form onSubmit={submit} className="card card-body">
          <div className="mb-3">
            <label htmlFor="username" className="form-label">
              Username
            </label>
            <input id="username" className="form-control" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
          </div>
          <div className="mb-3">
            <label htmlFor="password" className="form-label">
              Password
            </label>
            <input
              id="password"
              type="password"
              className="form-control"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          <ErrorAlert error={error} />
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <span className="spinner-border spinner-border-sm me-2" aria-hidden="true" />}
            Sign in
          </button>
        </form>
        <p className="text-body-secondary small mt-3">Two accounts: an admin (starts crawls, retries failed jobs) and a viewer (read-only).</p>
        <p className="text-body-secondary small">
          No password set in <code>.env</code>? The API prints both at start-up: <code>docker compose logs api | grep password</code>.
        </p>
      </div>
    </div>
  );
}
