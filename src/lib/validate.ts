import type { FormValues } from "./argv";
import { friendlyLabel } from "./labels";
import type { CommandSchema } from "./schema";

export type FieldErrors = Record<string, string>;

export function validate(schema: CommandSchema, values: FormValues): FieldErrors {
  const errors: FieldErrors = {};
  for (const p of schema.params) {
    if (p.type === "bool") continue;
    const raw = values[p.name];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") {
      if (p.required) errors[p.name] = `Enter a value for ${friendlyLabel(p.name)}.`;
      continue;
    }
    if (p.type === "int" && !/^-?\d+$/.test(text)) errors[p.name] = "Enter a whole number.";
    if (p.type === "json") {
      try {
        JSON.parse(text);
      } catch {
        errors[p.name] = "Enter valid JSON.";
      }
    }
    // az matches choices case-insensitively, so Bridge does too.
    if (p.type === "enum" && p.choices?.length && !p.choices.some((c) => c.toLowerCase() === text.toLowerCase())) {
      errors[p.name] = `Pick one of: ${p.choices.join(", ")}.`;
    }
  }
  return errors;
}

export function firstError(schema: CommandSchema, errors: FieldErrors): string | null {
  const p = schema.params.find((param) => errors[param.name]);
  return p ? `${friendlyLabel(p.name)}: ${errors[p.name]}` : null;
}
