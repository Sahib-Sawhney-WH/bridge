import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { events, ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { createShellRestarter } from "./shellRestart";
import { StatusStrip } from "./StatusStrip";
import { terminalBus } from "./terminalBus";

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
      theme: {
        background: cssVar("--bg-sunken"),
        foreground: cssVar("--text"),
        cursor: cssVar("--accent"),
        cursorAccent: cssVar("--bg-sunken"),
        selectionBackground: cssVar("--selection"),
        black: cssVar("--ansi-black"), brightBlack: cssVar("--ansi-bright-black"),
        red: cssVar("--ansi-red"), brightRed: cssVar("--ansi-bright-red"),
        green: cssVar("--ansi-green"), brightGreen: cssVar("--ansi-bright-green"),
        yellow: cssVar("--ansi-yellow"), brightYellow: cssVar("--ansi-bright-yellow"),
        blue: cssVar("--ansi-blue"), brightBlue: cssVar("--ansi-bright-blue"),
        magenta: cssVar("--ansi-magenta"), brightMagenta: cssVar("--ansi-bright-magenta"),
        cyan: cssVar("--ansi-cyan"), brightCyan: cssVar("--ansi-bright-cyan"),
        white: cssVar("--ansi-white"), brightWhite: cssVar("--ansi-bright-white"),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();
    terminalBus.attach(term);

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") {
        if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "v") {
        void navigator.clipboard.readText().then((t) => terminalBus.input(t));
        return false;
      }
      // App-level shortcuts (Ctrl+K, Ctrl+Enter, Ctrl+backtick) are handled in App.
      if (e.ctrlKey && !e.shiftKey && ["k", "Enter", "`"].includes(e.key)) return false;
      return true;
    });
    const startShell = () => void ipc.shellStart(term.cols, term.rows).catch((err) => term.write(`\r\n${String(err)}\r\n`));
    const restarter = createShellRestarter({ start: startShell, write: (t) => term.write(t) });
    const onData = term.onData((d) => {
      // A running command gets every keystroke; otherwise a stopped PowerShell may claim Enter.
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
      // The backend stops PowerShell right after this event; the restarter brings it back with the
      // new context, without counting it as a crash.
      events.onContextSwitched((c) => {
        term.write(`\r\n\x1b[2mSwitched to ${c.name}. Restarting PowerShell…\x1b[0m\r\n`);
        restarter.expectExit();
      }),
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
      <StatusStrip />
      <div ref={host} className="min-h-0 flex-1 px-3 py-2" />
    </section>
  );
}
