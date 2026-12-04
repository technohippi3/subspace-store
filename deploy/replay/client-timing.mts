// Loaded only by the O149 fixture's local recovery-client children.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const directory = process.env.SUBSPACE_PACKAGE_CLIENT_DIRECTORY!;
if (process.argv[1] === join(directory, "client.mjs")) {
  const { RecoveryClient } = await import(pathToFileURL(join(directory, "transport.mjs")).href);
  const originalRequest = RecoveryClient.prototype.request;
  const originalDecrypt = RecoveryClient.prototype.decrypt;
  const pages: object[] = [];
  let decryptMs = 0;
  let otherSshMs = 0;
  RecoveryClient.prototype.request = function (request: { op: string; after?: number; limit?: number }) {
    const execute = this.execute;
    let sshMs = 0;
    let helper: object | undefined;
    this.execute = (...args: unknown[]) => {
      const began = performance.now();
      const child = execute(...args);
      sshMs = performance.now() - began;
      // The diagnostic helper can emit its component timings on stderr.
      const line = child.stderr?.toString().split("\n").find((row: string) => row.startsWith("HELPER_TIMING "));
      if (line) helper = JSON.parse(line.slice("HELPER_TIMING ".length));
      return child;
    };
    try {
      const response = originalRequest.call(this, request);
      if (request.op === "journal-read") {
        pages.push({ after: request.after, limit: request.limit, entries: response.entries.length, sshMs, helper });
      } else {
        otherSshMs += sshMs;
      }
      return response;
    } finally {
      this.execute = execute;
    }
  };
  RecoveryClient.prototype.decrypt = function (...args: unknown[]) {
    const began = performance.now();
    try { return originalDecrypt.apply(this, args); }
    finally { decryptMs += performance.now() - began; }
  };
  process.on("exit", () => appendFileSync(process.env.SUBSPACE_REPLAY_CLIENT_TIMES!,
    JSON.stringify({ pages, decryptMs, otherSshMs }) + "\n", { mode: 0o600 }));
}
