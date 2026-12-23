import assert from "node:assert/strict";
import { execFile, spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { journalAppend, journalRead } from "./journals.ts";
import { snapshotGet, snapshotPut } from "./snapshots.ts";
import { RecoveryClient, type RecoveryClientConfig, sha } from "./transport.ts";

const here = dirname(fileURLToPath(import.meta.url));

function command(binary: string, args: string[]): string;
function command(binary: string, args: string[], options: SpawnSyncOptions & { encoding: "buffer" }): Buffer;
function command(binary: string, args: string[], options: SpawnSyncOptions = {}): string | Buffer {
  const p = spawnSync(binary, args, { timeout: 30_000, encoding: "utf8", ...options });
  assert.equal(p.status, 0, String(p.stderr || p.stdout));
  return typeof p.stdout === "string" ? p.stdout.trim() : p.stdout;
}

function append(client: RecoveryClient, sequence: number, bytes: Buffer, stream: "store" | "controller" = "store") {
  return journalAppend(client, { op: "journal-append", stream, sequence, sha256: sha(bytes), data: bytes.toString("base64") });
}

test("actual OpenSSH pins the host, preserves encrypted recovery after seller loss and refuses outage", { timeout: 60_000 }, async t => {
  const fixture = mkdtempSync(join(tmpdir(), "subspace-ssh-fixture-"));
  const name = "subspace-recovery-ssh-" + randomBytes(6).toString("hex");
  let started = false;
  t.after(() => {
    if (started) command("docker", ["rm", "--force", name]);
    rmSync(fixture, { recursive: true, force: true });
  });
  const server = join(fixture, "server");
  mkdirSync(server, { mode: 0o755 });
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    const socket = createServer();
    socket.on("error", rejectPort);
    socket.listen(0, "127.0.0.1", () => {
      const addr = socket.address();
      const number = typeof addr === "object" && addr ? addr.port : 0;
      socket.close(() => resolvePort(number));
    });
  });
  for (const key of ["client", "wrong-host"]) {
    command("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", join(fixture, key)]);
  }
  command("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", join(server, "host")]);
  writeFileSync(join(server, "client.pub"), readFileSync(join(fixture, "client.pub")), { mode: 0o644 });
  // The container's unprivileged recovery user needs the public fixture key
  // even under umask 077. The parent directory stays private on the host.
  chmodSync(server, 0o755);
  chmodSync(join(server, "client.pub"), 0o644);
  const sshConfig =
    [
      "Port " + port,
      "ListenAddress 127.0.0.1",
      "HostKey /fixture/host",
      "PidFile /tmp/sshd.pid",
      "AuthorizedKeysFile /fixture/client.pub",
      "StrictModes no",
      "UsePAM no",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "AuthenticationMethods publickey",
      "AllowUsers recovery",
      "DisableForwarding yes",
      "PermitTTY no",
      "PermitUserEnvironment no",
      "LogLevel ERROR",
      "ForceCommand /usr/local/bin/node /code/helper.ts --root /recovery --installation fixture-installation",
    ].join("\n") + "\n";
  writeFileSync(join(server, "sshd_config"), sshConfig, { mode: 0o600 });
  command("docker", [
    "run",
    "--detach",
    "--rm",
    "--name",
    name,
    "--network",
    "host",
    "--mount",
    "type=bind,source=" + server + ",target=/fixture,readonly",
    "--mount",
    "type=bind,source=" + join(here, "../recovery") + ",target=/code,readonly",
    "--mount",
    "type=bind,source=" + process.execPath + ",target=/usr/local/bin/node,readonly",
    "subspace-recovery-ssh-fixture:20261112",
  ]);
  started = true;
  const publicHost = readFileSync(join(server, "host.pub"), "utf8").split(" ").slice(0, 2).join(" ");
  const knownHosts = join(fixture, "known-hosts");
  writeFileSync(knownHosts, `[127.0.0.1]:${port} ${publicHost}\n`, { mode: 0o600 });
  const encryptionKey = join(fixture, "encryption-key");
  writeFileSync(encryptionKey, randomBytes(32), { mode: 0o600 });
  const config: RecoveryClientConfig = {
    version: 1,
    installation: "fixture-installation",
    host: "127.0.0.1",
    port,
    user: "recovery",
    knownHostsFile: knownHosts,
    identityFile: join(fixture, "client"),
    encryptionKeyFile: encryptionKey,
    connectTimeoutSeconds: 2,
    operationTimeoutSeconds: 5,
  };
  let lastFailure: unknown;
  const client = new RecoveryClient(config, (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts);
    if (result.status !== 0) {
      lastFailure = { status: result.status, stdout: result.stdout?.toString(), stderr: result.stderr?.toString() };
    }
    return result;
  });
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      client.probe();
      ready = true;
      break;
    } catch {
      await new Promise(resolveWait => setTimeout(resolveWait, 100));
    }
  }
  if (!ready) {
    assert.fail(JSON.stringify({ lastFailure }) + command("docker", ["logs", name]));
  }
  const configFile = join(fixture, "recovery.json");
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const cli = spawnSync(process.execPath, [join(here, "client.ts"), "--config", configFile], {
    input: JSON.stringify({ op: "probe" }),
    timeout: 10_000,
    encoding: "utf8",
  });
  assert.equal(cli.status, 0);
  assert.equal(cli.stderr, "");
  assert.equal(JSON.parse(cli.stdout).ok, true);
  const journalBytes = Buffer.from("fixture historical payment attribution");
  append(client, 1, journalBytes);
  append(client, 1, Buffer.from(JSON.stringify({ seq: 1, kind: "fixture_controller_intent" })), "controller");
  const applicationSource = process.env.SUBSPACE_PACKAGE_APPLICATION_SOURCE || join(here, "../..");
  const controllerDriver = [
    'import { pathToFileURL } from "node:url";',
    'import { join } from "node:path";',
    'import { once } from "node:events";',
    "const [appRoot, cfgFile, clientFile, nodeBin] = process.argv.slice(1);",
    'const { RecoveryCommand } = await import(pathToFileURL(join(appRoot, "ts/src/storage/ssh-journal.ts")).href);',
    'const { RemoteControllerJournal } = await import(pathToFileURL(join(appRoot, "ts/src/controller/journal.ts")).href);',
    "for (const expected of [2, 3]) {",
    'if (expected === 3) await once(process.stdin, "data");',
    "const journal = new RemoteControllerJournal(new RecoveryCommand(nodeBin, clientFile, cfgFile));",
    'journal.appendEvent("fixture_ts_controller", { value: "fixture" });',
    "const entries = journal.entries();",
    'if (entries.length !== expected) throw Error("unexpected controller sequence " + entries.length);',
    "console.log(JSON.stringify({ ok: true, sequence: entries.length }));",
    "}",
  ].join("\n");
  // Load the real application once before holding the protocol lock. A cold
  // module import can outlast the lock and leave concurrency untested. Each
  // append still opens an independent controller journal and recovery command.
  const controller = promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", controllerDriver, applicationSource, configFile, join(here, "client.ts"), process.execPath],
    { encoding: "utf8" },
  );
  t.after(() => { if (controller.child.exitCode === null) controller.child.kill(); });
  const first = await Promise.race([
    once(controller.child.stdout!, "data", { signal: AbortSignal.timeout(30_000) }),
    controller.then(() => assert.fail("controller exited before contention")),
  ]);
  assert.equal(JSON.parse(first[0].toString()).sequence, 2);

  // Hold the real remote protocol lock while both shipped client boundaries
  // arrive. Neither may mistake ordinary concurrency for a lost append.
  const holder = spawn(
    "docker",
    ["exec", "-i", name, "/usr/bin/flock", "--exclusive", "/recovery/.protocol.lock", "/bin/sh", "-c", "echo held; head -c 1 >/dev/null"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const holderExit = once(holder, "exit");
  try {
    assert.equal((await once(holder.stdout, "data"))[0].toString().trim(), "held");
    const read = promisify(execFile)(process.execPath, [join(here, "client.ts"), "--config", configFile], {
      timeout: 15_000,
      encoding: "utf8",
    });
    read.child.stdin!.end(JSON.stringify({ op: "journal-read", stream: "store", after: 0, limit: 1 }));
    const deadline = setTimeout(() => controller.child.kill(), 15_000);
    controller.child.stdin!.end("continue");
    const outcomes = Promise.allSettled([read, controller.finally(() => clearTimeout(deadline))]);
    await new Promise(resolveWait => setTimeout(resolveWait, 400));
    assert.equal(read.child.exitCode, null);
    assert.equal(controller.child.exitCode, null);
    holder.stdin.end("x");
    const results = await outcomes;
    for (const result of results) {
      assert.equal(result.status, "fulfilled", result.status === "rejected" ? String(result.reason) : "");
    }
    const r0 = results[0] as PromiseFulfilledResult<{ stdout: string }>;
    const r1 = results[1] as PromiseFulfilledResult<{ stdout: string }>;
    const storeResult = JSON.parse(r0.value.stdout);
    assert.equal(storeResult.ok, true);
    assert.equal(storeResult.head, 1);
    assert.deepEqual(Buffer.from(storeResult.entries[0].data, "base64"), journalBytes);
    assert.deepEqual(r1.value.stdout.trim().split("\n").map(line => JSON.parse(line).sequence), [2, 3]);
    assert.equal(journalRead(client, "controller", 0).head, 3);
  } finally {
    if (!holder.stdin.destroyed && !holder.stdin.writableEnded) holder.stdin.end("x");
    const [status] = await holderExit;
    assert.equal(status, 0);
  }

  const seller = join(fixture, "seller");
  mkdirSync(seller, { mode: 0o700 });
  const files: Record<string, Buffer> = {
    "registry.db": Buffer.from("fixture application history"),
    "controller.db": Buffer.from("fixture controller history"),
    "subs/@test10000/@test10000.sdb": Buffer.from("fixture native tree bytes"),
    "subs/@test10000/@test10000.8192.hidx.sqlite": Buffer.from("fixture native index bytes"),
    "subs/@test10000/subs.db": Buffer.from("fixture native database bytes"),
  };
  const manifest: { label: string; store_journal: number; controller_journal: number; files: Record<string, string> } = {
    label: "fixture",
    store_journal: 1,
    controller_journal: 1,
    files: {},
  };
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(seller, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(seller, path), bytes, { mode: 0o600 });
    manifest.files[path] = sha(bytes);
  }
  writeFileSync(join(seller, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
  snapshotPut(client, { op: "snapshot-put", snapshot: "001-fixture", kind: "checkpoint", directory: seller });
  rmSync(seller, { recursive: true });
  const target = join(fixture, "replacement-seller");
  snapshotGet(client, { op: "snapshot-get", snapshot: "001-fixture", directory: target });
  for (const [path, bytes] of Object.entries(files)) assert.deepEqual(readFileSync(join(target, path)), bytes);
  assert.deepEqual(Buffer.from(journalRead(client, "store", 0).entries[0]!.data, "base64"), journalBytes);
  const wrongKnownHosts = join(fixture, "wrong-known-hosts");
  const wrongPublic = readFileSync(join(fixture, "wrong-host.pub"), "utf8").split(" ").slice(0, 2).join(" ");
  writeFileSync(wrongKnownHosts, `[127.0.0.1]:${port} ${wrongPublic}\n`, { mode: 0o600 });
  const wrongClient = new RecoveryClient({ ...config, knownHostsFile: wrongKnownHosts });
  assert.throws(() => append(wrongClient, 2, Buffer.from("must not append")), { code: "host-key-rejected" });
  assert.equal(journalRead(client, "store", 1).entries.length, 0);
  const encrypted = command("docker", ["exec", name, "cat", "/recovery/store/0000000000000001.json"], { encoding: "buffer" });
  assert(!encrypted.includes(journalBytes));

  // Generated component throughput. This is not the complete 10,000-order replay gate.
  const prepared = join(fixture, "prepared");
  mkdirSync(prepared, { mode: 0o700 });
  for (let sequence = 2; sequence <= 10_000; sequence++) {
    const bytes = Buffer.from(JSON.stringify({ sequence, order: "fixture-order-" + sequence, value: "x".repeat(512) }));
    writeFileSync(
      join(prepared, String(sequence).padStart(16, "0") + ".json"),
      client.encrypt(Buffer.concat([Buffer.from("J1\0"), bytes]), "journal:store:" + sequence),
      { mode: 0o600 },
    );
  }
  command("docker", ["cp", prepared + "/.", name + ":/recovery/store/"]);
  command("docker", ["exec", name, "chown", "-R", "recovery:recovery", "/recovery/store"]);
  command("docker", ["exec", name, "sync", "-f", "/recovery/store"]);
  let lastReadProcess: { elapsedMs: number; status: number | null; signal: string | null; errorCode: string | null; stderr: string } | null = null;
  // Match the shipped profile's 30-second per-operation limit for large page reads while keeping the 60-second total read cap.
  const pagingClient = new RecoveryClient({ ...config, operationTimeoutSeconds: 30 }, (cmd, args, opts) => {
    const start = performance.now();
    const child = spawnSync(cmd, args, opts);
    lastReadProcess = {
      elapsedMs: Math.round(performance.now() - start),
      status: child.status,
      signal: child.signal,
      errorCode: (child.error as NodeJS.ErrnoException | undefined)?.code ?? null,
      stderr: child.stderr?.toString("utf8").slice(-4096) ?? "",
    };
    return child;
  });
  const begin = performance.now();
  let after = 0;
  let pages = 0;
  while (after < 10_000) {
    lastReadProcess = null;
    const readStarted = performance.now();
    try {
      const page = journalRead(pagingClient, "store", after, 1024);
      t.diagnostic(
        JSON.stringify({
          operation: "journal-read",
          after,
          pages,
          entries: page.entries.length,
          elapsedMs: Math.round(performance.now() - readStarted),
          sshMs: (lastReadProcess as { elapsedMs?: number } | null)?.elapsedMs,
        }),
      );
      after += page.entries.length;
      pages++;
    } catch (error) {
      t.diagnostic(
        JSON.stringify({
          operation: "journal-read",
          after,
          pages,
          elapsedMs: Math.round(performance.now() - readStarted),
          ssh: lastReadProcess,
        }),
      );
      throw error;
    }
  }
  const milliseconds = Math.round(performance.now() - begin);
  t.diagnostic(JSON.stringify({ generatedEncryptedEntries: after, pages, milliseconds }));
  assert(milliseconds < 60_000);
  command("docker", ["stop", "--time", "2", name]);
  started = false;
  assert.throws(() => append(client, 10_001, Buffer.from("unacknowledged fixture")), { code: "transport-unavailable" });
});
