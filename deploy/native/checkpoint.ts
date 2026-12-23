/** Maintenance-owned offline copy; every writer has exited before entry. */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { connect } from "node:net";
import { join, posix, relative as relativePath, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { atomicJson, command, jsonFile, paths, Refused, requireCondition, syncDirectory } from "./common.ts";
import { digestFile } from "./release.ts";

export async function subsStopped(runner: Record<string, any>): Promise<void> {
  for (const key of ["url", "write_url"] as const) {
    const raw = String(runner.subs[key] ?? runner.subs.url);
    const parsed = new URL(raw);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = Number(parsed.port);
    requireCondition((host === "127.0.0.1" || host === "::1") && port > 0, "local-subs-required");
    await new Promise<void>((resolveStop, rejectStop) => {
      const sock = connect({ host, port });
      const timer = setTimeout(() => {
        sock.destroy();
        rejectStop(new Refused("subs-shutdown-not-established"));
      }, 2_000);
      sock.once("connect", () => {
        clearTimeout(timer);
        sock.destroy();
        rejectStop(new Refused("subs-shutdown-not-established"));
      });
      sock.once("error", err => {
        clearTimeout(timer);
        if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") resolveStop();
        else rejectStop(new Refused("subs-shutdown-not-established"));
      });
    });
  }
}

export const checkpointOps = {
  recovery(cfg: Record<string, any>, release: string, request: Record<string, unknown>): Record<string, any> {
    const settings = jsonFile(cfg.recoveryConfig);
    const secrets = jsonFile(cfg.secretsConfig);
    const role = join(String(secrets.outputRoot), "maintenance");
    settings.identityFile = join(role, "recovery-ssh-key");
    settings.encryptionKeyFile = join(role, "recovery-key");
    const runDir = String(cfg.runtimeDirectory);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const tempDir = mkdtempSync(join(runDir, "recovery-config-"));
    const cfgFile = join(tempDir, "config.json");
    try {
      writeFileSync(cfgFile, JSON.stringify(settings), { mode: 0o600 });
      const raw = command(
        [join(release, "bin/node"), join(release, "client/client.ts"), "--config", cfgFile],
        {
          input: Buffer.from(JSON.stringify(request)),
          timeout: 300,
          maximum: request.op === "journal-read" ? 24 * 1024 * 1024 : 4 * 1024 * 1024,
        },
      );
      const response = JSON.parse(raw.toString("utf8")) as Record<string, any>;
      requireCondition(response?.ok === true, "recovery-storage-unavailable");
      return response;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
};

export function recovery(cfg: Record<string, any>, release: string, request: Record<string, unknown>): Record<string, any> {
  return checkpointOps.recovery(cfg, release, request);
}

function copyFileSafe(source: string, destination: string): void {
  const sInfo = lstatSync(source);
  requireCondition(sInfo.isFile() && !sInfo.isSymbolicLink() && sInfo.nlink === 1, "unsafe-checkpoint-source");
  requireCondition(sInfo.size <= 15 * 1024 ** 3, "checkpoint-too-large");
  const sFd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const dFd = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      while (true) {
        const n = readSync(sFd, buf, 0, buf.length, null);
        if (n === 0) break;
        let offset = 0;
        while (offset < n) offset += writeSync(dFd, buf, offset, n - offset, null);
      }
      fsyncSync(dFd);
    } finally {
      closeSync(dFd);
    }
    chmodSync(destination, 0o600);
  } finally {
    closeSync(sFd);
  }
}

function validBase64(value: unknown): Buffer {
  requireCondition(
    typeof value === "string" &&
      value.length % 4 === 0 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value),
    "checkpoint-journal-bytes-mismatch",
  );
  return Buffer.from(value, "base64");
}

export function storePrefix(connection: DatabaseSync, cfg: Record<string, any>, release: string): number {
  const rows = connection.prepare("select seq,payload,acknowledged from outbox order by seq").all() as {
    seq: number;
    payload: string;
    acknowledged: number;
  }[];
  requireCondition(
    rows.length <= 1_000_000 && rows.every((r, i) => r.seq === i + 1 && r.acknowledged === 1),
    "checkpoint-journal-not-acknowledged",
  );
  let after = 0;
  let size = 0;
  while (true) {
    const page = recovery(cfg, release, { op: "journal-read", stream: "store", after, limit: 8192 });
    requireCondition(page.head === rows.length, "checkpoint-journal-prefix-mismatch");
    for (const item of page.entries as any[]) {
      const raw = validBase64(item.data);
      size += raw.length;
      requireCondition(
        after < rows.length &&
          size <= 512 * 1024 * 1024 &&
          item.sequence === after + 1 &&
          createHash("sha256").update(raw).digest("hex") === item.sha256 &&
          raw.equals(Buffer.from(rows[after]!.payload, "utf8")),
        "checkpoint-journal-bytes-mismatch",
      );
      after++;
    }
    if (after === rows.length) return after;
    requireCondition(Array.isArray(page.entries) && page.entries.length > 0, "checkpoint-journal-prefix-incomplete");
  }
}

