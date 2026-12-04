import { channel } from "node:diagnostics_channel";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { registryUnavailable, type RegistryUnavailable } from "../../src/controller/registry-client.ts";

interface HttpEvent {
  request: { method: string; path: string };
  response?: { statusCode: number };
  error?: { name?: string; code?: string; cause?: { code?: string } };
}

/** Observe the fixture's actual fetch transport without changing its requests or deadlines. */
export function traceFixtureHttp(t: TestContext) {
  const pending = new WeakMap<HttpEvent["request"], { start: number; status?: number }>();
  const subscriptions: (() => void)[] = [];
  function listen(name: string, handler: (event: HttpEvent) => void) {
    const events = channel("undici:request:" + name);
    const listener = (event: unknown) => handler(event as HttpEvent);
    events.subscribe(listener);
    subscriptions.push(() => events.unsubscribe(listener));
  }
  listen("create", ({ request }) => pending.set(request, { start: performance.now() }));
  listen("headers", ({ request, response }) => {
    const timing = pending.get(request);
    if (timing && response) timing.status = response.statusCode;
  });
  function finish({ request, error }: HttpEvent) {
    const timing = pending.get(request);
    if (!timing) return;
    pending.delete(request);
    if (!error && (timing.status ?? 0) < 500 && process.env.SUBSPACE_TEST_HTTP_TRACE !== "1") return;
    t.diagnostic(JSON.stringify({ fixtureHttp: t.name, method: request.method, path: request.path.split("?")[0],
      elapsedMs: Math.round(performance.now() - timing.start), status: timing.status ?? null,
      error: error?.name ?? null, code: error?.cause?.code ?? error?.code ?? null }));
  }
  listen("trailers", finish);
  listen("error", finish);
  subscriptions.push(recordRegistryFailures("parent", row => t.diagnostic(JSON.stringify(row))));
  t.after(() => { for (const unsubscribe of subscriptions) unsubscribe(); });
}

/** Records each collapsed registry failure in this process with its role. */
export type RegistryFailureRow = RegistryUnavailable & { registryUnavailable: string; loopStallMs: number };
/** loopStallMs is this process's longest event-loop stall since its previous
 * HTTP response completed. A stall past a server's keep-alive timeout lets the
 * client reuse a connection the server is closing. */
export function recordRegistryFailures(role: string, write: (row: RegistryFailureRow) => void) {
  const delay = monitorEventLoopDelay({ resolution: 10 }); delay.enable();
  const completed = channel("undici:request:trailers"), reset = () => delay.reset();
  completed.subscribe(reset);
  const listener = (message: unknown) => {
    const loopStallMs = Number.isFinite(delay.max) ? Math.round(delay.max / 1e6) : 0;
    write({ registryUnavailable: role, ...(message as RegistryUnavailable), loopStallMs });
  };
  registryUnavailable.subscribe(listener);
  return () => { registryUnavailable.unsubscribe(listener); completed.unsubscribe(reset); delay.disable(); };
}
/** A child controller process appends its records to this file, keeping stdout machine-readable. */
export const REGISTRY_TRACE_FILE = "SUBSPACE_REGISTRY_TRACE_FILE";
export function recordChildRegistryFailures(role: string) {
  const file = process.env[REGISTRY_TRACE_FILE];
  if (file) recordRegistryFailures(role, row => appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 }));
}
/** Reports the records a child wrote, if any, as diagnostics of the parent test. */
export function reportChildRegistryFailures(t: TestContext, file: string) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) t.diagnostic(line);
}
