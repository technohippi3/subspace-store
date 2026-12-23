/** Operator receipts and shipped store/controller lifecycle commands. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { command, expand, reconcileSeconds, Refused, requireCondition } from "./common.ts";

export function protectedCredential(path: string, maximum = 16384): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Refused("unsafe-credential-type");
  }
  try {
    const info = fstatSync(fd);
    requireCondition(info.isFile(), "unsafe-credential-type");
    requireCondition(info.nlink === 1, "unsafe-credential-links");
    let restricted = (info.mode & 0o077) === 0;
    const credDir = process.env.CREDENTIALS_DIRECTORY;
    if (!restricted && credDir && /^\/run\/credentials\/[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,240}\.service$/.test(credDir)) {
      const parent = dirname(path);
      const dirInfo = lstatSync(parent);
      const fsFlags = (statfsSync(parent) as { flags?: number }).flags ?? 0;
      restricted =
        parent === credDir &&
        credDir === realpathSync(credDir) &&
        dirInfo.isDirectory() &&
        !dirInfo.isSymbolicLink() &&
        dirInfo.uid === 0 &&
        dirInfo.gid === 0 &&
        (dirInfo.mode & 0o777) === 0o550 &&
        info.uid === 0 &&
        info.gid === 0 &&
        (info.mode & 0o777) === 0o440 &&
        (fsFlags & 1) !== 0;
    }
    requireCondition(restricted, "unsafe-credential-permissions");
    requireCondition(info.size <= maximum, "oversize-credential");
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const cap = Math.min(16384, maximum + 1 - total);
      const buf = Buffer.allocUnsafe(cap);
      const n = readSync(fd, buf, 0, cap, null);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      total += n;
      requireCondition(total <= maximum, "oversize-credential");
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export async function operator(cfg: Record<string, any>, path: string, body?: unknown): Promise<any> {
  const credPath = String(cfg.operator.credentialFile);
  const credInfo = lstatSync(credPath, { throwIfNoEntry: false });
  requireCondition(
    credInfo !== undefined && credInfo.isFile() && !credInfo.isSymbolicLink() && (credInfo.mode & 0o077) === 0,
    "operator-credential-unavailable",
  );
  const token = protectedCredential(credPath, 256).toString("utf8").trim();
  requireCondition(
    token.length >= 32 && token.length <= 256 && [...token].every(c => c.charCodeAt(0) >= 33 && c.charCodeAt(0) <= 126),
    "operator-credential-unavailable",
  );
  try {
    const response = await fetch(String(cfg.operator.url) + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Connection: "close",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Refused("operator-unavailable");
    const raw = Buffer.from(await response.arrayBuffer());
    requireCondition(raw.length <= 1024 * 1024, "operator-response-oversize");
    return JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof Refused && error.code === "operator-response-oversize") throw error;
    throw new Refused("operator-unavailable");
  }
}

export async function maintenance(cfg: Record<string, any>): Promise<Record<string, any>> {
  const value = await operator(cfg, "/operator/maintenance");
  requireCondition(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join(",") === "acknowledged,blockers,chain,paused,ready,reviewCount" &&
      typeof value.paused === "boolean" &&
      typeof value.reviewCount === "number" &&
      Number.isInteger(value.reviewCount) &&
      value.reviewCount >= 0 &&
      typeof value.ready === "boolean" &&
      typeof value.acknowledged === "boolean" &&
      Array.isArray(value.blockers),
    "invalid-maintenance-receipt",
  );
  for (const blocker of value.blockers) {
    requireCondition(
      blocker &&
        typeof blocker === "object" &&
        Object.keys(blocker).sort().join(",") === "id,kind" &&
        typeof blocker.kind === "string" &&
        typeof blocker.id === "string",
      "invalid-maintenance-receipt",
    );
  }
  return value;
}

export async function pause(cfg: Record<string, any>, paused = true): Promise<void> {
  const result = await operator(cfg, "/operator/pause", { paused });
  requireCondition(result?.paused === paused && result?.acknowledged === true, "pause-not-acknowledged");
}

export async function unknownInvoiceCount(cfg: Record<string, any>): Promise<number> {
  const value = await operator(cfg, "/operator/status");
  const count = value?.unknown_payment_history;
  requireCondition(
    typeof count === "number" && Number.isInteger(count) && count >= 0 && value?.acknowledged === true && value?.paused === true,
    "unknown-history-status-required",
  );
  return count;
}

/** A complete remote controller read can take longer than local startup.
 * Retry the entire read once after a completed refusal, with fresh store
 * state. A timed-out child or a mismatched binding gets no extra attempt. */
export async function waitForPausedStart<A>(read: () => Promise<A>, refusal: () => string,
    now = () => performance.now()): Promise<A> {
  const deadline = now() + 30_000;
  let extended = false;
  for (;;) {
    try { return await read(); }
    catch (error) {
      if (error instanceof Refused &&
          (error.code === "recovery-prepared-unbound" || error.code === "recovery-issuance-unbound")) throw error;
      if (now() >= deadline) {
        requireCondition(!extended && error instanceof Refused && error.code === "controller-not-ready", refusal());
        extended = true;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

export function lifecycle(cfg: Record<string, any>, release: string, name: "preflight" | "reconcile" | "controllerReadiness", updater?: number): Record<string, any> {
  const raw = command(expand(cfg, release, cfg.commands[name]), name === "reconcile" ?
    { cwd: release, timeout: reconcileSeconds, updater } : {
      cwd: release, timeout: 300,
      ...(name === "controllerReadiness" && { exitRefusals: new Map([
        [2, "controller-not-ready"], [3, "recovery-prepared-unbound"],
      ]) }),
    });
  const value = JSON.parse(raw.toString("utf8"));
  requireCondition(value !== null && typeof value === "object" && !Array.isArray(value), "invalid-lifecycle-response");
  if (name === "preflight") {
    requireCondition(value.ready === true && value.network === cfg.network, "host-not-ready");
  } else if (name === "reconcile") {
    requireCondition(value.acknowledged === true, "reconciliation-not-acknowledged");
  } else {
    requireCondition(value.ready === true && value.acknowledged === true, "controller-not-ready");
  }
  return value;
}
