import { useRef, useState, type KeyboardEvent } from "react";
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
  value: string;
  describedBy: string;
  invalid: boolean;
  required: boolean;
  className: string;
  resolverId: string;
  commandId: string;
  onChange: (value: string) => void;
};

export function ResolverInput({ id, value, describedBy, invalid, required, className, resolverId, commandId, onChange }: Props) {
  const contextId = useBridge((s) => s.activeContext?.id ?? null);
  const { state, load, ensure } = useResolver(resolverId, commandId, contextId);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = `${id}-options`;
  const errorId = `${id}-load-error`;

  const options = state.status === "ready" ? filterOptions(state.options, value) : [];
  const showList = open && options.length > 0;
  const showLoading = open && state.status === "loading";
  const showEmpty = open && state.status === "ready" && state.options.length === 0;

  const show = () => {
    setOpen(true);
    ensure();
  };
  const close = () => {
    setOpen(false);
    setActive(-1);
  };
  const pick = (o: ResolverOption) => {
    onChange(o.value);
    close();
  };
  const refresh = () => {
    void load(true);
    setOpen(true);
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
    } else if (key === "Escape" && (showList || showLoading || showEmpty)) {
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
          aria-expanded={showList}
          aria-controls={showList ? listId : undefined}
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
            setActive(-1);
          }}
          onKeyDown={onKeyDown}
          className={`${className} pr-9`}
        />
        <button
          type="button"
          onClick={refresh}
          aria-label="Refresh list"
          title="Refresh list"
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded-ctl text-faint hover:text-muted"
        >
          <ArrowClockwise size={16} weight="regular" className={state.status === "loading" ? "motion-safe:animate-spin" : undefined} />
        </button>
        {(showList || showLoading || showEmpty) && (
          <div className="absolute top-full right-0 left-0 z-20 mt-1 max-h-60 overflow-y-auto rounded-ctl border border-line-strong bg-raised py-1 shadow-pop">
            {showLoading && (
              <div className="px-2.5 py-2">
                <span className="sr-only">Loading options</span>
                <div aria-hidden className="h-3 w-2/3 rounded-sm bg-line motion-safe:animate-pulse" />
              </div>
            )}
            {showEmpty && <p className="px-2.5 py-1.5 text-muted">Nothing found. Type a value.</p>}
            {showList && (
              <ul id={listId} role="listbox">
                {options.map((o, i) => (
                  <li
                    key={o.value}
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
