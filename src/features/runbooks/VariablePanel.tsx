import type { ParamSchema, RunbookFile } from "../../lib/schema";
import { Field } from "../form/Field";
import { usedVariables } from "./placeholders";
import { useRunbook } from "./store";

/** "Used in step 2", "Used in steps 1, 3" or "Not used by any step." (ruling 5). */
function usage(rb: RunbookFile, name: string): string {
  const steps = rb.steps.flatMap((s, i) => (usedVariables(s).includes(name) ? [i + 1] : []));
  if (steps.length === 0) return "Not used by any step.";
  return steps.length === 1 ? `Used in step ${steps[0]}` : `Used in steps ${steps.join(", ")}`;
}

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
        const param: ParamSchema = {
          name: `\${${name}}`,
          aliases: [],
          type: "string",
          required: true,
          help: usage(runbook, name),
        };
        if (def.secret) param.secret = true;
        if (def.resolver) param.resolver = def.resolver;
        return (
          <Field
            key={name}
            param={param}
            label={def.label || name}
            value={Object.hasOwn(values, name) ? values[name] : ""}
            commandId={null}
            onChange={(v) => setValue(name, typeof v === "string" ? v : "")}
          />
        );
      })}
    </fieldset>
  );
}
