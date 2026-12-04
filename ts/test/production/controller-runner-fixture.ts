import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type test from "node:test";
import { BatchDatabase } from "../../src/controller/database.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { fixture } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { checkpoint, delegate, put } from "./controller-port-fixture.ts";

const execFileAsync = promisify(execFile);
const tsDirectory = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const bubblewrap = "/usr/bin/bwrap";
export type RunnerOutput = { bid: string; state: string; txid: string | null; key: string | null; attempted: number; sends: number; error: string | null };
export type ProverRunnerOutput = {
  prover: { operation: string | null; dispatch: string | null; jobId: string | null; uncertain: boolean; reason: string | null;
    receiptClaim: string | null; receipt: { jobId: string; digest: string; bytes: number } | null;
    receiptUncertain: boolean; receiptReason: string | null;
    known?: boolean; missing?: boolean; lookupUnavailable?: boolean; ready?: boolean; jobStatus?: string | null; value?: unknown } | null;
  sends: number; error: string | null;
};
export async function runnerRaw(root: string, mode: string, url: string, token: string, database: string, journalDirectory: string,
    emptyPath: string, runnerConfig: string, command: readonly string[]) {
  const namespace = ["--unshare-all", "--share-net", "--die-with-parent", "--tmpfs", "/", "--dev", "/dev", "--proc", "/proc",
    "--dir", "/usr", "--ro-bind", "/usr/lib", "/usr/lib", "--dir", "/usr/bin",
    "--ro-bind", "/usr/bin/flock", "/usr/bin/flock"];
  if (existsSync("/usr/lib64")) namespace.push("--ro-bind", "/usr/lib64", "/usr/lib64");
  namespace.push("--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dir", "/etc");
  if (existsSync("/etc/ld.so.cache")) namespace.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  namespace.push("--ro-bind", process.execPath, process.execPath, "--ro-bind", tsDirectory, tsDirectory,
    "--bind", root, root, "--setenv", "PATH", emptyPath, "--setenv", "TMPDIR", root, process.execPath,
    "test/production/bound-controller-runner.ts", mode, url, token, database, journalDirectory, root, runnerConfig, ...command);
  try {
    const result = await execFileAsync(bubblewrap, namespace, { cwd: tsDirectory, env: { PATH: emptyPath }, maxBuffer: 1024 * 1024 });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; message: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? failure.message };
  }
}
export async function runner(root: string, mode: string, url: string, token: string, database: string, journalDirectory: string,
    emptyPath: string, runnerConfig: string, command: readonly string[]) {
  const result = await runnerRaw(root, mode, url, token, database, journalDirectory, emptyPath, runnerConfig, command);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as RunnerOutput;
}
export async function runnerProver(root: string, mode: string, url: string, token: string, database: string, journalDirectory: string,
    emptyPath: string, runnerConfig: string, command: readonly string[]) {
  const result = await runnerRaw(root, mode, url, token, database, journalDirectory, emptyPath, runnerConfig, command);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as ProverRunnerOutput;
}
export function prepared(t: test.TestContext) {
  const f = fixture(t), emptyPath = join(f.root, "empty-path"); mkdirSync(emptyPath);
  const token = join(f.root, "operator-token"); writeFileSync(token, credential, { mode: 0o600 });
  const runnerConfig = join(f.root, "runner-config.json");
  writeFileSync(runnerConfig, JSON.stringify({ version: 1, space: "space", minimumFeeRateSatVb: 2, maximumFeeRateSatVb: 4 }), { mode: 0o600 });
  return { f, token, emptyPath, runnerConfig };
}
export const issue = ["issue", "b1", "--fee-rate", "3", "--confirm", "b1"];
export const resume = ["resume", "b1", "--confirm", "b1"];
function seed(root: string, row: ReturnType<typeof checkpoint>) {
  const database = join(root, "controller.db"), journalDirectory = join(root, "controller-journal");
  mkdirSync(journalDirectory, { recursive: true }); new BatchDatabase(database).close();
  put(database, row); new FileControllerJournal(journalDirectory, "runner").append(row);
}
export function seedCheckpoint(root: string) { seed(root, checkpoint()); }
export function seedUnattempted(root: string, fields: Partial<ReturnType<typeof checkpoint>> = {}) {
  seed(root, checkpoint({ state: "issuing", entry_key: "1".repeat(32), intent: 1, delegate_in: delegate, fee_rate: 3, ...fields }));
}
export function writeRunnerConfig(path: string, maximumFeeRateSatVb: number) {
  writeFileSync(path, JSON.stringify({ version: 1, space: "space", minimumFeeRateSatVb: 2, maximumFeeRateSatVb }), { mode: 0o600 });
}
