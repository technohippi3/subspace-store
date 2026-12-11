/** Installer-owned service preparation, user provisioning and systemctl control. */
import { chownSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  command,
  ID,
  jsonFile,
  lookupPasswdUser,
  paths,
  publicDirectory,
  requireCondition,
  requirePasswdUser,
  sharedLock,
  syncDirectory,
} from "./common.ts";

const UNIT_DIRECTORY = "/usr/lib/systemd/system";

export function unit(cfg: Record<string, any>, role: string): string {
  return `subspace-${cfg.installation}-${role}.service`;
}

export function control(
  cfg: Record<string, any>,
  operation: string,
  roles: readonly string[] = ["proxy", "store", "subs"],
): void {
  command(["/usr/bin/systemctl", operation, ...roles.map(r => unit(cfg, r))], { timeout: 40 });
}

export function stopped(cfg: Record<string, any>): void {
  for (const role of ["store", "subs", "proxy"]) {
    const res = command(["/usr/bin/systemctl", "show", unit(cfg, role), "--property=MainPID", "--value"]);
    requireCondition(res.toString("utf8").trim() === "0", "writer-still-active");
  }
}

export function prepare(cfg: Record<string, any>, release: string): string[] {
  requireCondition((process.geteuid?.() ?? -1) === 0, "root-required");
  for (const service of Object.values<Record<string, any>>(cfg.services)) {
    if (!lookupPasswdUser(service.user)) {
      command(["/usr/sbin/useradd", "--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", service.user]);
    }
    requireCondition(requirePasswdUser(service.user).uid !== 0);
  }
  if (!lookupPasswdUser("subspace-secrets")) {
    command(["/usr/sbin/useradd", "--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", "subspace-secrets"]);
  }
  const base = String(cfg.baseDirectory);
  publicDirectory(base, { parents: true, existOk: true });
  const state = paths(cfg);
  publicDirectory(dirname(state.lock), { existOk: true });
  for (const name of ["lock", "subsLock"] as const) {
    sharedLock(state[name]);
  }
  for (const name of ["receipt", "latch"] as const) {
    const info = lstatSync(state[name], { throwIfNoEntry: false });
    requireCondition(!info || !info.isSymbolicLink(), "unsafe-lifecycle-state");
  }
  mkdirSync(state.checkpoints, { recursive: true, mode: 0o700 });
  const runtime = jsonFile(cfg.storeConfig);
  const runner = jsonFile(cfg.runnerConfig);
  const targets: readonly [string, string][] = [
    ["store", dirname(String(runtime.database))],
    ["store", String(runner.controller.dir)],
    ["store", String(runner.controller.snapshot_dir)],
    ["subs", String(runner.subs.data_dir)],
  ];
  for (const [role, dir] of targets) {
    const user = requirePasswdUser(cfg.services[role].user);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chownSync(dir, user.uid, user.gid);
    }
    const info = lstatSync(dir);
    requireCondition(info.isDirectory() && !info.isSymbolicLink() && info.uid === user.uid, "persistent-data-owner-mismatch");
  }
  publicDirectory(cfg.releaseDirectory, { parents: true, existOk: true });
  publicDirectory(dirname(String(cfg.currentPath)), { parents: true, existOk: true });
  const secrets = jsonFile(cfg.secretsConfig);
  const secretRoot = String(secrets.outputRoot);
  const parts = secretRoot.split("/").filter(Boolean);
  requireCondition(
    isAbsolute(secretRoot) && parts[0] === "run" && parts.length >= 2 && parts.slice(1).every(p => ID.test(p)),
    "runtime-storage-required",
  );
  mkdirSync(secretRoot, { recursive: true, mode: 0o700 });
  const secretIdentity = requirePasswdUser("subspace-secrets");
  chownSync(secretRoot, secretIdentity.uid, secretIdentity.gid);

  // Render units via the release's units.ts renderer
  const renderedRaw = command(
    [
      join(release, "bin/node"),
      join(release, "native/units.ts"),
      "render",
      "--config",
      String(cfg._file),
      "--secrets-config",
      String(cfg.secretsConfig),
      "--secrets-stdin",
      "--release",
      release,
    ],
    { input: Buffer.from(JSON.stringify(secrets)) },
  );
  const rendered = JSON.parse(renderedRaw.toString("utf8")) as Record<string, string>;
  for (const [name, text] of Object.entries(rendered)) {
    writeFileSync(join(UNIT_DIRECTORY, name), text);
  }
  syncDirectory(UNIT_DIRECTORY);
  command(["/usr/bin/systemctl", "daemon-reload"]);
  return Object.keys(rendered);
}
