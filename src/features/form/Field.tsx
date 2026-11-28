import { useId, useState } from "react";
import { Eye, EyeSlash } from "@phosphor-icons/react";
import type { FormValue } from "../../lib/argv";
import { friendlyLabel } from "../../lib/labels";
import type { ParamSchema } from "../../lib/schema";
import { ResolverInput } from "./ResolverInput";

type Props = {
  param: ParamSchema;
  value: FormValue | undefined;
  error?: string;
  /** Overrides the label derived from the flag name, e.g. a runbook variable's own label. */
  label?: string;
  /** The form's command, or null for a field with no command (a runbook variable).
   *  A resolver-backed field loads its list only when this is given. */
  commandId?: string | null;
  onChange: (v: FormValue) => void;
};

const inputClass =
  "w-full rounded-ctl border bg-raised px-2.5 py-1.5 text-fg placeholder:text-faint";

export function Field({ param, value, error, label: labelOverride, commandId, onChange }: Props) {
  const id = useId();
  const [reveal, setReveal] = useState(false);
  const label = labelOverride ?? friendlyLabel(param.name);
  const describedBy = `${id}-help${error ? ` ${id}-error` : ""}`;
  const border = error ? "border-danger" : "border-line-strong";
  const text = typeof value === "string" ? value : "";

  let control: React.ReactNode;
  if (param.type === "bool") {
    const on = value === true;
    control = (
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={on}
        aria-describedby={describedBy}
        onClick={() => onChange(!on)}
        className={`relative h-5 w-9 rounded-full border ${on ? "border-accent bg-accent" : "border-line-strong bg-raised"}`}
      >
        <span className={`absolute top-0.5 left-0 h-3.5 w-3.5 rounded-full transition-transform motion-reduce:transition-none ${on ? "translate-x-[18px] bg-on-accent" : "translate-x-0.5 bg-faint"}`} />
      </button>
    );
  } else if (param.type === "enum" && param.choices?.length) {
    const matchedChoice = param.choices.find((c) => c.toLowerCase() === text.toLowerCase()) ?? text;
    control = (
      <select
        id={id}
        value={matchedChoice}
        aria-describedby={describedBy}
        aria-invalid={!!error}
        aria-required={param.required || undefined}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputClass} ${border}`}
      >
        <option value="">Not set</option>
        {param.choices.map((c) => (
          <option key={c} value={c}>{c}</option>
        ))}
      </select>
    );
  } else if (param.type === "json") {
    control = (
      <textarea
        id={id}
        value={text}
        rows={4}
        spellCheck={false}
        aria-describedby={describedBy}
        aria-invalid={!!error}
        aria-required={param.required || undefined}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputClass} ${border} font-mono text-[12px]`}
      />
    );
  } else if (param.resolver && param.type === "string" && !param.secret && commandId !== undefined) {
    control = (
      <ResolverInput
        id={id}
        label={label}
        value={text}
        describedBy={describedBy}
        invalid={!!error}
        required={param.required}
        className={`${inputClass} ${border}`}
        resolverId={param.resolver}
        commandId={commandId}
        onChange={onChange}
      />
    );
  } else {
    control = (
      <div className="relative">
        <input
          id={id}
          value={text}
          type={param.secret && !reveal ? "password" : "text"}
          inputMode={param.type === "int" ? "numeric" : undefined}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy}
          aria-invalid={!!error}
          aria-required={param.required}
          placeholder={param.type === "list" ? "Separate values with spaces" : undefined}
          onChange={(e) => onChange(e.target.value)}
          className={`${inputClass} ${border} ${param.secret ? "pr-9 font-mono" : ""}`}
        />
        {param.secret && (
          <button
            type="button"
            onClick={() => setReveal((r) => !r)}
            aria-label={reveal ? `Hide ${label}` : `Show ${label}`}
            className="absolute top-1/2 right-2 -translate-y-1/2 text-faint hover:text-muted"
          >
            {reveal ? <EyeSlash size={16} weight="regular" /> : <Eye size={16} weight="regular" />}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        {/* The asterisk sits outside <label> so the accessible name stays exactly the label;
            required-ness is announced by aria-required on the control. */}
        <span>
          <label htmlFor={id} className="text-fg">{label}</label>
          {param.required && <span className="ml-1 text-faint" aria-hidden>*</span>}
        </span>
        <code className="shrink-0 font-mono text-[12px] text-faint">{param.name}</code>
      </div>
      {control}
      <p id={`${id}-help`} className="line-clamp-2 text-[12px] text-muted">{param.help}</p>
      {error && <p id={`${id}-error`} className="text-[12px] text-danger">{error}</p>}
    </div>
  );
}
