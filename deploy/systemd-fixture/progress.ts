/** Opt-in fixed-label diagnostics. Never record arguments, output or secrets. */
import { type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PHASES = new Set<string>(JSON.parse(readFileSync(join(HERE, "progress-phases.json"), "utf8")));
const MAX_RECORDS = 16384;
const MAX_BYTES = 4 * 1024 * 1024;
const started = performance.now();

let sequence = 0;
let totalBytes = 0;
let limited = false;
let disabled = false;

export function event(kind: "start" | "complete" | "error" | "state", label: string): void {
  const target = process.env.SUBSPACE_PACKAGE_PROGRESS_FILE;
  if (!target) return;
  if (!PHASES.has(label) || !["start", "complete", "error", "state"].includes(kind)) {
    throw Error(`unknown fixture progress label: ${kind} ${label}`);
  }
  if (limited || disabled) return;
  let actualKind: string = kind;
  let actualLabel = label;
  if (sequence >= MAX_RECORDS - 1 || totalBytes > MAX_BYTES - 512) {
    actualKind = "limit";
    actualLabel = "diagnostics.limit";
    limited = true;
  }
  const record = {
    version: 1,
    sequence: sequence + 1,
    elapsedMs: Math.floor(performance.now() - started),
    event: actualKind,
    phase: actualLabel,
  };
  const raw = Buffer.from(JSON.stringify(record) + "\n", "utf8");
  try {
    const fd = openSync(
      target,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const metadata = fstatSync(fd);
      if (!metadata.isFile() || metadata.size !== totalBytes || metadata.size + raw.length > MAX_BYTES) {
        disabled = true;
        return;
      }
      const written = writeSync(fd, raw, 0, raw.length, null);
      totalBytes += written;
      if (written !== raw.length) {
        disabled = true;
        return;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    disabled = true;
    return;
  }
  sequence += 1;
}

export function withPhase<T>(label: string, fn: () => T): T {
  event("start", label);
  try {
    const out = fn();
    if (out instanceof Promise) {
      return out.then(
        val => {
          event("complete", label);
          return val;
        },
        err => {
          event("error", label);
          throw err;
        },
      ) as T;
    }
    event("complete", label);
    return out;
  } catch (err) {
    event("error", label);
    throw err;
  }
}

export function withCommand<T>(args: readonly string[], fn: () => T): T {
  const program = basename(String(args[0] ?? ""));
  const label = `command.${program}`;
  return withPhase(PHASES.has(label) ? label : "command.other", fn);
}

export function guestState(proc: ChildProcess | null): void {
  const running = proc !== null && proc.exitCode === null && proc.signalCode === null;
  event("state", running ? "guest.running" : "guest.stopped");
}

process.once("exit", () => {
  try {
    event("state", "diagnostics.finished");
  } catch {
    /* ignore */
  }
});
