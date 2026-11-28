import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowClockwise } from "@phosphor-icons/react";
import type { ResolverOption } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { useResolver } from "./useResolver";

/** `data-bridge-autofocus`: set by the form on the field it focuses after a command is picked.
 *  That focus must not load a list (the spec: never on command selection). */
export const AUTOFOCUS_FLAG = "bridgeAutofocus";

/** Options whose value or label contains `text`, ignoring case. Empty text keeps them all. */
export function filterOptions(options: ResolverOption[], text: string): ResolverOption[] {
  const q = text.trim().toLowerCase();
  if (!q) return options;
  return options.filter((o) => o.value.toLowerCase().includes(q) || (o.label ?? "").toLowerCase().includes(q));
}

type Props = {
  id: string;
  /** The field's friendly label, used to name the refresh button. */
  label: string;
  value: string;
  describedBy: string;
  invalid: boolean;
  required: boolean;
  className: string;
  resolverId: string;
  /** Null for a field with no command, such as a runbook variable. */
  commandId: string | null;
  onChange: (value: string) => void;
};

export function ResolverInput({ id, label, value, describedBy, invalid, required, className, resolverId, commandId, onChange }: Props) {
  const contextId = useBridge((s) => s.activeContext?.id ?? null);
  const { state, load, ensure } = useResolver(resolverId, commandId, contextId);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // Filter only by what you typed since the list opened. A pre-filled or picked value is not a
  // search: opening the field must still list every option.
  const [typed, setTyped] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = `${id}-options`;
  const popupId = `${id}-popup`;
  const errorId = `${id}-load-error`;

  useEffect(() => {
    if (open && active >= 0) {
      listRef.current?.querySelector(`#${CSS.escape(`${id}-option-${active}`)}`)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [open, active, id]);

  const options = state.status === "ready" ? (typed ? filterOptions(state.options, value) : state.options) : [];
  const showList = open && options.length > 0;
  const showLoading = open && state.status === "loading";
  const showEmpty = open && state.status === "ready" && state.options.length === 0;
  const popupVisible = showList || showLoading || showEmpty;
  // Announced politely. Not role="status": the status strip owns that role.
  const announcement = showLoading
    ? "Loading options"
    : showEmpty
      ? "Nothing found. Type a value."
      : state.status === "error"
        ? `Couldn't load: ${state.error}`
        : "";

  const show = () => {
    setOpen(true);
    setTyped(false);
    ensure();
  };
  const close = () => {
    setOpen(false);
    setActive(-1);
  };
  const pick = (o: ResolverOption) => {
    onChange(o.value);
    setTyped(false);
    close();
  };
  const refresh = () => {
    void load(true);
    setOpen(true);
    setTyped(false);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Ctrl+Enter runs the form and Ctrl+K opens the palette; never swallow them.
    if (e.ctrlKey || e.metaKey) return;
    const key = e.key;
    if (key === "ArrowDown" || key === "ArrowUp") {
      e.preventDefault();
      if (!showList) {
        show();
        return;
      }
      const n = options.length;
      setActive((a) => (key === "ArrowDown" ? (a + 1) % n : a <= 0 ? n - 1 : a - 1));
    } else if (key === "Enter" && showList && active >= 0) {
      const o = options[active];
      if (o) {
        e.preventDefault();
        pick(o);
      }
    } else if (key === "Escape" && popupVisible) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  return (
    <div className="grid gap-1.5">
      <div className="relative">
        <input
          ref={inputRef}
          id={id}
          value={value}
          role="combobox"
          aria-expanded={popupVisible}
          aria-controls={showList ? listId : popupVisible ? popupId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={showList && active >= 0 ? `${id}-option-${active}` : undefined}
          aria-busy={state.status === "loading" || undefined}
          aria-describedby={state.status === "error" ? `${describedBy} ${errorId}` : describedBy}
          aria-invalid={invalid}
          aria-required={required}
          autoComplete="off"
          spellCheck={false}
          onFocus={(e) => {
            const el = e.currentTarget;
            if (el.dataset[AUTOFOCUS_FLAG]) {
              delete el.dataset[AUTOFOCUS_FLAG];
              return;
            }
            show();
          }}
          onClick={show}
          onBlur={(e) => {
            delete e.currentTarget.dataset[AUTOFOCUS_FLAG];
            close();
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(true);
            setTyped(true);
            setActive(-1);
            ensure();
          }}
          onKeyDown={onKeyDown}
          className={`${className} pr-9`}
        />
        <button
          type="button"
          disabled={state.status === "loading"}
          onClick={refresh}
          aria-label={`Refresh ${label} list`}
          title={`Refresh ${label} list`}
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded-ctl text-faint hover:text-muted disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ArrowClockwise size={16} weight="regular" className={state.status === "loading" ? "motion-safe:animate-spin" : undefined} />
        </button>
        {popupVisible && (
          <div id={popupId} className="absolute top-full right-0 left-0 z-20 mt-1 max-h-60 overflow-y-auto rounded-ctl border border-line-strong bg-raised py-1 shadow-pop">
            {showLoading && (
              <div aria-hidden className="px-2.5 py-2">
                <div className="h-3 w-2/3 rounded-sm bg-line motion-safe:animate-pulse" />
              </div>
            )}
            {/* aria-hidden: the live region below says this; screen readers shouldn't hear it twice. */}
            {showEmpty && <p aria-hidden className="px-2.5 py-1.5 text-muted">Nothing found. Type a value.</p>}
            {showList && (
              <ul id={listId} ref={listRef} role="listbox">
                {options.map((o, i) => (
                  <li
                    key={`${o.value}\0${i}`}
                    id={`${id}-option-${i}`}
                    role="option"
                    aria-selected={i === active}
                    // Keeps focus in the input, so blur doesn't close the list before the click lands.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(o)}
                    className={`flex cursor-pointer items-baseline justify-between gap-3 px-2.5 py-1.5 ${i === active ? "bg-line" : "hover:bg-line"}`}
                  >
                    <span className="min-w-0 truncate text-fg">{o.label ?? o.value}</span>
                    {o.label && <code className="shrink-0 truncate font-mono text-[12px] text-muted">{o.value}</code>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {/* Always mounted so screen readers pick up each change (WCAG 4.1.3). */}
      <p aria-live="polite" className="sr-only">{announcement}</p>
      {state.status === "error" && (
        <p id={errorId} className="flex items-baseline gap-2 text-[12px] text-danger">
          <span className="min-w-0">Couldn't load: {state.error}</span>
          <button type="button" onClick={refresh} className="shrink-0 text-accent-fg hover:underline">
            Retry
          </button>
        </p>
      )}
    </div>
  );
}
