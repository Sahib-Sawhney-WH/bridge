import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import { SETTINGS_KEY } from "./features/settings/keys";
import { ipc } from "./lib/ipc";
import { applyTheme } from "./lib/theme";
import "./styles/app.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

async function boot() {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing #root element");
  // Wait at most 300 ms for the saved theme, so a slow start never blocks the first render.
  const settings = await Promise.race([
    ipc.getSettings().catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 300)),
  ]);
  if (settings) queryClient.setQueryData(SETTINGS_KEY, settings);
  applyTheme(settings?.theme ?? "system");
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

void boot();
