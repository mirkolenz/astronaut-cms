// Must stay the first import.
import "@/client/jitless";
import { createRoot } from "react-dom/client";
import { AdminApp } from "@/client/app";
import { queryClient } from "@/client/lib/query-client";
import { preloadPages } from "@/client/router";
import { unmountResets } from "@/client/lib/unmount";
import { resetForms } from "@/client/stores/form-store";
import { usePageStore } from "@/client/stores/page-store";

// Follows the OS color scheme, set at module load so the dark class is there before the first paint.
const darkModeQuery = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = (dark: boolean) => document.documentElement.classList.toggle("dark", dark);
applyTheme(darkModeQuery.matches);
darkModeQuery.addEventListener("change", (e) => applyTheme(e.matches));

// Mounted from a bundled module script rather than an Astro island, so a strict `script-src 'self'` CSP holds.
export function mount(element: HTMLElement): () => void {
  const root = createRoot(element);
  root.render(<AdminApp />);
  preloadPages();

  return () => {
    root.unmount();
    queryClient.clear();
    // What the next sign-in must not see of this one.
    resetForms();
    for (const reset of unmountResets) reset();
    usePageStore.setState(usePageStore.getInitialState(), true);
  };
}