function parseNoDuplicates(raw: string): unknown {
  let idx = 0;
  const skip = () => { while (idx < raw.length && /\s/.test(raw[idx]!)) idx++; };
  const str = (): string => {
    requireCondition(raw[idx] === '"', "checkpoint-controller-protocol-unsupported");
    let end = idx + 1;
    while (end < raw.length) {
      if (raw[end] === "\\") { end += 2; continue; }
      if (raw[end] === '"') {
        const s = JSON.parse(raw.slice(idx, end + 1)) as string;
        idx = end + 1;
        return s;
      }
      end++;
    }
    throw new Refused("checkpoint-controller-protocol-unsupported");
  };
  const val = (): unknown => {
    skip();
    const ch = raw[idx];
    if (ch === '"') return str();
    if (ch === "{") {
      idx++; skip();
      const out: Record<string, unknown> = {};
      if (raw[idx] === "}") { idx++; return out; }
      while (true) {
        skip();
        const k = str();
        requireCondition(!Object.hasOwn(out, k), "checkpoint-controller-protocol-duplicate");
        skip(); requireCondition(raw[idx] === ":", "checkpoint-controller-protocol-unsupported"); idx++;
        out[k] = val(); skip();
        if (raw[idx] === "}") { idx++; return out; }
        requireCondition(raw[idx] === ",", "checkpoint-controller-protocol-unsupported"); idx++;
      }
    }
    if (ch === "[") {
      idx++; skip();
      const arr: unknown[] = [];
      if (raw[idx] === "]") { idx++; return arr; }
      while (true) {
        arr.push(val()); skip();
        if (raw[idx] === "]") { idx++; return arr; }
        requireCondition(raw[idx] === ",", "checkpoint-controller-protocol-unsupported"); idx++;
      }
    }
    if (raw.startsWith("true", idx)) { idx += 4; return true; }
    if (raw.startsWith("false", idx)) { idx += 5; return false; }
    if (raw.startsWith("null", idx)) { idx += 4; return null; }
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(raw.slice(idx));
    requireCondition(m !== null, "checkpoint-controller-protocol-unsupported");
    idx += m![0].length;
    return Number(m![0]);
  };
  const res = val();
  skip();
  requireCondition(idx === raw.length, "checkpoint-controller-protocol-unsupported");
  return res;
}

export function controllerRecord(raw: string): Record<string, any> {
  const framed = raw.startsWith("SSCJ3 ");
  const row = (framed ? parseNoDuplicates(raw.slice(6)) : JSON.parse(raw)) as Record<string, any>;
  if (framed || (row && typeof row === "object" && !Array.isArray(row) && row.kind === "controller_protocol")) {
    requireCondition(
      framed &&
        row &&
        typeof row === "object" &&
        !Array.isArray(row) &&
        Object.keys(row).sort().join(",") === "kind,requires,seq,version" &&
        row.kind === "controller_protocol" &&
        typeof row.seq === "number" &&
        Number.isInteger(row.seq) &&
        row.seq >= 1 &&
        row.version === 3 &&
        Array.isArray(row.requires) &&
        row.requires.length === 1 &&
        row.requires[0] === "preparation_abort_v1",
      "checkpoint-controller-protocol-unsupported",
    );
  }
  return row;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a as object).sort();
    const kb = Object.keys(b as object).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqualJson((a as any)[k], (b as any)[k]));
  }
  return false;
}

