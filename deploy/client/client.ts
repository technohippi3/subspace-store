#!/usr/bin/env node
import { readSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { journalAppend, journalHead, journalRead } from "./journals.ts";
import { snapshotGet, snapshotPut } from "./snapshots.ts";
import { exact, MAX_LOCAL_MESSAGE, protectedFile, RecoveryClient, Refused, require } from "./transport.ts";

export function dispatch(client: RecoveryClient, request: unknown): Record<string, unknown> {
  require(request !== null && typeof request === "object" && !Array.isArray(request));
  const req = request as Record<string, unknown>;
  switch (req.op) {
    case "journal-append":
      return journalAppend(client, req);
    case "journal-read":
      exact(req, "op stream after limit");
      return journalRead(client, req.stream, req.after, req.limit);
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
