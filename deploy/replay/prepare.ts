// Copied into the temporary ts/ root during O149 replay preparation.
import { createECDH, createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const { decode, encode } = (await import(new URL("./src/application/records.ts", import.meta.url).href)) as {
  decode: (rows: unknown[], riskBudgetSats: number, refundConfig: unknown) => any;
  encode: (state: any) => any[];
};
const { grant, refresh, release } = (await import(new URL("./src/application/sales.ts", import.meta.url).href)) as {
  grant: (state: any, order: any) => void;
  refresh: (state: any, now: number, obs: unknown) => void;
  release: (order: any) => void;
};
const { createRequested } = (await import(new URL("./src/application/seller-records.ts", import.meta.url).href)) as {
  createRequested: (state: any, req: { handle: string; script: string }, tokenHash: string, now: number) => any;
};
const { configuration } = (await import(new URL("./src/refunds/book.ts", import.meta.url).href)) as {
  configuration: (opts: unknown) => unknown;
};
const { entry } = (await import(new URL("./src/storage/codec.ts", import.meta.url).href)) as {
  entry: (store: string, seq: number, prev: string | null, changes: any[]) => { hash: string };
};
const { refundPolicy } = (await import(new URL("./test/production/application-fixture.ts", import.meta.url).href)) as {
  refundPolicy: { buyerFeeCeiling: number };
};
type RecordRow = { kind: string; key: string; value: unknown };

const clientTransport = await import(
  pathToFileURL(join(process.env.SUBSPACE_PACKAGE_CLIENT_DIRECTORY!, "transport.ts")).href
);
const { MAX_PLAIN, RecoveryClient, sha } = clientTransport as {
  MAX_PLAIN: number;
  RecoveryClient: new (config: unknown) => { encrypt(data: Buffer, context: string): Buffer };
  sha: (data: Buffer) => string;
};

const [configFile, root, workload] = process.argv.slice(2);
const paid = workload === "--paid-history";
const converted = paid ? 10 : 5;
if (!configFile || !root) throw Error("usage: prepare.ts <configFile> <root>");
const client = new RecoveryClient(JSON.parse(readFileSync(configFile, "utf8")));
mkdirSync(root, { mode: 0o700 });
for (const dir of ["store", "blobs"]) mkdirSync(join(root, dir), { mode: 0o700 });
const durable = (path: string, bytes: Buffer) => {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};
const state: any = decode([], 1_000_000, configuration({ version: 1, policy: refundPolicy, merchantDestinations: [] }));
const operatingDays = paid ? 180 : 30, blocksPerDay = 144;
const tipChanges = operatingDays * blocksPerDay;
const historyTime = tipChanges * 600, currentTime = historyTime + 200000;
state.settings.lastTime = 0;
state.settings.tip = 100;
state.settings.paused = false;
state.seller.configured = true;
state.seller.limits = { windowSeconds: 3600, maximumRequests: 10000, maximumOrders: 10000 };
state.spaces = [{ version: 1, space: "space", paused: false, catalog: "listed" }];
state.listings = Array.from({ length: 10000 }, (_, i) => ({ handle: `n${i}@space`, space: "space", price: 1000 }));
let sequence = 0;
let previous: string | null = null;
let totalBytes = 0;
let maximum = 0;

function append(changes: RecordRow[]) {
  const value = entry("12345678-1234-4234-8234-123456789abc", ++sequence, previous, changes);
  previous = value.hash;
  const raw = Buffer.from(JSON.stringify(value));
  totalBytes += raw.length;
  maximum = Math.max(maximum, raw.length);
  let encrypted: Buffer;
  if (raw.length + 3 <= MAX_PLAIN) {
    encrypted = client.encrypt(Buffer.concat([Buffer.from("J1\0"), raw]), `journal:store:${sequence}`);
  } else {
    const chunks: string[] = [];
    for (let offset = 0; offset < raw.length; offset += MAX_PLAIN) {
      const cipher = client.encrypt(raw.subarray(offset, offset + MAX_PLAIN), `journal-chunk:store:${sequence}:${chunks.length}`);
      const hash = sha(cipher);
      durable(join(root!, "blobs", hash), cipher);
      chunks.push(hash);
    }
    encrypted = client.encrypt(
      Buffer.concat([Buffer.from("J2\0"), Buffer.from(JSON.stringify({ size: raw.length, sha256: sha(raw), chunks }))]),
      `journal:store:${sequence}`,
    );
  }
  durable(join(root!, "store", String(sequence).padStart(16, "0") + ".json"), encrypted);
}

const globalRows = encode(state);
append(globalRows);
// Keep a month of legacy tip writes in the stress history. New installations
// skip these empty advances, but existing stores still need to restore them.
for (let n = 1; n <= (paid ? 0 : tipChanges); n++) {
  refresh(state, n * 600, { tip: 100 + n, outputs: [] });
  append([{ kind: "sales_settings", key: "global", value: { ...state.settings } }]);
}
for (let i = 0; i < 10000; i++) {
  const curve = createECDH("secp256k1");
  curve.setPrivateKey(Buffer.from((i + 1).toString(16).padStart(64, "0"), "hex"));
  const order = createRequested(
    state,
    { handle: `n${i}@space`, script: "5120" + curve.getPublicKey(undefined, "compressed").subarray(1).toString("hex") },
    createHash("sha256").update("fixture-token-" + i).digest("hex"),
    currentTime,
  );
  const row = (): RecordRow => ({ kind: "sales_order", key: order.id, value: structuredClone(order) as any });
  append([row(), { kind: "refund_account", key: order.id, value: state.accounts.at(-1) }]);
  if (i < 8000) {
    order.status = "quoted";
    order.quotedAt = i < converted ? currentTime - 1 : historyTime + 1000 + i;
    order.quotedPrice = order.price = 1000;
    order.destination = { address: "historical-fixture-" + i, script: "0014" + (i + 1).toString(16).padStart(40, "0") };
    state.accounts.at(-1).ceiling = refundPolicy.buyerFeeCeiling;
    state.settings.lastTime = order.quotedAt;
    grant(state, order);
    state.settings.lastTime = currentTime;
    append([row(), { kind: "refund_account", key: order.id, value: state.accounts.at(-1) }]);
    if (i >= 2000) {
      order.status = "cancelled";
      release(order);
      append([row()]);
    }
  }
}
refresh(state, currentTime, {
  tip: paid ? 100 : 100 + tipChanges,
  outputs: state.orders.slice(0, converted).map((o: any, i: number) => ({
    outpoint: paid ? (i + 1).toString(16).padStart(64, "0") + ":0" : "fixture-output-" + i,
    script: o.destination.script,
    sats: 1000,
    confirmations: 3,
  })),
});
const finalRows = encode(state);
decode(finalRows, 1_000_000, configuration({ version: 1, policy: refundPolicy, merchantDestinations: [] }));
append(
  finalRows.filter(
    (r: RecordRow) =>
      ["sales_settings", "seller_settings", "payment"].includes(r.kind) ||
      (r.kind === "sales_order" && Number(r.key.slice(1)) <= 2000),
  ),
);
if (paid) {
  // Generate only steady active payments. This workload does not simulate
  // reorgs or refunds. Check the projected rows through the application decoder.
  if (state.settings.conversions.length !== converted || !state.settings.paused ||
      state.payments.length !== converted) throw Error("paid history did not reach the review pause");
  for (let n = 1; n <= tipChanges; n++) {
    state.settings.tip = 100 + n;
    state.settings.lastTime = currentTime + 600 * n;
    for (const payment of state.payments) payment.confirmations++;
    append([{ kind: "sales_settings", key: "global", value: { ...state.settings } },
      ...state.payments.map((p: any) => ({ kind: "payment", key: p.outpoint, value: { ...p } }))]);
  }
  const projected = encode(state);
  const checked = decode(projected, 1_000_000, configuration({ version: 1, policy: refundPolicy, merchantDestinations: [] }));
  if (checked.payments.length !== converted || checked.payments.some((p: any) => p.confirmations !== 3 + tipChanges))
    throw Error("paid history lost payment depth");
}
for (const dir of ["store", "blobs", ""]) {
  const fd = openSync(join(root, dir), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
console.log(
  JSON.stringify({
    orders: 10000,
    invoices: 8000,
    cancelled: 6000,
    unpaid: 2000 - converted,
    converted,
    operatingDays, tipChanges,
    entries: sequence,
    plaintextBytes: totalBytes,
    largestEntry: maximum,
    sourceCommit: process.env.SUBSPACE_PACKAGE_SOURCE_COMMIT ?? "working-tree",
  }),
);
