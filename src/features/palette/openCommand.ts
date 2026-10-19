import type { QueryClient } from "@tanstack/react-query";
import { argvToValues } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";

/** Load a command's full schema and put it in the form. History re-runs pass the old argv; nothing runs. */
export async function openCommand(queryClient: QueryClient, id: string, argv?: string[]): Promise<void> {
  const schema = await queryClient.fetchQuery({
    queryKey: ["command", id],
    queryFn: () => ipc.getCommand(id),
    staleTime: Infinity,
  });
  useBridge.getState().selectCommand(schema, argv ? argvToValues(schema, argv) : undefined);
}
