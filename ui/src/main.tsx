import "bootstrap/dist/css/bootstrap.min.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";

import { App } from "./App";
import { AuthProvider } from "./auth";
import { createLogger } from "./logger";

/**
 * The UI's entry point. StrictMode runs every effect twice in development on
 * purpose, to show a missing cleanup; BrowserRouter maps the address bar to
 * pages; AuthProvider holds who's signed in (ADR-016).
 */
createLogger("ui").info("starting", { mode: import.meta.env.MODE });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
