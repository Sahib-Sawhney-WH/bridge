import { useEffect } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ContextBar } from "./features/contexts/ContextBar";
import { ConfirmDialog } from "./features/guardrails/ConfirmDialog";
import { LoopConfirmDialog } from "./features/guardrails/LoopConfirmDialog";
import { AddToRunbookDialog } from "./features/runbooks/AddToRunbookDialog";
import { RUNBOOKS_KEY, useRunbook } from "./features/runbooks/store";
import { Palette } from "./features/palette/Palette";
import { SETTINGS_KEY, UPDATE_KEY } from "./features/settings/keys";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { runCurrentCommand } from "./features/form/CommandForm";
import { FormPane } from "./features/form/FormPane";
import { events, ipc } from "./lib/ipc";
import { hasPrimaryMod } from "./lib/platform";
import { useBridge } from "./lib/store";
import { applyTheme } from "./lib/theme";
import { appendOutput, contextSwitched, finishCapture } from "./features/results/capture";
import { OutputTabs } from "./features/results/OutputTabs";
import { useResults } from "./features/results/store";
import { handleRunExit } from "./features/terminal/runInTerminal";
import { terminalBus } from "./features/terminal/terminalBus";

export function App() {
  const queryClient = useQueryClient();

  useEffect(() => {
    // Capture phase, so shortcuts work even while xterm has focus.
    const onKey = (e: KeyboardEvent) => {
      if (!hasPrimaryMod(e)) return;
      if (e.key.toLowerCase() === "k" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        // The palette would open behind Settings' overlay.
        if (!useBridge.getState().settingsOpen) useBridge.getState().setPaletteOpen(true);
      } else if (e.key === "," && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        useBridge.getState().openSettings();
      } else if (e.key === "`") {
        e.preventDefault();
        useResults.getState().setTab("terminal");
        terminalBus.focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void runCurrentCommand();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  // main.tsx applied the saved theme before the first render; this keeps it in step with later saves.
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: ipc.getSettings, staleTime: Infinity });
  const theme = settings.data?.theme;
  const activeShellLabel = settings.data?.activeShellLabel;
  useEffect(() => (theme ? applyTheme(theme) : undefined), [theme]);
  useEffect(() => {
    if (activeShellLabel) useBridge.getState().setShellLabel(activeShellLabel);
  }, [activeShellLabel]);

  // Any saved runbook refreshes the list, wherever the save came from.
  useEffect(() => {
    useRunbook.getState().setOnSaved(() => void queryClient.invalidateQueries({ queryKey: RUNBOOKS_KEY }));
    return () => useRunbook.getState().setOnSaved(null);
  }, [queryClient]);

  useEffect(() => {
    const subs = [
      events.onRunOutput((p) => appendOutput(p.runId, p.data)),
      events.onRunExit((p) => {
        // Parsed first, so the Table tab and "Done" appear together.
        finishCapture(p.runId, p.code);
        handleRunExit(p.runId, p.code, p.durationMs);
        void queryClient.invalidateQueries({ queryKey: ["history"] });
        // Any run may have changed where Bridge points (az account set, pac auth select, ...).
        void queryClient.invalidateQueries({ queryKey: ["context"] });
      }),
      events.onCatalogUpdated((statuses) => {
        queryClient.setQueryData(["catalogStatus"], statuses);
        void queryClient.invalidateQueries({ queryKey: ["index"] });
      }),
      // Also fires when deleting the active context falls back to Default.
      events.onContextSwitched(() => {
        // The table showed the previous tenant's output.
        useResults.getState().clear();
        // A run still going when the context changed gets no table or rows when it ends.
        contextSwitched();
        // Kept values came from the old tenant: they must never reach a command in the new one.
        useRunbook.getState().forgetKept();
        void queryClient.invalidateQueries({ queryKey: ["context"] });
        void queryClient.invalidateQueries({ queryKey: ["activeContext"] });
      }),
      // The startup check may finish before this listens; UpdateNotice also asks for the status on mount.
      events.onUpdateAvailable((info) => queryClient.setQueryData(UPDATE_KEY, info)),
      // A later check found nothing, policy turned updates off, or the address changed: stop offering it.
      events.onUpdateCleared(() => queryClient.setQueryData(UPDATE_KEY, null)),
      events.onShellRestarting(({ label }) => useBridge.getState().setShellLabel(label)),
    ];
    return () => subs.forEach((p) => void p.then((off) => off()));
  }, [queryClient]);

  return (
    <div className="flex h-dvh flex-col bg-bg font-sans text-[13px] text-fg">
      <ContextBar />
      <PanelGroup direction="horizontal" autoSaveId="bridge.split" className="min-h-0 flex-1">
        <Panel defaultSize={50} minSize={28} className="min-w-[360px]">
          <FormPane />
        </Panel>
        <PanelResizeHandle className="w-px bg-line hover:bg-accent/60 data-[resize-handle-state=drag]:bg-accent" />
        <Panel defaultSize={50} minSize={28} className="min-w-[360px] bg-sunken">
          <OutputTabs />
        </Panel>
      </PanelGroup>
      <Palette />
      <SettingsDialog />
      <ConfirmDialog />
      <LoopConfirmDialog />
      <AddToRunbookDialog />
    </div>
  );
}
