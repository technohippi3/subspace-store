/** Fetch and SHA-256-verify the pinned Bitcoin Core binaries for isolated regtest qualification. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const REGTEST_DIR = join(REPO_ROOT, "regtest");
const PINS_FILE = join(REGTEST_DIR, "pins.env");
const CACHE_DIR = join(REGTEST_DIR, ".cache");
const BIN_DIR = join(CACHE_DIR, "bin");
const DL_DIR = join(CACHE_DIR, "dl");

interface BitcoinPins {
  readonly version: string;
  readonly tarball: string;
  readonly url: string;
  readonly sha256: string;
}

function readPins(path: string): BitcoinPins {
  const values = new Map<string, string>();
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const version = values.get("BITCOIN_VERSION") ?? "";
  const tarball = values.get("BITCOIN_TARBALL") ?? "";
  const url = values.get("BITCOIN_URL") ?? "";
  const sha256 = values.get("BITCOIN_SHA256") ?? "";
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(version)) throw Error("invalid BITCOIN_VERSION in regtest/pins.env");
  if (!/^[a-zA-Z0-9._-]+$/.test(tarball)) throw Error("invalid BITCOIN_TARBALL in regtest/pins.env");
  if (!url.startsWith("https://")) throw Error("BITCOIN_URL must use HTTPS");
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw Error("invalid BITCOIN_SHA256 in regtest/pins.env");
  return { version, tarball, url, sha256 };
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isPinned(binDir: string, version: string): boolean {
  const bitcoind = join(binDir, "bitcoind");
  const bitcoinCli = join(binDir, "bitcoin-cli");
  if (!isExecutable(bitcoind) || !isExecutable(bitcoinCli)) return false;
  try {
    const firstLine = execFileSync(bitcoind, ["-conf=/dev/null", "-version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/)[0] ?? "";
    const match = /v(\d+(?:\.\d+)+)/.exec(firstLine);
    return match !== null && (match[1] === version || match[1] === `${version}.0`);
  } catch {
    return false;
  }
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function main(): Promise<void> {
  const pins = readPins(PINS_FILE);
  mkdirSync(BIN_DIR, { recursive: true });
  mkdirSync(DL_DIR, { recursive: true });

  if (isPinned(BIN_DIR, pins.version)) return;

  const tarballPath = join(DL_DIR, pins.tarball);
  if (!existsSync(tarballPath)) {
    const tempDir = mkdtempSync(join(DL_DIR, "bitcoin-download-"));
    const partialPath = join(tempDir, pins.tarball);
    try {
      const response = await fetch(pins.url, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw Error(`failed to fetch Bitcoin Core (${response.status})`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== pins.sha256) {
        throw Error(`downloaded Bitcoin Core digest mismatch: expected ${pins.sha256}, got ${digest}`);
      }
      writeFileSync(partialPath, bytes);
      renameSync(partialPath, tarballPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const cachedDigest = sha256File(tarballPath);
  if (cachedDigest !== pins.sha256) {
    throw Error(`cached Bitcoin Core digest mismatch: expected ${pins.sha256}, got ${cachedDigest}`);
  }

  execFileSync("tar", ["-xzf", tarballPath, "-C", DL_DIR], { stdio: "inherit" });
  for (const name of ["bitcoind", "bitcoin-cli"] as const) {
    const src = join(DL_DIR, `bitcoin-${pins.version}`, "bin", name);
    const dst = join(BIN_DIR, name);
    copyFileSync(src, dst);
    chmodSync(dst, 0o755);
  }

  if (!isPinned(BIN_DIR, pins.version)) {
    throw Error("installed Bitcoin Core does not match regtest/pins.env");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
