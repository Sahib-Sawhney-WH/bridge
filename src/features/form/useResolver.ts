import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import type { ResolverOption } from "../../lib/schema";
import { useBridge } from "../../lib/store";

export type ResolverState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; options: ResolverOption[] }
  | { status: "error"; error: string };

const activeContextId = () => useBridge.getState().activeContext?.id ?? null;

/** One field's options. Nothing loads until `ensure` (focus, open) or `load` (refresh, retry) is called. */
export function useResolver(resolverId: string, commandId: string | null, contextId: string | null) {
  const [state, setState] = useState<ResolverState>({ status: "idle" });
  // Mirrors state.status synchronously, so a focus right after a refresh doesn't load twice.
  const status = useRef<ResolverState["status"]>("idle");
  const request = useRef(0);
  const update = useCallback((next: ResolverState) => {
    status.current = next.status;
    setState(next);
  }, []);

  // Another list, or another context, makes what was loaded stale. A late answer is ignored.
  useEffect(() => {
    request.current += 1;
    update({ status: "idle" });
  }, [resolverId, commandId, contextId, update]);

  const load = useCallback(
    async (fresh: boolean) => {
      const mine = ++request.current;
      // The backend answers for whichever context was active when it ran. If the context
      // switched while this was in flight, the answer belongs to the old one: drop it, so the
      // next open loads again. Read from the store, not props, so a switch that lands before
      // React re-renders is still caught.
      const context = activeContextId();
      const stale = () => mine !== request.current || context !== activeContextId();
      update({ status: "loading" });
      try {
        const result = await ipc.resolve(resolverId, commandId, fresh);
        if (stale()) return;
        update(result.error ? { status: "error", error: result.error } : { status: "ready", options: result.options });
      } catch (err) {
        if (stale()) return;
        update({ status: "error", error: err instanceof Error ? err.message : String(err) });
      }
    },
    [resolverId, commandId, update],
  );

  /** Loads once per list and context. A failed load waits for Retry rather than re-running on every focus. */
  const ensure = useCallback(() => {
    if (status.current === "idle") void load(false);
  }, [load]);

  return { state, load, ensure };
}
