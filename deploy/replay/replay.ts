#!/usr/bin/env node
/** Execute a fresh actual application 10,000-order encrypted SSH replay. */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative as relativePath, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DRAFT, Hosts, run, write } from "../systemd-fixture/fixtures.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (cur: string) => {
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) out.push(full);
    }
  };
  visit(dir);
  return out.sort();
}

export async function replay(repositoryInput: string, paidHistory = false): Promise<void> {
  const label = paidHistory ? "paid-180d" : "O149";
  const workload = paidHistory ? ["--paid-history"] : [];
  const repository = resolve(repositoryInput);
  const host = await Hosts.create({ enableApi: false, enableNative: false });
  try {
    const source = join(host.root, "source/ts");
    mkdirSync(join(source, "test/production"), { recursive: true });
    cpSync(join(repository, "ts/src"), join(source, "src"), { recursive: true });
    for (const name of ["package.json", "package-lock.json"]) {
      copyFileSync(join(repository, "ts", name), join(source, name));
    }
    copyFileSync(
      join(repository, "ts/test/production/application-fixture.ts"),
      join(source, "test/production/application-fixture.ts"),
    );
    copyFileSync(join(repository, "ts/test/fixtures/pinned-effect.ts"), join(source, "pinned-effect.ts"));
    for (const name of ["prepare.ts", "run.ts", "timing.mts", "client-timing.mts"]) {
      copyFileSync(join(HERE, name), join(source, name));
    }

    const npmBin = existsSync(join(dirname(process.execPath), "npm"))
      ? join(dirname(process.execPath), "npm")
      : "npm";
    const npmEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    const npmRes = spawnSync(npmBin, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: source,
      env: npmEnv,
      timeout: 300_000,
    });
    if (npmRes.status !== 0) {
      throw Error(`locked replay dependency preparation failed: ${(npmRes.stderr ?? Buffer.alloc(0)).toString("utf8")}`);
    }

    const hashes: Record<string, string> = {};
    for (const full of walkFiles(join(repository, "ts/src"))) {
      const rel = relativePath(repository, full).split("\\").join(posix.sep);
      hashes[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }

    const gitRes = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8", timeout: 10_000 });
    const commit = (gitRes.stdout ?? "").trim() || "source-snapshot";

    const cfg = {
      version: 1,
      installation: "fixture",
      host: "127.0.0.1",
      port: host.recoveryPort,
      user: "recovery",
      knownHostsFile: join(host.root, "known-hosts"),
      identityFile: host.clientKey,
      encryptionKeyFile: join(host.root, "encryption.key"),
      connectTimeoutSeconds: 2,
      operationTimeoutSeconds: 30,
    };
    write(cfg.knownHostsFile, host.known.replace("10.0.2.2", "127.0.0.1"), 0o600);
    write(cfg.encryptionKeyFile, randomBytes(32), 0o600);
    const cfgFile = join(host.root, "recovery.json");
    write(cfgFile, cfg, 0o600);

    const node = process.env.SUBSPACE_PACKAGE_NODE ?? process.execPath;
    if (!isAbsolute(node)) throw Error("pinned replay child Node executable unavailable");
    const nodeVersion = (spawnSync(node, ["--version"], { encoding: "utf8", timeout: 10_000 }).stdout ?? "").trim();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SUBSPACE_PACKAGE_CLIENT_DIRECTORY: join(DRAFT, "client"),
      SUBSPACE_PACKAGE_SOURCE_COMMIT: commit,
      SUBSPACE_PACKAGE_NODE: node,
    };

    const prepared = spawnSync(node, [join(source, "prepare.ts"), cfgFile, join(host.root, "ciphertext"), ...workload], {
      env,
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (prepared.status !== 0) {
      throw Error(
        `validated application-history preparation failed: ${(prepared.stderr ?? Buffer.alloc(0)).toString("utf8").slice(-2000)}`,
      );
    }
    const generation = JSON.parse(prepared.stdout.toString("utf8")) as Record<string, unknown>;

    run(["docker", "cp", `${join(host.root, "ciphertext")}/.`, `${host.remote}:/recovery`], { timeout: 60 });
    run(["docker", "exec", host.remote, "chown", "-R", "recovery:recovery", "/recovery"], { timeout: 60 });

    const preSyncScript = [
      'const fs = require("node:fs"), path = require("node:path");',
      'const files = [], dirs = ["/recovery"];',
      "const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { dirs.push(p); walk(p); } else if (e.isFile()) files.push(p); } };",
      'walk("/recovery");',
      "const noatime = fs.constants.O_NOATIME ?? 0o1000000;",
      "for (const f of files) { const fd = fs.openSync(f, fs.constants.O_RDONLY | noatime); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }",
      "for (const d of dirs.sort((a, b) => b.length - a.length)) { const fd = fs.openSync(d, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }",
    ].join(" ");
    run(["docker", "exec", host.remote, "/usr/local/bin/node", "-e", preSyncScript], { timeout: 180 });

    rmSync(join(host.root, "ciphertext"), { recursive: true, force: true });
    const target = join(host.root, "seller");
    mkdirSync(target, { mode: 0o700 });

    const began = performance.now();
    const child = spawn("timeout", ["180", node, join(source, "run.ts"), cfgFile, target, ...workload], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutAcc = "";
    let stderrAcc = "";
    let firstLine = null as string | null;
    let firstElapsedSec = 0;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutAcc += chunk;
      if (firstLine === null) {
        const nl = stdoutAcc.indexOf("\n");
        if (nl >= 0) {
          firstLine = stdoutAcc.slice(0, nl + 1);
          firstElapsedSec = (performance.now() - began) / 1000;
        }
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderrAcc += chunk;
    });

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExit(new Error("replay process exceeded outer timeout"));
      }, 185_000);
      child.once("close", code => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    const resolvedFirst: string | null = firstLine;
    const elapsedSec = resolvedFirst !== null ? firstElapsedSec : (performance.now() - began) / 1000;
    const first = resolvedFirst ?? "";
    const tail = resolvedFirst !== null ? stdoutAcc.slice(resolvedFirst.length) : stdoutAcc;

    if (exitCode !== 0) {
      const failure: Record<string, any> = {
        scope: (paidHistory ? "paid-180d " : "") + "fresh actual production restoreApplication over encrypted pinned OpenSSH",
        childNode: { executable: node, version: nodeVersion },
        wallMilliseconds: Math.round(elapsedSec * 1000),
        stdoutTail: (first + tail).slice(-4000),
        stderrTail: stderrAcc.slice(-4000),
      };
      const partial = join(target, "partial-timings.json");
      if (existsSync(partial)) {
        Object.assign(failure, JSON.parse(readFileSync(partial, "utf8")));
      }
      const failedCmd = failure.failedCommand ?? {};
      if (failedCmd.operation === "journal-read") {
        const sizeProbe = [
          'const fs = require("node:fs"), path = require("node:path");',
          "const [after, limit] = process.argv.slice(1).map(Number);",
          'const objects = fs.readdirSync("/recovery/store").filter(n => /^[0-9]{16}\\.json$/.test(n)).sort();',
          "let count = 0, size = 0;",
          "for (let i = 0; i < objects.slice(after, after + limit).length; i++) {",
          "  const name = objects[after + i];",
          '  if (name !== String(after + i + 1).padStart(16, "0") + ".json") throw new Error("gap");',
          '  const len = fs.statSync(path.join("/recovery/store", name)).size;',
          "  if (count > 0 && size + len > 8 * 1024 * 1024) break;",
          "  count++; size += len;",
          "}",
          "console.log(String(count));",
        ].join(" ");
        try {
          const probe = spawnSync(
            "docker",
            ["exec", host.remote, "/usr/local/bin/node", "-e", sizeProbe, String(failedCmd.after), String(failedCmd.limit)],
            { encoding: "utf8", timeout: 30_000 },
          );
          if (probe.status === 0 && /^\d+$/.test((probe.stdout ?? "").trim())) {
            failedCmd.expectedEntries = Number(probe.stdout.trim());
          }
        } catch {
          /* preserve original failure receipt */
        }
      }
      const output = process.env.SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY;
      if (output) {
        mkdirSync(output, { recursive: true });
        write(join(output, label + "-live-replay-failure.json"), failure);
        if (existsSync(partial)) {
          copyFileSync(partial, join(output, label + "-partial-timings.json"));
        }
      }
      throw Error(`actual production replay failed childNode=${nodeVersion}: ${stderrAcc.slice(-2000)}`);
    }

    const evidence = {
      scope: (paidHistory ? "paid-180d " : "") + "fresh actual production restoreApplication over encrypted pinned OpenSSH",
      source: generation,
      sourceHashes: hashes,
      childNode: { executable: node, version: nodeVersion },
      wallMilliseconds: Math.round(elapsedSec * 1000),
      ...(JSON.parse(first) as Record<string, unknown>),
      guard: JSON.parse(tail) as unknown,
      withinRestoreRequirement: elapsedSec < 60,
    };
    const output = process.env.SUBSPACE_PACKAGE_EVIDENCE_DIRECTORY;
    if (output) {
      mkdirSync(output, { recursive: true });
      write(join(output, label + "-live-replay.json"), evidence);
    }
    process.stdout.write(JSON.stringify(evidence) + "\n");
    if (elapsedSec >= 60) {
      throw Error("10,000-order restore exceeded one minute");
    }
  } finally {
    await host.close();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let sourceRoot: string | undefined;
  let paidHistory = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--source-root" && argv[i + 1]) sourceRoot = argv[++i];
    else if (argv[i] === "--paid-history") paidHistory = true;
    else throw Error("usage: replay.ts --source-root <path> [--paid-history]");
  }
  if (!sourceRoot) throw Error("usage: replay.ts --source-root <path> [--paid-history]");
  await replay(sourceRoot, paidHistory);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
