#!/usr/bin/env node
import { readSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { journalAppend, journalConfirm, journalHead, journalRead } from "./journals.ts";
import { snapshotGet, snapshotPut } from "./snapshots.ts";
import { base64, integer, sha, exact, MAX_LOCAL_MESSAGE, protectedFile, RecoveryClient, Refused, require } from "./transport.ts";

export function dispatch(client: RecoveryClient, request: unknown): Record<string, unknown> {
  require(request !== null && typeof request === "object" && !Array.isArray(request));
  const req = { ...request } as Record<string, unknown>;
  // Bind subsequent store calls to the same installation and encryption
  // key as replay. This local-only envelope never goes over SSH.
  const context = "store-confirm-v1";
  const seal = req.seal;
  if (req.stream === "store" && ["journal-read", "journal-append", "journal-confirm"].includes(String(req.op)) &&
      Object.hasOwn(req, "seal")) {
    require(client.decrypt(base64(seal, 35), context).length === 0, "authentication-failed");
    delete req.seal;
  }
  switch (req.op) {
    case "prover-blob-put":
    case "prover-blob-get": {
      const put = req.op === "prover-blob-put";
      exact(req, put ? "op operation index data" : "op operation index sha256");
      require(typeof req.operation === "string" && /^[0-9a-f]{64}$/.test(req.operation));
      const index = integer(req.index, 0, 63);
      const context = "prover-receipt:" + req.operation + ":" + index;
      if (put) {
        const bytes = base64(req.data, 512 * 1024);
        require(bytes.length > 0);
        const cipher = client.encrypt(bytes, context), hash = sha(cipher);
        const ack = client.request({ op: "blob-put", sha256: hash, data: cipher.toString("base64") });
        require(ack.sha256 === hash && ack.size === cipher.length, "invalid-remote-response");
        return { sha256: hash };
      }
      require(typeof req.sha256 === "string" && /^[0-9a-f]{64}$/.test(req.sha256));
      const object = client.request({ op: "blob-get", sha256: req.sha256 });
      const cipher = base64(object.data);
      require(object.sha256 === req.sha256 && sha(cipher) === req.sha256, "digest-mismatch");
      const bytes = client.decrypt(cipher, context);
      require(bytes.length > 0 && bytes.length <= 512 * 1024);
      return { sha256: req.sha256, data: bytes.toString("base64") };
    }
    case "journal-append":
      return journalAppend(client, req);
    case "journal-confirm":
      return journalConfirm(client, req);
    case "journal-read": {
      exact(req, "op stream after limit");
      const result = journalRead(client, req.stream, req.after, req.limit);
      return req.stream === "store" ? { ...result, installation: client.config.installation,
        seal: seal ?? client.encrypt(Buffer.alloc(0), context).toString("base64") } : result;
    }
    case "journal-head":
      exact(req, "op stream");
      return journalHead(client, req.stream);
    case "snapshot-put":
      return snapshotPut(client, req);
    case "snapshot-get":
      return snapshotGet(client, req);
    case "snapshot-list": {
      exact(req, "op");
      const result = client.request({ op: "snapshot-list" });
      require(
        Array.isArray(result.snapshots) &&
          result.snapshots.length <= 4096 &&
          result.snapshots.every((name: unknown) => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name)),
        "invalid-remote-response",
      );
      return { snapshots: result.snapshots as string[] };
    }
    case "probe":
      exact(req, "op");
      return client.probe();
    default:
      throw new Refused("invalid-request");
  }
}

if (process.argv[1] && (process.argv[1].endsWith("/client.ts") || import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  try {
    require(process.argv.length === 4 && process.argv[2] === "--config");
    const config = JSON.parse(protectedFile(process.argv[3], 65536, false).toString("utf8")) as unknown;
    const bytes = Buffer.alloc(MAX_LOCAL_MESSAGE + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(0, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    require(length < bytes.length, "oversize-request");
    const client = new RecoveryClient(config);
    const result = dispatch(client, JSON.parse(bytes.subarray(0, length).toString("utf8")));
    process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, code: error instanceof Refused ? error.code : "recovery-unavailable" }) + "\n");
    process.exitCode = 2;
  }
}
