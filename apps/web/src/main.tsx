import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { queryClient } from "@/lib/query";
import { setUnauthorizedHandler } from "@/lib/api";
import { reportCaughtError, startErrorReporting } from "@/lib/error-reporting";
import { router } from "@/router";
import "./styles.css";

declare global {
  interface Window {
    /** The style nonce of the Content-Security-Policy (read by Radix's scroll lock). */
    __webpack_nonce__?: string;
  }
}

// Security: the Content-Security-Policy allows no inline styles; the server
// writes this page's style nonce into it (http/static.ts). Hand it to the
// one library that writes styles at runtime without support for hashes.
{
  const nonce = document.querySelector('meta[name="csp-style-nonce"]')?.getAttribute("content");
  if (nonce) window.__webpack_nonce__ = nonce;
}

void startErrorReporting(() => router.state.matches.at(-1)?.fullPath);

// A 401 anywhere means the session ended: show the sign-in page.
setUnauthorizedHandler(() => {
  const path = window.location.pathname;
  if (!path.startsWith("/login")) {
    queryClient.removeQueries({ queryKey: ["me"] });
    void router.navigate({
      to: "/login",
      search: { next: path + window.location.search + window.location.hash, auto: true },
    });
  }
});

createRoot(document.getElementById("root")!, {
  // Errors that an error screen caught never reach window.onerror. Log them as
  // React does by default, and report them.
  onCaughtError: (error) => {
    console.error(error); // eslint-disable-line no-console
    reportCaughtError(error);
  },
}).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
