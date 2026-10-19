import type { Risk } from "../../lib/schema";

/** Nothing for low risk; amber for medium, red for high. Text, not colour alone, carries the meaning. */
export function RiskTag({ risk }: { risk: Risk }) {
  if (risk === "low") return null;
  return (
    <span className={`shrink-0 font-sans text-[12px] ${risk === "high" ? "text-danger" : "text-warn"}`}>
      {risk === "high" ? "High risk" : "Medium risk"}
    </span>
  );
}