export function controllerPrefix(connection: DatabaseSync, cfg: Record<string, any>, release: string): number {
  const rows = connection.prepare("select * from batches").all() as Record<string, unknown>[];
  const local: Record<string, unknown> = {};
  for (const row of rows) {
    const copy: Record<string, unknown> = { ...row, members: JSON.parse(String(row.members)) };
    local[String(copy.bid)] = copy;
  }
  const latestMap: Record<string, unknown> = {};
  let after = 0;
  let size = 0;
  let head: number | null = null;
  while (true) {
    const page = recovery(cfg, release, { op: "journal-read", stream: "controller", after, limit: 8192 });
    requireCondition(
      typeof page.head === "number" &&
        Number.isInteger(page.head) &&
        page.head >= 0 &&
        page.head <= 1_000_000 &&
        (head === null || page.head === head),
      "checkpoint-controller-prefix-changed",
    );
    head = page.head;
    requireCondition(Array.isArray(page.entries) && page.entries.length <= 8192, "checkpoint-controller-prefix-bounds");
    let pageSize = 0;
    for (const item of page.entries as any[]) {
      const raw = validBase64(item.data);
      size += raw.length;
      pageSize += raw.length;
      requireCondition(
        after < head! &&
          pageSize <= 16 * 1024 * 1024 &&
          size <= 512 * 1024 * 1024 &&
          typeof item.sequence === "number" &&
          Number.isInteger(item.sequence) &&
          item.sequence === after + 1 &&
          createHash("sha256").update(raw).digest("hex") === item.sha256,
        "checkpoint-controller-journal-bytes-mismatch",
      );
      const entry = controllerRecord(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      requireCondition(
        entry &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          typeof entry.seq === "number" &&
          Number.isInteger(entry.seq) &&
          entry.seq === after + 1 &&
          typeof entry.kind === "string",
        "checkpoint-controller-journal-sequence-mismatch",
      );
      if (entry.kind === "batch") {
        const b = entry.batch;
        requireCondition(b && typeof b === "object" && !Array.isArray(b) && typeof b.bid === "string", "checkpoint-controller-batch-invalid");
        latestMap[b.bid] = b;
      }
      after++;
    }
    if (after === head) {
      requireCondition(deepEqualJson(latestMap, local), "checkpoint-controller-database-unacknowledged");
      return after;
    }
    requireCondition(page.entries.length > 0 && after < head!, "checkpoint-controller-prefix-incomplete");
  }
}

export async function checkpoint(cfg: Record<string, any>, release: string, name: string): Promise<Record<string, unknown>> {
  const runtime = jsonFile(cfg.storeConfig);
  const runner = jsonFile(cfg.runnerConfig);
  await subsStopped(runner);
  const destination = join(paths(cfg).checkpoints, name);
  mkdirSync(destination, { mode: 0o700 });
  const storeDbPath = resolve(String(runtime.database));
  const controllerDbPath = resolve(join(String(runner.controller.dir), "controller.db"));
  requireCondition(existsSync(storeDbPath) && existsSync(controllerDbPath), "checkpoint-databases-unavailable");

  const positions = {
    store: Number(recovery(cfg, release, { op: "journal-head", stream: "store" }).sequence),
    controller: Number(recovery(cfg, release, { op: "journal-head", stream: "controller" }).sequence),
  };

  {
    const storeConn = new DatabaseSync(storeDbPath, { readOnly: true });
    try {
      const row = storeConn.prepare("select version from store_meta where id=1").get() as { version?: number } | undefined;
      requireCondition(row?.version === 1, "unsupported-store-schema");
      requireCondition(storePrefix(storeConn, cfg, release) === positions.store, "checkpoint-journal-prefix-changed");
    } finally {
      storeConn.close();
    }
  }
  {
    const ctrlConn = new DatabaseSync(controllerDbPath, { readOnly: true });
    try {
      requireCondition(controllerPrefix(ctrlConn, cfg, release) === positions.controller, "checkpoint-controller-prefix-changed");
    } finally {
      ctrlConn.close();
    }
  }

  for (const [src, targetName] of [[storeDbPath, "registry.db"], [controllerDbPath, "controller.db"]] as const) {
    const targetPath = join(destination, targetName);
    const original = new DatabaseSync(src, { readOnly: true });
    try {
      await backup(original, targetPath);
    } finally {
      original.close();
    }
    const saved = new DatabaseSync(targetPath);
    try {
      saved.exec("pragma journal_mode=delete");
    } finally {
      saved.close();
    }
    chmodSync(targetPath, 0o600);
    const fd = openSync(targetPath, constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  const subsSource = resolve(String(runner.subs.data_dir));
  const subsInfo = lstatSync(subsSource, { throwIfNoEntry: false });
  requireCondition(subsInfo !== undefined && subsInfo.isDirectory() && !subsInfo.isSymbolicLink(), "unsafe-checkpoint-source");
  mkdirSync(join(destination, "subs"), { mode: 0o700 });
  let total = 0;
  const copySubsWalk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      const info = lstatSync(full);
      requireCondition(!info.isSymbolicLink(), "unsafe-checkpoint-source");
      const rel = relativePath(subsSource, full);
      const target = join(destination, "subs", rel);
      if (info.isDirectory()) {
        mkdirSync(target, { mode: 0o700 });
        copySubsWalk(full);
      } else {
        total += info.size;
        requireCondition(total <= 15 * 1024 ** 3, "checkpoint-too-large");
        copyFileSafe(full, target);
      }
    }
  };
  copySubsWalk(subsSource);

  const files: Record<string, string> = {};
  const dirs: string[] = [];
  const collectManifestFiles = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        dirs.push(full);
        collectManifestFiles(full);
      } else if (entry.isFile()) {
        const rel = relativePath(destination, full).split("\\").join(posix.sep);
        files[rel] = digestFile(full);
      }
    }
  };
  collectManifestFiles(destination);
  atomicJson(join(destination, "manifest.json"), {
    label: name,
    store_journal: positions.store,
    controller_journal: positions.controller,
    files,
  });
  dirs.sort((a, b) => b.split("/").length - a.split("/").length);
  for (const d of dirs) syncDirectory(d);
  syncDirectory(destination);

  await subsStopped(runner);
  const response = recovery(cfg, release, {
    op: "snapshot-put",
    snapshot: name,
    kind: "checkpoint",
    directory: destination,
  });
  requireCondition(response.snapshot === name, "checkpoint-not-acknowledged");
  return {
    name,
    sha256: response.sha256,
    storeJournal: positions.store,
    controllerJournal: positions.controller,
  };
}
