import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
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
    let disposed = false;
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
    term.open(el);
    fit.fit();
    terminalBus.attach(term);

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const key = e.key.toLowerCase();
      if (isMac()) {
        // Cmd+C copies a selection (leaving Ctrl+C for SIGINT); Cmd+V pastes.
        if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && key === "c" && term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
          return false;
        }
        if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && key === "v") {
          void navigator.clipboard.readText().then((t) => terminalBus.input(t), () => {});
          return false;
        }
      } else {
        if (e.ctrlKey && e.shiftKey && key === "c") {
          if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
          return false;
        }
        if (e.ctrlKey && e.shiftKey && key === "v") {
          void navigator.clipboard.readText().then((t) => terminalBus.input(t), () => {});
          return false;
        }
      }
      // App-level shortcuts (Cmd/Ctrl+K, Enter, backtick, comma) are handled in App.
      if (hasPrimaryMod(e) && !e.shiftKey && (key === "k" || e.key === "Enter" || e.key === "`" || e.key === ",")) return false;
      return true;
    });
    const restarter = createShellRestarter({
      start: () => {
        void ipc.shellStart(term.cols, term.rows).catch((err) => {
          restarter.onStartFailed();
          if (!disposed) term.write(`\r\n${String(err)}\r\n`);
        });
      },
      write: (t) => {
        if (!disposed) term.write(t);
      },
      shellName: () => useBridge.getState().shellLabel,
    });
    const onData = term.onData((d) => {
      // A running command gets every keystroke; otherwise a stopped shell may claim Enter.
      if (useBridge.getState().run?.status !== "running" && restarter.onInput(d)) return;
      terminalBus.input(d);
    });

    const ro = new ResizeObserver(() => {
      if (disposed || el.clientWidth === 0 || el.clientHeight === 0) return;
      fit.fit();
      terminalBus.resized(term.cols, term.rows);
    });
    ro.observe(el);

    const sub = (p: Promise<() => void>) =>
      p.then(
        (off) => {
          if (disposed) off();
          return off;
        },
        () => () => {},
      );
    const subs = [
      sub(events.onShellOutput((p) => { if (!disposed) term.write(p.data); })),
      sub(events.onRunOutput((p) => { if (!disposed) term.write(p.data); })),
      sub(events.onShellExit(() => { if (!disposed) restarter.onExit(); })),
      // The backend stops the shell right after these events; the restarter brings it back
      // without counting the expected exit as a crash.
      sub(
        events.onContextSwitched((c) => {
          if (disposed) return;
          term.write(`\r\n\x1b[2mSwitched to ${c.name}. Restarting ${useBridge.getState().shellLabel}…\x1b[0m\r\n`);
          restarter.expectExit();
        }),
      ),
      sub(
        events.onShellRestarting(({ label }) => {
          if (disposed) return;
          term.write(`\r\n\x1b[2mSwitching shell to ${label}…\x1b[0m\r\n`);
          restarter.expectExit();
        }),
      ),
    ];
    // Recolour from the tokens when the theme flips (the new data-theme is already applied).
    const offTheme = onThemeChange(() => {
      if (!disposed) term.options.theme = xtermTheme(cssVar);
    });
    void ipc.shellStart(term.cols, term.rows).catch((err) => {
      restarter.onStartFailed();
      if (!disposed) term.write(`\r\n${String(err)}\r\n`);
    });

    return () => {
      disposed = true;
      ro.disconnect();
      onData.dispose();
      offTheme();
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
