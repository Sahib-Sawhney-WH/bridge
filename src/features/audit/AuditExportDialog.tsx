import { useEffect, useId, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Export } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { AuditFormat, AuditOutcome, Cli, HistoryFilter } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { errorText } from "../settings/keys";

type DatePreset = "all" | "today" | "7d" | "30d" | "custom";

const FORMATS: { id: AuditFormat; label: string; hint: string }[] = [
  { id: "csv", label: "CSV (.csv)", hint: "Spreadsheet-ready, formulas neutralized" },
  { id: "json", label: "JSON (.json)", hint: "Structured report with export metadata" },
  { id: "jsonl", label: "JSON Lines (.jsonl)", hint: "One record per line for SIEM tools" },
];

const CLIS: Cli[] = ["az", "pac", "azd", "func", "kubectl"];
const DAY_MS = 24 * 60 * 60 * 1000;

function parseDateInput(value: string, endOfDay: boolean): number | undefined {
  if (!value) return undefined;
  const parts = value.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return undefined;
  const [y, m, d] = parts as [number, number, number];
  const dt = endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  return Number.isNaN(dt.getTime()) ? undefined : dt.getTime();
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

/** Filtered redacted history export dialog (CSV / JSON / JSONL). Mounted once in App. */
export function AuditExportDialog() {
  const open = useBridge((s) => s.auditExportOpen);
  const setOpen = useBridge((s) => s.setAuditExportOpen);

  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[8vh] left-1/2 flex max-h-[84vh] w-[min(640px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <div className="border-b border-line px-4 py-3">
            <Dialog.Title className="flex items-center gap-2 text-[14px] font-medium text-fg">
              <Export size={16} weight="regular" aria-hidden className="text-faint" />
              Export audit log
            </Dialog.Title>
            <p className="mt-1 text-[12px] text-muted">
              Exports redacted command history from this machine. Secret values are never stored or exported.
            </p>
          </div>
          {open && <Body onClose={() => setOpen(false)} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body({ onClose }: { onClose: () => void }) {
  const ids = useId();
  const [preset, setPreset] = useState<DatePreset>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [cli, setCli] = useState<string>("");
  const [contextName, setContextName] = useState<string>("");
  const [outcome, setOutcome] = useState<AuditOutcome>("all");
  const [productionOnly, setProductionOnly] = useState(false);
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [format, setFormat] = useState<AuditFormat>("csv");
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  // Capture reference time once when the dialog opens so the query key stays stable across re-renders.
  const [openedAt] = useState(() => Date.now());

  useEffect(() => {
    const trimmed = queryText.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const t = window.setTimeout(() => setDebouncedQuery(trimmed), 150);
    return () => window.clearTimeout(t);
  }, [queryText]);

  const customFromTs = preset === "custom" ? parseDateInput(customFrom, false) : undefined;
  const customToTs = preset === "custom" ? parseDateInput(customTo, true) : undefined;
  const invalidDateRange = customFromTs !== undefined && customToTs !== undefined && customFromTs > customToTs;

  const filter: HistoryFilter = useMemo(() => {
    const f: HistoryFilter = { limit: 5 };
    if (debouncedQuery) f.query = debouncedQuery;
    if (cli) f.cli = cli as Cli;
    if (contextName) f.contextName = contextName;
    if (outcome !== "all") f.outcome = outcome;
    if (productionOnly) f.productionOnly = true;
    if (preset === "today") {
      const start = new Date(openedAt);
      start.setHours(0, 0, 0, 0);
      f.fromTs = start.getTime();
    } else if (preset === "7d") {
      f.fromTs = openedAt - 7 * DAY_MS;
    } else if (preset === "30d") {
      f.fromTs = openedAt - 30 * DAY_MS;
    } else if (preset === "custom") {
      if (customFromTs !== undefined) f.fromTs = customFromTs;
      if (customToTs !== undefined) f.toTs = customToTs;
    }
    return f;
  }, [debouncedQuery, cli, contextName, outcome, productionOnly, preset, customFromTs, customToTs, openedAt]);

  const preview = useQuery({
    queryKey: ["auditPreview", filter],
    queryFn: () => ipc.queryAudit(filter),
    staleTime: 0,
    enabled: !invalidDateRange,
    placeholderData: keepPreviousData,
  });

  const total = invalidDateRange ? 0 : (preview.data?.total ?? 0);
  const entries = invalidDateRange ? [] : (preview.data?.entries ?? []);
  const contexts = preview.data?.contexts ?? [];

  const runExport = async () => {
    if (exporting || invalidDateRange || total === 0) return;
    setExporting(true);
    setMessage(null);
    try {
      const { limit: _drop, ...exportFilter } = filter;
      const result = await ipc.exportAudit(exportFilter, format);
      if (result) {
        const capNote = result.truncated && result.total
          ? ` (capped at ${result.count.toLocaleString("en-US")} of ${result.total.toLocaleString("en-US")})`
          : "";
        setMessage({
          error: false,
          text: `Exported ${result.count.toLocaleString("en-US")} ${result.count === 1 ? "entry" : "entries"} to ${result.path}${capNote}.`,
        });
      }
    } catch (err) {
      setMessage({ error: true, text: errorText(err, "Couldn't export the audit log. Try again.") });
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto p-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="grid gap-1">
            <label htmlFor={`${ids}-range`} className="text-[12px] text-muted">
              Date range
            </label>
            <select
              id={`${ids}-range`}
              value={preset}
              disabled={exporting}
              onChange={(e) => {
                setPreset(e.target.value as DatePreset);
                setMessage(null);
              }}
              className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-fg disabled:opacity-45"
            >
              <option value="all">All time</option>
              <option value="today">Today</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
              <option value="custom">Custom range</option>
            </select>
          </div>

          <div className="grid gap-1">
            <label htmlFor={`${ids}-cli`} className="text-[12px] text-muted">
              CLI
            </label>
            <select
              id={`${ids}-cli`}
              value={cli}
              disabled={exporting}
              onChange={(e) => {
                setCli(e.target.value);
                setMessage(null);
              }}
              className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-fg disabled:opacity-45"
            >
              <option value="">All CLIs</option>
              {CLIS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div className="grid gap-1">
            <label htmlFor={`${ids}-ctx`} className="text-[12px] text-muted">
              Context
            </label>
            <select
              id={`${ids}-ctx`}
              value={contextName}
              disabled={exporting}
              onChange={(e) => {
                setContextName(e.target.value);
                setMessage(null);
              }}
              className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-fg disabled:opacity-45"
            >
              <option value="">All contexts</option>
              {contexts.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          <div className="grid gap-1">
            <label htmlFor={`${ids}-outcome`} className="text-[12px] text-muted">
              Outcome
            </label>
            <select
              id={`${ids}-outcome`}
              value={outcome}
              disabled={exporting}
              onChange={(e) => {
                setOutcome(e.target.value as AuditOutcome);
                setMessage(null);
              }}
              className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-fg disabled:opacity-45"
            >
              <option value="all">All outcomes</option>
              <option value="success">Succeeded</option>
              <option value="failed">Failed</option>
              <option value="blocked">Blocked by policy</option>
            </select>
          </div>

          <div className="col-span-2 grid gap-1">
            <label htmlFor={`${ids}-search`} className="text-[12px] text-muted">
              Filter command text
            </label>
            <input
              id={`${ids}-search`}
              type="text"
              autoComplete="off"
              spellCheck={false}
              disabled={exporting}
              value={queryText}
              onChange={(e) => {
                setQueryText(e.target.value);
                setMessage(null);
              }}
              placeholder="e.g. keyvault, delete, rg-prod"
              className="rounded-ctl border border-line-strong bg-bg px-2.5 py-1.5 text-fg placeholder:text-faint disabled:opacity-45"
            />
          </div>
        </div>

        {preset === "custom" && (
          <div className="grid gap-1.5">
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1">
                <label htmlFor={`${ids}-from`} className="text-[12px] text-muted">
                  From date
                </label>
                <input
                  id={`${ids}-from`}
                  type="date"
                  disabled={exporting}
                  max={customTo || undefined}
                  value={customFrom}
                  onChange={(e) => {
                    setCustomFrom(e.target.value);
                    setMessage(null);
                  }}
                  className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-fg disabled:opacity-45"
                />
              </div>
              <div className="grid gap-1">
                <label htmlFor={`${ids}-to`} className="text-[12px] text-muted">
                  To date
                </label>
                <input
                  id={`${ids}-to`}
                  type="date"
                  disabled={exporting}
                  min={customFrom || undefined}
                  value={customTo}
                  onChange={(e) => {
                    setCustomTo(e.target.value);
                    setMessage(null);
                  }}
                  className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-fg disabled:opacity-45"
                />
              </div>
            </div>
            {invalidDateRange && (
              <p role="alert" className="text-[12px] text-danger">
                From date must be on or before To date.
              </p>
            )}
          </div>
        )}

        <label className="flex w-fit items-center gap-2 text-fg">
          <input
            type="checkbox"
            disabled={exporting}
            checked={productionOnly}
            onChange={(e) => {
              setProductionOnly(e.target.checked);
              setMessage(null);
            }}
            className="accent-accent"
          />
          Production contexts only
        </label>

        <fieldset className="grid gap-2">
          <legend className="mb-1 text-[12px] text-muted">Format</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {FORMATS.map((f) => (
              <label
                key={f.id}
                className={`flex cursor-pointer flex-col gap-0.5 rounded-ctl border px-2.5 py-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
                  format === f.id ? "border-accent bg-bg" : "border-line-strong"
                }`}
              >
                <span className="flex items-center gap-1.5 text-fg">
                  <input
                    type="radio"
                    name={`${ids}-format`}
                    checked={format === f.id}
                    disabled={exporting}
                    onChange={() => {
                      setFormat(f.id);
                      setMessage(null);
                    }}
                    className="accent-accent"
                  />
                  {f.label}
                </span>
                <span className="text-[11px] text-muted">{f.hint}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="grid gap-1.5">
          <div className="flex items-baseline justify-between text-[12px]">
            <span className="text-muted">Preview</span>
            <span aria-live="polite" className="text-faint">
              {preview.isLoading
                ? "Counting…"
                : `${total.toLocaleString("en-US")} matching ${total === 1 ? "entry" : "entries"}`}
            </span>
          </div>
          {preview.isError ? (
            <p role="alert" className="text-[12px] text-danger">
              {errorText(preview.error, "Couldn't read history.")}
            </p>
          ) : entries.length === 0 ? (
            <p className="rounded-ctl border border-line bg-sunken px-3 py-4 text-center text-[12px] text-muted">
              No matching history entries.
            </p>
          ) : (
            <ul aria-label="Matching audit entries" className="grid gap-1 rounded-ctl border border-line bg-sunken p-2">
              {entries.map((entry) => {
                const ctx = typeof entry.context.contextName === "string" ? entry.context.contextName : null;
                const cmdLine = entry.argv.join(" ");
                return (
                  <li key={entry.id} className="flex items-baseline gap-2 rounded-ctl px-2 py-1 text-[12px]">
                    <code title={cmdLine} className="min-w-0 flex-1 truncate font-mono text-fg">
                      {cmdLine}
                    </code>
                    {ctx && <span className="shrink-0 text-faint">{ctx}</span>}
                    {entry.policyBlocked ? (
                      <span className="shrink-0 text-danger">blocked</span>
                    ) : entry.exitCode === 0 ? (
                      <span className="shrink-0 text-faint">{formatTime(entry.ts)}</span>
                    ) : (
                      <span className="shrink-0 text-danger">exit {entry.exitCode ?? "?"}</span>
                    )}
                  </li>
                );
              })}
              {total > entries.length && (
                <li className="px-2 pt-1 text-[11px] text-faint">
                  Showing latest {entries.length} of {total.toLocaleString("en-US")} matching entries.
                </li>
              )}
            </ul>
          )}
        </div>

        <p
          role={message?.error ? "alert" : "status"}
          aria-live={message?.error ? undefined : "polite"}
          className={`text-[12px] empty:hidden ${message?.error ? "text-danger" : "text-fg"}`}
        >
          {message?.text ?? ""}
        </p>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <button type="button" onClick={onClose} className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">
          Close
        </button>
        <button
          type="button"
          disabled={exporting || invalidDateRange || total === 0 || preview.isLoading}
          onClick={() => void runExport()}
          className="rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
        >
          {exporting ? "Exporting…" : "Export…"}
        </button>
      </div>
    </>
  );
}
