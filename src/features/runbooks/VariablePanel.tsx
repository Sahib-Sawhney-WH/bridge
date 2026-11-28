import { useId } from "react";
import type { ParamSchema, RunbookFile } from "../../lib/schema";
import { Field } from "../form/Field";
import { keptBy, listItems } from "./keep";
import { usedVariables } from "./placeholders";
import { useRunbook } from "./store";

/** "Used in step 2", "Used in steps 1, 3" or "Not used by any step." (ruling 5). */
function usage(rb: RunbookFile, name: string): string {
  const steps = rb.steps.flatMap((s, i) => (usedVariables(s).includes(name) || s.forEach === name ? [i + 1] : []));
  if (steps.length === 0) return "Not used by any step.";
  return steps.length === 1 ? `Used in step ${steps[0]}` : `Used in steps ${steps.join(", ")}`;
}

/** "3 items", "1 item". */
export const itemCount = (k: number) => `${k} ${k === 1 ? "item" : "items"}`;

/** One field per variable, in file order. Values stay in `useRunbook.values` and are never saved. */
export function VariablePanel({ runbook }: { runbook: RunbookFile }) {
  const values = useRunbook((s) => s.values);
  const setValue = useRunbook((s) => s.setValue);
  const entries = Object.entries(runbook.variables);
  if (entries.length === 0) return null;
  return (
    <fieldset className="grid gap-5">
      <legend className="mb-3 text-[12px] text-faint">Variables</legend>
      {entries.map(([name, def]) => {
        const value = Object.hasOwn(values, name) ? (values[name] ?? "") : "";
        const label = def.label || name;
        const by = keptBy(runbook, name);
        // A kept variable says where its value comes from; it stays editable.
        const keptHelp = by === null ? null : value === "" ? `Fills in when step ${by + 1} runs.` : `Kept from step ${by + 1}'s result.`;
        if (def.list) {
          return (
            <ListField
              key={name}
              name={name}
              label={label}
              value={value}
              help={keptHelp ?? `One item per line. ${itemCount(listItems(value).length)}. ${usage(runbook, name)}`}
              onChange={(v) => setValue(name, v)}
            />
          );
        }
        const param: ParamSchema = {
          name: `\${${name}}`,
          aliases: [],
          type: "string",
          required: true,
          help: keptHelp ?? usage(runbook, name),
        };
        if (def.secret) param.secret = true;
        if (def.resolver) param.resolver = def.resolver;
        return <Field key={name} param={param} label={label} value={value} commandId={null} onChange={(v) => setValue(name, typeof v === "string" ? v : "")} />;
      })}
    </fieldset>
  );
}

/** A list variable: one item per line. Lists are never secret. */
function ListField({ name, label, value, help, onChange }: { name: string; label: string; value: string; help: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span>
          <label htmlFor={id} className="text-fg">{label}</label>
          <span className="ml-1 text-faint" aria-hidden>*</span>
        </span>
        <code className="shrink-0 font-mono text-[12px] text-faint">{`\${${name}}`}</code>
      </div>
      <textarea
        id={id}
        value={value}
        rows={4}
        spellCheck={false}
        autoComplete="off"
        aria-required
        aria-describedby={`${id}-help`}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-ctl border border-line-strong bg-raised px-2.5 py-1.5 font-mono text-[12px] text-fg"
      />
      <p id={`${id}-help`} aria-live="polite" className="text-[12px] text-muted">{help}</p>
    </div>
  );
}
