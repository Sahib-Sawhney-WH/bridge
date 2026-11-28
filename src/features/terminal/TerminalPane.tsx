import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { events, ipc } from "../../lib/ipc";
import { hasPrimaryMod, isMac } from "../../lib/platform";
import { useBridge } from "../../lib/store";
import { createShellRestarter } from "./shellRestart";
import { terminalBus } from "./terminalBus";
import { xtermTheme } from "./xtermTheme";
import { onThemeChange } from "../../lib/theme";

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function TerminalPane() {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      fontFamily: '"Geist Mono Variable", "Cascadia Mono", Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      scrollback: 10_000,
      theme: xtermTheme(cssVar),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();
    terminalBus.attach(term);

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const key = e.key.toLowerCase();
      if (isMac()) {
        // Cmd+C copies a selection (leaving Ctrl+C for SIGINT); Cmd+V pastes.
        if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && key === "c" && term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection());
          return false;
        }
        if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && key === "v") {
          void navigator.clipboard.readText().then((t) => terminalBus.input(t));
          return false;
        }
      } else {
        if (e.ctrlKey && e.shiftKey && key === "c") {
          if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection());
          return false;
        }
        if (e.ctrlKey && e.shiftKey && key === "v") {
          void navigator.clipboard.readText().then((t) => terminalBus.input(t));
          return false;
        }
      }
      // App-level shortcuts (Cmd/Ctrl+K, Enter, backtick, comma) are handled in App.
      if (hasPrimaryMod(e) && !e.shiftKey && ["k", "Enter", "`", ","].includes(e.key)) return false;
      return true;
    });
    const startShell = () => void ipc.shellStart(term.cols, term.rows).catch((err) => term.write(`\r\n${String(err)}\r\n`));
    const restarter = createShellRestarter({
      start: startShell,
      write: (t) => term.write(t),
      shellName: () => useBridge.getState().shellLabel,
    });
    const onData = term.onData((d) => {
      // A running command gets every keystroke; otherwise a stopped shell may claim Enter.
      if (useBridge.getState().run?.status !== "running" && restarter.onInput(d)) return;
      terminalBus.input(d);
    });

    const ro = new ResizeObserver(() => {
      fit.fit();
      terminalBus.resized(term.cols, term.rows);
    });
    ro.observe(el);

    const subs = [
      events.onShellOutput((p) => term.write(p.data)),
      events.onRunOutput((p) => term.write(p.data)),
      events.onShellExit(() => restarter.onExit()),
      // The backend stops the shell right after these events; the restarter brings it back
      // without counting the expected exit as a crash.
      events.onContextSwitched((c) => {
        term.write(`\r\n\x1b[2mSwitched to ${c.name}. Restarting ${useBridge.getState().shellLabel}…\x1b[0m\r\n`);
        restarter.expectExit();
      }),
      events.onShellRestarting(({ label }) => {
        term.write(`\r\n\x1b[2mSwitching shell to ${label}…\x1b[0m\r\n`);
        restarter.expectExit();
      }),
      // Recolour from the tokens when the theme flips (the new data-theme is already applied).
      Promise.resolve(onThemeChange(() => { term.options.theme = xtermTheme(cssVar); })),
    ];
    startShell();

    return () => {
      ro.disconnect();
      onData.dispose();
      subs.forEach((p) => void p.then((off) => off()));
      terminalBus.detach();
      term.dispose();
    };
  }, []);

  return (
    <section aria-label="Terminal" className="flex h-full flex-col bg-sunken">
      <div ref={host} className="min-h-0 flex-1 px-3 py-2" />
    </section>
  );
}
