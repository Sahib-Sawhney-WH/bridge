import type { QueryClient } from "@tanstack/react-query";
import { argvToValues, canShowTable, type FormValues, requestsJson } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { useRunbook } from "../runbooks/store";

let seq = 0;

/** Load a command's full schema and put it in the form. History re-runs pass the old argv; AI suggestions pass prefill values; nothing runs. */
export async function openCommand(
  queryClient: QueryClient,
  id: string,
  argv?: string[],
  prefill?: FormValues,
): Promise<void> {
  const mine = ++seq;
  const schema = await queryClient.fetchQuery({
    queryKey: ["command", id],
    queryFn: () => ipc.getCommand(id),
    staleTime: Infinity,
  });
  if (mine !== seq) return;
  const asTable = !!argv && requestsJson(argv) && canShowTable(schema);
  // If a runbook was open, close it so the newly selected command form is immediately visible.
  if (useRunbook.getState().open !== null) useRunbook.getState().closeRunbook();
  useBridge.getState().selectCommand(schema, argv ? argvToValues(schema, argv) : undefined, { asTable, prefill });
}
