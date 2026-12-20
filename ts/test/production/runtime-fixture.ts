import { createServer } from "node:net";
import { once } from "node:events";
import { SINGLE_USE } from "../../src/http-client.ts";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { nodeFixture } from "./core-fixture.ts";
import { refundPolicy } from "./application-fixture.ts";
import type { RuntimeConfig } from "../../src/runtime/config.ts";

// Keep each loopback reservation until the other two have been allocated.
// Closing one at a time lets the OS immediately recycle a port in this config.
async function listenerPorts() {
  const servers = [createServer(), createServer(), createServer()];
  const ports: number[] = [];
  try {
    for (const server of servers) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("missing port");
      ports.push(address.port);
    }
    return { buyer:ports[0]!, operator:ports[1]!, subs:ports[2]! };
  } finally {
    for (const server of servers) if (server.listening)
      await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
export async function runtimeFixture(t: TestContext) {
  const f = await nodeFixture(t), operator = randomUUID(), subs = randomUUID();
  const journalDirectory = join(f.root, "journal"); mkdirSync(journalDirectory);
  const config: RuntimeConfig = { version: 1, network: "regtest", database: join(f.root, "store.db"), journalDirectory,
    listen: await listenerPorts(),
    core: { ...f.config, wallet: "merchant" }, credentials: { operator: join(f.root, "operator"), subs: join(f.root, "subs") },
    riskBudgetSats: 1_000_000, refundPolicy, merchantDestinations: [], pollMilliseconds: 100 };
  writeFileSync(config.credentials.operator, operator, { mode: 0o600 }); writeFileSync(config.credentials.subs, subs, { mode: 0o600 });
  const api = async (url: string, path: string, token?: string, value?: unknown) => {
    const response = await fetch(url + path, { method: value === undefined ? "GET" : "POST",
      headers: token ? { ...SINGLE_USE, Authorization: `Bearer ${token}` } : SINGLE_USE, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { status: response.status, value: await response.json() as { [key: string]: unknown } };
  };
  return { ...f, config, operator, subs, api };
}
export async function until(work: () => Promise<void>) {
  const end = Date.now() + 10_000;
  for (;;) { try { await work(); return; } catch (e) { if (Date.now() > end) throw e; await new Promise(resolve => setTimeout(resolve, 25)); } }
}
