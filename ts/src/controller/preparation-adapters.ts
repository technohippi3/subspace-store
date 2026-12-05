import { Effect } from "effect";
import { SINGLE_USE } from "../http-client.ts";
import { readFileSync, statSync } from "node:fs";
import { ControllerError, checked, refuse } from "./errors.ts";
import { handleFact } from "./preparation-facts.ts";
import type { OrderBinding, ReleasePorts } from "./ports.ts";
import type { PreparationNative, PreparationRegistry } from "./preparation-ports.ts";
import { validP2tr, canonicalHandle } from "../recipient.ts";

function unavailable(message: string): ControllerError { return new ControllerError({ code: "unavailable", message }); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("invalid preparation adapter response", "invalid");
  return value as Record<string, unknown>;
}
export function operatorToken(path: string): string {
  const information = statSync(path);
  if (!information.isFile() || information.size < 8 || information.size > 4096 || (information.mode & 0o077) !== 0)
    refuse("unsafe operator token file", "invalid");
  const token = readFileSync(path, "utf8").trim();
  if (!/^[A-Za-z0-9._~+/=-]{8,512}$/.test(token)) refuse("invalid operator token file", "invalid");
  return token;
}
async function fetchJson(url: string, token: string | null, body?: unknown): Promise<unknown> {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(10_000), redirect: "error",
    headers: { ...SINGLE_USE, ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  return await response.json() as unknown;
}
const effect = <A>(message: string, work: () => Promise<A>) => Effect.tryPromise({ try: work,
  catch: error => unavailable(`${message}: ${error instanceof Error ? error.message.slice(0, 180) : "transport failed"}`) });
const oid = (value: unknown): value is string => typeof value === "string" && /^o[1-9][0-9]{0,15}$/.test(value);
/** Strict preparation view of the store operator API. It does not seed or mutate orders. */
export function httpPreparationRegistry(url: string, tokenPath: string): PreparationRegistry {
  let origin: URL;
  try {
    origin = new URL(url);
    if (!["http:", "https:"].includes(origin.protocol) || origin.pathname !== "/" || origin.search || origin.hash ||
        origin.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname)) throw Error();
  } catch { refuse("invalid preparation store URL", "invalid"); }
  const token = operatorToken(tokenPath), base = origin.toString().replace(/\/$/, "");
  return {
    converted: () => effect("converted order inspection unavailable", async () => {
      await fetchJson(`${base}/operator/observe`, token, {});
      const row = object(await fetchJson(`${base}/operator/orders?status=converted`, token));
      if (!Array.isArray(row.orders) || row.orders.length > 10_000 || row.orders.some(value => !oid(value))) refuse("invalid converted order response", "invalid");
      if (new Set(row.orders).size !== row.orders.length) refuse("duplicate converted order response", "invalid");
      return row.orders as string[];
    }),
    inspect: id => effect("order inspection unavailable", async () => {
      if (!oid(id)) refuse("invalid preparation order id", "invalid");
      const row = object(await fetchJson(`${base}/operator/orders/${id}`, token));
      if (row.oid !== id || typeof row.name !== "string" || !canonicalHandle(row.name) || !validP2tr(row.recipient_spk) || typeof row.status !== "string")
        refuse("invalid preparation order binding", "invalid");
      return { oid: id, name: row.name, recipient_spk: row.recipient_spk, status: row.status } as OrderBinding;
    }),
    batchable: id => effect("batch-entry inspection unavailable", async () => {
      if (!oid(id)) refuse("invalid preparation order id", "invalid");
      const row = object(await fetchJson(`${base}/operator/orders/${id}/batch-entry`, token, {}));
      if (typeof row.batch_entry !== "boolean" || typeof row.issuing_recheck !== "boolean") refuse("invalid batch-entry response", "invalid");
      return row.batch_entry;
    }),
    pending: ids => effect("registry pending response unavailable", async () => {
      if (!Array.isArray(ids) || ids.length > 10_000 || ids.some(id => !oid(id))) refuse("invalid pending order set", "invalid");
      const row = object(await fetchJson(`${base}/operator/pending`, token, { oids: [...ids] }));
      if (typeof row.acknowledged !== "boolean") refuse("invalid registry pending response", "invalid");
      return row.acknowledged;
    }),
  };
}
/** Strict transport for the pinned public subs preparation endpoints. */
export function httpPreparationNative(url: string): PreparationNative & { release: ReleasePorts } {
  let origin: URL;
  try {
    origin = new URL(url);
    if (!["http:", "https:"].includes(origin.protocol) || origin.search || origin.hash ||
        origin.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname)) throw Error();
  } catch { refuse("invalid preparation native URL", "invalid"); }
  const base = origin.toString().replace(/\/$/, ""), escaped = encodeURIComponent;
  const get = (path: string, absent = false) => effect("native preparation response unavailable", async () => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(10_000), redirect: "error", headers: SINGLE_USE });
    if (absent && response.status === 404) return null;
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    return await response.json() as unknown;
  });
  const post = (path: string, body: unknown) => effect("native preparation response unavailable", () => fetchJson(base + path, null, body));
  const handle = (space: string, label: string) => get(`/spaces/${escaped(space)}/handles/${escaped(label)}`, true);
  const park = (space: string, labels: readonly string[], parked: boolean) =>
    post(`/spaces/${escaped(space)}/park`, { handles: [...labels], parked });
  return {
    release: {
      handle: (space, label) => handle(space, label).pipe(Effect.flatMap(value => checked("read release handle", () => {
        const result = handleFact(value, space);
        if (result.name !== label) refuse("native release handle differs", "invalid");
        return result;
      }))),
      park: (space, labels) => park(space, labels, true).pipe(Effect.asVoid),
      rollback: space => post(`/spaces/${escaped(space)}/rollback-local`, {}).pipe(Effect.asVoid),
    },
    pipeline: space => get(`/spaces/${escaped(space)}/pipeline`),
    page: (space, page, filter) => get(`/spaces/${escaped(space)}/handles?filter=${filter}&page=${page}&per_page=100`),
    handle,
    sync: () => post("/registry/sync", {}),
    park,
    commit: space => post(`/spaces/${escaped(space)}/commit`, {}),
    provePush: space => post(`/spaces/${escaped(space)}/proving/push`, {}),
  };
}
/** Chain commitment fact used only as the prior-root cross-check. */
export function httpChainRoot(url: string): (space: string) => Effect.Effect<string | null, ControllerError> {
  let origin: URL;
  try { origin = new URL(url); } catch { refuse("invalid preparation chain URL", "invalid"); }
  const base = origin.toString().replace(/\/$/, "");
  return space => effect("chain commitment inspection unavailable", async () => {
    const response = await fetch(`${base}/spaces/${encodeURIComponent(space)}/commitment`, { signal: AbortSignal.timeout(10_000), redirect: "error", headers: SINGLE_USE });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const row = object(await response.json());
    if (row.root !== null && (typeof row.root !== "string" || !/^[0-9a-f]{64}$/.test(row.root))) refuse("invalid chain commitment response", "invalid");
    return row.root as string | null;
  });
}
