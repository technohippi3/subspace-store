/** Pinned-shaped HTTP recording native; no wallet, prover or genuine commitment. */
import { createServer } from "node:http";
import { SINGLE_USE } from "../../src/http-client.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { TestContext } from "node:test";
import { Effect } from "effect";
import { ControllerError } from "../../src/controller/errors.ts";
import type { PreparationNative } from "../../src/controller/preparation-ports.ts";

export interface PublicHandle {
  name: string; script_pubkey: string; status: "staged" | "committed"; commitment_root: string | null;
  commitment_idx: number | null; publish_status: string | null; parked: boolean;
}
interface Space { chain: string | null; root: string | null; txid: string | null; pending: boolean; idx: number | null; provingComplete?: boolean; handles: PublicHandle[]; raw?: string | null }
interface State { spaces: Record<string, Space>; syncs: number; parks: number; commits: number; pushes?: number; queued: { path: string; body: unknown }[]; verified?: string[] }
export function stagedHandle(name: string, script: string, parked = false): PublicHandle {
  return { name, script_pubkey: script, status: "staged", commitment_root: null, commitment_idx: null, publish_status: null, parked };
}
export function readNative(root: string): State { return JSON.parse(readFileSync(join(root, "preparation-native.json"), "utf8")) as State; }
export function saveNative(root: string, value: State): void {
  const file = join(root, "preparation-native.json"); writeFileSync(file, JSON.stringify(value));
  const fd = openSync(file, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
  const data = join(root, "subs-data"); mkdirSync(data, { recursive: true, mode: 0o700 });
  const mirror = join(data, "preparation-native.json"); writeFileSync(mirror, JSON.stringify(value));
  const mirrorFd = openSync(mirror, "r"); try { fsyncSync(mirrorFd); } finally { closeSync(mirrorFd); }
}
export async function nativeServer(t: TestContext, root: string, pendingUrl: string, credential: string) {
  saveNative(root, { spaces: { "@space": { chain: null, root: null, txid: null, pending: false, idx: null, provingComplete: false, handles: [] } }, syncs: 0, parks: 0, commits: 0, pushes: 0, queued: [] });
  const control = { delegate: "d".repeat(64) + ":0", broadcastDelegates: [] as string[], broadcastRates: [] as number[],
    before: undefined as ((path: string) => Promise<void>) | undefined, loseBefore: "", loseAfter: "", delayed: "", transform: undefined as ((path: string, value: unknown) => unknown) | undefined,
    after: undefined as ((path: string) => void) | undefined };
  const apply = async (path: string, body: unknown): Promise<unknown> => {
    const state = readNative(root), parsed = new URL(path, "http://127.0.0.1"), spaceName = decodeURIComponent(parsed.pathname.split("/")[2] ?? "");
    const space = state.spaces[spaceName];
    if (parsed.pathname === "/registry/sync") {
      state.syncs++; let pulled = 0, staged = 0;
      for (const [name, target] of Object.entries(state.spaces)) {
        const response = await fetch(pendingUrl + "/pending?space=" + encodeURIComponent(name), { headers: { ...SINGLE_USE, Authorization: `Bearer ${credential}` } });
        const pending = await response.json() as { handles: { handle: string; script_pubkey: string }[] };
        for (const order of pending.handles) { pulled++; const label = order.handle.split("@")[0]!;
          if (!target.handles.some(h => h.name === label)) { target.handles.push(stagedHandle(label, order.script_pubkey)); staged++; }
        }
      }
      saveNative(root, state); return { success: true, pulled, staged, errors: [] };
    }
    if (parsed.pathname === "/status") return { ok: true, spaces: Object.keys(state.spaces).length };
    if (parsed.pathname === "/rpc/endpoints") return { wallet: "made-up-wallet" };
    if (parsed.pathname === "/rpc/spaced") return { result: { network: "regtest", tip: { hash: "d".repeat(64), height: 210 } } };
    if (parsed.pathname === "/chain/tip") return { height: 210, hash: "b".repeat(64) };
    if (parsed.pathname === "/chain/spaced-tip") return { hash: "b".repeat(64) };
    if (parsed.pathname === "/chain/newest-root-anchor") return { height: 210 };
    if (parsed.pathname.startsWith("/chain/transactions/")) {
      const txid = decodeURIComponent(parsed.pathname.split("/").at(-1)!);
      if (Object.values(state.spaces).some(row => row.txid === txid)) return { height: 50, depth: 160 };
      return null;
    }
    if (parsed.pathname === "/certificates/anchors") return [{ block: { height: 210 } }];
    if (parsed.pathname === "/certificates/verify") {
      const input = body as { message_b64?: unknown };
      if (typeof input.message_b64 !== "string") throw Error("missing certificate bytes");
      state.verified = [...state.verified ?? [], input.message_b64]; saveNative(root, state);
      let message: { handle?: unknown; root?: unknown };
      try { message = JSON.parse(Buffer.from(input.message_b64, "base64").toString("utf8")) as { handle?: unknown; root?: unknown }; }
      catch { return { exitCode: 1, verified: false, zones: [] }; }
      if (typeof message.handle !== "string" || !message.handle.includes("@")) return { exitCode: 1, verified: false, zones: [] };
      const [label, spacePart] = message.handle.split("@"), row = state.spaces["@" + spacePart];
      const handle = row?.handles.find(value => value.name === label);
      if (!row || !handle || message.root !== row.root) return { exitCode: 1, verified: false, zones: [] };
      return { exitCode: 0, verified: true, zones: [
        { handle: message.handle, script_pubkey: handle.script_pubkey, sovereignty: "sovereign" },
        { handle: "@" + spacePart, commitment_root: row.root, commitment_height: 50 },
      ] };
    }
    if (parsed.pathname.startsWith("/relay/lookups/")) {
      const handle = decodeURIComponent(parsed.pathname.split("/").at(-1)!);
      const [label, suffix] = handle.split("@"), row = state.spaces["@" + suffix];
      const recipient = row?.handles.find(h => h.name === label && h.publish_status === "final");
      if (!row?.root || !recipient) throw Error("handle is not published");
      return { exitCode: 0, verified: true, proofHash: createHash("sha256").update(handle + row.root).digest("hex"),
        zones: [{ handle, script_pubkey: recipient.script_pubkey, sovereignty: "sovereign" },
          { handle: "@" + suffix, commitment_root: row.root, commitment_height: 50 }] };
    }
    if (!space) throw Error("unloaded recording space");
    if (parsed.pathname.endsWith("/publish")) {
      const { handles } = body as { handles: string[] };
      for (const name of handles) {
        const row = space.handles.find(h => h.name === name && h.commitment_root === space.root);
        if (!row || !space.txid) throw Error("missing issued handle");
        row.publish_status = "final";
      }
      saveNative(root, state);
      return { handles_published: handles.length, remaining: space.handles.filter(h => h.publish_status !== "final").length };
    }
    if (parsed.pathname.endsWith("/delegate")) return { outpoint: control.delegate };
    if (parsed.pathname.endsWith("/broadcast")) {
      if (!space.pending || !space.root || space.txid) throw Error("recording commitment is not broadcastable");
      space.txid = createHash("sha256").update("recording-broadcast-" + space.root).digest("hex");
      control.broadcastDelegates.push(control.delegate);
      control.broadcastRates.push((body as { fee_rate: number }).fee_rate);
      space.raw = "aa" + space.txid; space.pending = false; saveNative(root, state);
      return { txid: space.txid };
    }
    if (parsed.pathname.includes("/transactions/")) {
      const txid = decodeURIComponent(parsed.pathname.split("/").at(-1)!);
      if (space.txid !== txid || !space.raw) return null;
      return { txid, raw: space.raw, ancestors: [] };
    }
    if (parsed.pathname.includes("/roots/")) {
      const wanted = decodeURIComponent(parsed.pathname.split("/").at(-1)!);
      if (space.root !== wanted || !space.txid) return null;
      return { root: wanted, height: 50 };
    }
    if (parsed.pathname.endsWith("/commitment")) return { root: space.chain };
    if (parsed.pathname.endsWith("/pipeline")) {
      const initial = space.idx === 0, proven = initial || space.provingComplete === true;
      return { has_pending: space.pending, staged_count: space.handles.filter(h => h.commitment_root === null && !h.parked).length,
        commitment_idx: space.idx, root: space.root, txid: space.txid,
        pending_proofs: space.root === null || proven ? 0 : 1, proof_index: space.idx, proving_job_active: false, proof_total: null,
        steps: Object.fromEntries(["local", "proving", "broadcast", "confirmed", "finalized", "published"].map(step => [step,
          space.root === null ? "pending" : step === "local" ? "complete" : step === "proving" ? (initial ? "skipped" : proven ? "complete" : "pending") :
          !space.pending ? "complete" : "pending"])) };
    }
    if (parsed.pathname.endsWith("/handles")) {
      const filter = parsed.searchParams.get("filter"), rows = space.handles.filter(h => filter === "staged" ? h.commitment_root === null : h.commitment_root !== null)
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0), page = Number(parsed.searchParams.get("page"));
      return { handles: rows.slice((page - 1) * 100, page * 100), total: rows.length, page, per_page: 100, total_pages: Math.ceil(rows.length / 100) };
    }
    if (parsed.pathname.includes("/handles/")) return space.handles.find(h => h.name === decodeURIComponent(parsed.pathname.split("/").at(-1)!)) ?? null;
    if (parsed.pathname.endsWith("/rollback-local")) {
      if (!space.root || space.txid || !space.pending) throw Error("no known-unsent root");
      for (const handle of space.handles.filter(h => h.commitment_root === space.root)) {
        handle.status = "staged"; handle.commitment_root = null; handle.commitment_idx = null;
      }
      space.root = space.chain; space.idx = space.idx === 0 ? null : space.idx! - 1;
      space.pending = false; saveNative(root, state);
      return { success: true };
    }
    if (parsed.pathname.endsWith("/park")) {
      const value = body as { handles: string[]; parked: boolean }; state.parks++; let updated = 0;
      for (const handle of space.handles) if (handle.commitment_root === null && value.handles.includes(handle.name)) { handle.parked = value.parked; updated++; }
      saveNative(root, state); return { updated };
    }
    if (parsed.pathname.endsWith("/proving/push")) {
      if (space.root === null || space.idx === null || space.idx === 0) throw Error("initial commitment requires no push");
      state.pushes = (state.pushes ?? 0) + 1; space.provingComplete = true; saveNative(root, state);
      return { job_id: "00000000-0000-4000-8000-000000000001", message: "recording proof accepted" };
    }
    if (parsed.pathname.endsWith("/commit")) {
      state.commits++; const previous = space.root, commitmentRoot = createHash("sha256").update(`recording-local-root-${state.commits}`).digest("hex");
      let handles = 0; space.idx = space.idx === null ? 0 : space.idx + 1;
      for (const handle of space.handles) if (handle.commitment_root === null && !handle.parked) {
        handle.commitment_root = commitmentRoot; handle.commitment_idx = space.idx; handle.status = "committed"; handles++;
      }
      space.root = commitmentRoot; space.txid = null; space.pending = true; saveNative(root, state);
      return { space: spaceName, prev_root: previous, root: commitmentRoot, handles_committed: handles, is_initial: previous === null };
    }
    throw Error("unexpected recording path");
  };
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const part of request) chunks.push(Buffer.from(part));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as unknown : null, path = request.url!;
      await control.before?.(path);
      if (control.loseBefore === path) { control.loseBefore = ""; response.destroy(); return; }
      if (control.delayed === path) {
        control.delayed = ""; const state = readNative(root); state.queued.push({ path, body }); saveNative(root, state); response.destroy(); return;
      }
      if (path.startsWith("/certificates/") && path.endsWith("/message")) {
        const handle = decodeURIComponent(path.slice("/certificates/".length, -"/message".length));
        const state = readNative(root), [label, spacePart] = handle.split("@"), row = state.spaces["@" + spacePart];
        if (!row?.root || !row.handles.some(value => value.name === label)) { response.writeHead(404); response.end("{}"); return; }
        response.setHeader("Content-Type", "application/octet-stream");
        response.end(JSON.stringify({ handle, root: row.root })); return;
      }
      let result = await apply(path, body);
      if (control.transform) result = control.transform(path, result);
      if (result === null && path.startsWith("/chain/transactions/")) { response.writeHead(404); response.end("{}"); return; }
      if (result === null && path.includes("/transactions/")) { response.writeHead(404); response.end("{}"); return; }
      if (result === null && path.includes("/roots/")) { response.writeHead(404); response.end("{}"); return; }
      control.after?.(path);
      if (control.loseAfter === path) { control.loseAfter = ""; response.destroy(); return; }
      if (result === null && path.includes("/handles/")) { response.writeHead(404); response.end("{}"); return; }
      response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(result));
    } catch { response.writeHead(503); response.end("{}"); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); if (!address || typeof address === "string") throw Error("recording listener missing");
  const controlFile = join(root, "subs-control"); let listening = true, switching = false;
  const watcher = setInterval(() => {
    if (switching || !existsSync(controlFile)) return;
    const wanted = readFileSync(controlFile, "utf8").trim();
    if (wanted === "stop" && listening) {
      switching = true; listening = false; server.closeAllConnections(); server.close(() => { switching = false; });
    } else if (wanted === "start" && !listening && !switching) {
      switching = true; server.listen(address.port, "127.0.0.1", () => { listening = true; switching = false; });
    }
  }, 5); watcher.unref();
  t.after(() => new Promise<void>(done => { clearInterval(watcher); if (!listening) return done(); server.close(() => done()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${address.port}`, control, applyQueued: async () => {
    const queued = readNative(root).queued; const state = readNative(root); state.queued = []; saveNative(root, state);
    for (const effect of queued) await apply(effect.path, effect.body);
  } };
}
export function nativeClient(origin: string): PreparationNative {
  const request = (path: string, body?: unknown, absent = false) => Effect.suspend(() => {
    const method = body === undefined ? "GET" : "POST", started = performance.now();
    let status: number | undefined;
    return Effect.tryPromise({ try: async () => {
      const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(10_000),
        headers: { ...SINGLE_USE, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      status = response.status;
      if (absent && status === 404) return null;
      if (!response.ok) throw Error("recording native response failed");
      return await response.json() as unknown;
    }, catch: error => new ControllerError({ code: "unavailable", message:
      `recording native response unavailable (${method} ${path}, ${Math.round(performance.now() - started)} ms, HTTP ${status ?? "none"}, ${error instanceof Error ? error.name : "unknown"})` }) });
  });
  return { pipeline: space => request(`/spaces/${space}/pipeline`), page: (space, page, filter) => request(`/spaces/${space}/handles?filter=${filter}&page=${page}&per_page=100`),
    handle: (space, label) => request(`/spaces/${space}/handles/${label}`, undefined, true), sync: () => request("/registry/sync", {}),
    park: (space, labels, parked) => request(`/spaces/${space}/park`, { handles: labels, parked }), commit: space => request(`/spaces/${space}/commit`, {}), provePush: space => request(`/spaces/${space}/proving/push`, {}) };
}
