import { channel } from "node:diagnostics_channel";
import type { TestContext } from "node:test";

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
  t.after(() => { for (const unsubscribe of subscriptions) unsubscribe(); });
}
