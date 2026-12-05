import { channel } from "node:diagnostics_channel";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { registryRoute, registryUnavailable, type RegistryUnavailable } from "../../src/controller/registry-client.ts";

interface HttpEvent {
  request: { method: string; path: string };
  response?: { statusCode: number };
  error?: { name?: string; code?: string; cause?: { code?: string } };
}

/** Observe the fixture's actual fetch transport without changing its requests or deadlines. */
/** Per-connection history, so a failure shows whether it reused a pooled
 * connection and how long that connection had been idle. */
interface Connection { readonly opened: number; requests: number; settled: number | null }
interface Timing { start: number; status?: number; connection?: Connection; socketRequest?: number; socketIdleMs?: number | null; socketAgeMs?: number }
export function traceFixtureHttp(t: TestContext) {
  const pending = new WeakMap<HttpEvent["request"], Timing>(), connections = new WeakMap<object, Connection>();
  const subscriptions: (() => void)[] = [];
  const sending = channel("undici:client:sendHeaders");
  const onSend = (message: unknown) => {
    const { request, socket } = message as { request: HttpEvent["request"]; socket: object };
    const timing = pending.get(request); if (!timing || !socket) return;
    const now = performance.now();
    let connection = connections.get(socket);
    if (!connection) { connection = { opened: now, requests: 0, settled: null }; connections.set(socket, connection); }
    connection.requests += 1;
    Object.assign(timing, { connection, socketRequest: connection.requests, socketAgeMs: Math.round(now - connection.opened),
      socketIdleMs: connection.settled === null ? null : Math.round(now - connection.settled) });
  };
  sending.subscribe(onSend); subscriptions.push(() => sending.unsubscribe(onSend));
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
    if (timing.connection) timing.connection.settled = performance.now();
    if (!error && (timing.status ?? 0) < 500 && process.env.SUBSPACE_TEST_HTTP_TRACE !== "1") return;
    t.diagnostic(JSON.stringify({ fixtureHttp: t.name, method: request.method, path: registryRoute(request.path),
      elapsedMs: Math.round(performance.now() - timing.start), status: timing.status ?? null,
      error: error?.name ?? null, code: error?.cause?.code ?? error?.code ?? null,
      socketRequest: timing.socketRequest ?? null, socketAgeMs: timing.socketAgeMs ?? null, socketIdleMs: timing.socketIdleMs ?? null }));
  }
  listen("trailers", finish);
  listen("error", finish);
  subscriptions.push(recordRegistryFailures("parent", row => t.diagnostic(JSON.stringify(row))));
  t.after(() => { for (const unsubscribe of subscriptions) unsubscribe(); });
}

/** Records each collapsed registry failure in this process with its role. */
export type RegistryFailureRow = RegistryUnavailable & { registryUnavailable: string; loopStallMs: number };
/** loopStallMs is the longest event-loop stall this process had since its
 * previous HTTP response completed, including a stall still in progress when
 * the failure is reported. A stall past a server's keep-alive timeout lets the
 * client reuse a connection the server is closing. */
export function recordRegistryFailures(role: string, write: (row: RegistryFailureRow) => void) {
  const tick = 10;
  let last = performance.now(), longest = 0;
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last - tick); last = now; }, tick);
  timer.unref();
  const completed = channel("undici:request:trailers"), reset = () => { longest = 0; };
  completed.subscribe(reset);
  const listener = (message: unknown) => {
    const loopStallMs = Math.max(0, Math.round(Math.max(longest, performance.now() - last - tick)));
    write({ registryUnavailable: role, ...(message as RegistryUnavailable), loopStallMs });
  };
  registryUnavailable.subscribe(listener);
  return () => { registryUnavailable.unsubscribe(listener); completed.unsubscribe(reset); clearInterval(timer); };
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
