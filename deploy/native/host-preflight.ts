/** Pinned local binaries, explicit wallets and coherent indexed native nodes. */
import { spawnSync } from "node:child_process";
import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { createHash as hash256 } from "node:crypto";
import { request as httpRequest } from "node:http";
import { dirname } from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { protectedFile } from "./fetch-secrets.ts";
import { installationConfig, readJsonFile, require } from "./service-launch.ts";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commandOutput(argumentsList: string[]): Buffer {
  const result = spawnSync(argumentsList[0]!, argumentsList.slice(1), { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  require(!result.error && result.status === 0);
  return Buffer.from(result.stdout ?? []);
}

function digestFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const digest = hash256("sha256"), bytes = Buffer.alloc(1024 * 1024);
    for (;;) {
      const count = readSync(fd, bytes, 0, bytes.length, null);
      if (count === 0) break;
      digest.update(bytes.subarray(0, count));
    }
    return digest.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function asciiTrim(bytes: Buffer): Buffer {
  let start = 0, end = bytes.length;
  const whitespace = new Set([9, 10, 11, 12, 13, 32]);
  while (start < end && whitespace.has(bytes[start]!)) start += 1;
  while (end > start && whitespace.has(bytes[end - 1]!)) end -= 1;
  return bytes.subarray(start, end);
}

function quotePython(value: string): string {
  let result = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const character = String.fromCharCode(byte);
    result += /[A-Za-z0-9_.\-~]/.test(character) ? character : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return result;
}

function localEndpoint(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw Error("refused");
  }
  const hostname = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]") ? parsed.hostname.slice(1, -1) : parsed.hostname;
  require(parsed.protocol === "http:" && (hostname === "127.0.0.1" || hostname === "::1") && !parsed.username && !parsed.password && !parsed.search && !parsed.hash);
}

export async function rpc(url: string, cookie: string, method: string, parameters?: unknown[], wallet?: string): Promise<any> {
  localEndpoint(url);
  const token = protectedFile(cookie, 4096);
  require(token.length >= 1 && token.length <= 4096);
  const endpoint = url.replace(/\/+$/, "") + (wallet === undefined ? "" : `/wallet/${quotePython(wallet)}`);
  const body = JSON.stringify({ jsonrpc: "2.0", id: "preflight", method, params: parameters ?? [] });
  const raw = await new Promise<Buffer>((resolveResponse, rejectResponse) => {
    const chunks: Buffer[] = [];
    let size = 0, oversize = false;
    const request = httpRequest(endpoint, {
      method: "POST",
      headers: { authorization: `Basic ${asciiTrim(token).toString("base64")}`, "content-type": "application/json", "accept-encoding": "identity" },
      timeout: 5000,
    }, response => {
      if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
        request.destroy(Error("refused"));
        return;
      }
      response.on("data", chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          oversize = true;
          request.destroy(Error("refused"));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.on("end", () => {
        if (!oversize) resolveResponse(Buffer.concat(chunks));
      });
    });
    request.once("timeout", () => request.destroy(Error("refused")));
    request.once("error", rejectResponse);
    request.end(body);
  });
  const value: unknown = JSON.parse(raw.toString("utf8"));
  // Core's JSON-RPC 2.0 replies omit `error` on success; 1.1 replies carry `error: null`.
  require(object(value) && (!Object.hasOwn(value, "error") || value.error === null) && Object.hasOwn(value, "result"));
  return value.result;
}

function checkedRuntime(path: string): Record<string, any> {
  const value: unknown = readJsonFile(path);
  require(object(value));
  return value as Record<string, any>;
}

export async function preflight(value: ReturnType<typeof installationConfig>, releaseInput?: string): Promise<{ ready: true; network: string }> {
  const release = releaseInput ?? dirname(dirname(realpathSync(process.argv[1]!)));
  const profile: unknown = readJsonFile(`${release}/native-artifacts.json`);
  require(object(profile) && object(profile.artifacts));
  const openssl = commandOutput(["/usr/bin/openssl", "version"]).toString("utf8").trim().split(/\s+/);
  require(openssl[1]?.split(".")[0] === "3");
  for (const artifact of Object.values<Record<string, any>>(profile.artifacts as Record<string, Record<string, any>>)) {
    require(object(artifact) && typeof artifact.path === "string" && typeof artifact.sha256 === "string");
    const binary = `${release}/${artifact.path}`;
    const named = lstatSync(binary, { throwIfNoEntry: false });
    require(named?.isFile() === true && !named.isSymbolicLink() && digestFile(binary) === artifact.sha256);
    const fd = openSync(binary, constants.O_RDONLY | constants.O_NOFOLLOW);
    let elf = false;
    try {
      const magic = Buffer.alloc(4);
      elf = readSync(fd, magic, 0, 4, 0) === 4 && magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    } finally {
      closeSync(fd);
    }
    if (elf) require(!commandOutput(["/usr/bin/ldd", binary]).includes("not found"));
  }
  require(commandOutput([`${release}/bin/node`, "--version"]).toString("utf8").trim() === "v24.14.0");
  const runtime = checkedRuntime(value.storeConfig), runner = checkedRuntime(value.runnerConfig);
  require(runtime.version === 2 && (runtime.network === "main" || runtime.network === "regtest") && runtime.network === (value.network === "mainnet" ? "main" : "regtest"));
  const nativeRpc = object(value.nativeRpc) ? value.nativeRpc : {};
  const core = object(nativeRpc.core) ? nativeRpc.core as Record<string, any> : runtime.core;
  require(object(core) && typeof core.url === "string" && typeof core.cookiePath === "string" && typeof core.wallet === "string");
  const chain = await rpc(core.url, core.cookiePath, "getblockchaininfo");
  require(chain.chain === runtime.network && chain.initialblockdownload === false);
  require(Number.isInteger(chain.blocks) && chain.headers === chain.blocks && typeof chain.bestblockhash === "string");
  require((await rpc(core.url, core.cookiePath, "getnetworkinfo")).version === 310200);
  require((await rpc(core.url, core.cookiePath, "getmempoolinfo")).loaded === true);
  require(await rpc(core.url, core.cookiePath, "getblockhash", [0]) === runtime.installation.genesis);
  const wallet = await rpc(core.url, core.cookiePath, "getwalletinfo", undefined, core.wallet);
  require(wallet.walletname === core.wallet && wallet.descriptors === true && wallet.private_keys_enabled === true && wallet.scanning === false);
  require(object(wallet.lastprocessedblock) && wallet.lastprocessedblock.height === chain.blocks && wallet.lastprocessedblock.hash === chain.bestblockhash);
  const descriptors = await rpc(core.url, core.cookiePath, "listdescriptors", [false], core.wallet);
  require(descriptors.wallet_name === core.wallet && Array.isArray(descriptors.descriptors));
  const expressions = descriptors.descriptors.map((row: unknown) => object(row) ? row.desc : undefined);
  require(expressions.length >= 1 && expressions.length <= 1000 && expressions.every((desc: unknown) =>
    typeof desc === "string" && desc.length >= 1 && desc.length <= 16384 && [...desc].every(character => {
      const code = character.codePointAt(0)!;
      return code >= 32 && code <= 126;
    })) && new Set(expressions).size === expressions.length);
  const observed = hash256("sha256").update(JSON.stringify([...expressions].sort()), "utf8").digest("hex");
  require(observed === runtime.installation.descriptorHash);
  const spaced = object(nativeRpc.spaced) ? nativeRpc.spaced as Record<string, any> : { url: runner.spaced?.url, cookiePath: runner.spaced?.cookie_file };
  require(typeof spaced.url === "string" && typeof spaced.cookiePath === "string");
  const info = await rpc(spaced.url, spaced.cookiePath, "getserverinfo");
  require(info.network === value.network);
  require(object(info.tip) && info.tip.hash === chain.bestblockhash && info.tip.height === chain.blocks);
  const header = await rpc(core.url, core.cookiePath, "getblockheader", [info.tip.hash]);
  require(typeof header.confirmations === "number" && header.confirmations >= 1);
  const operatorWallet = await rpc(spaced.url, spaced.cookiePath, "walletgetinfo", [runner.controller.operator_wallet]);
  require(operatorWallet.tip === header.height);
  if (value.network === "mainnet") {
    const indexes = await rpc(core.url, core.cookiePath, "getindexinfo");
    require(object(indexes.txindex) && indexes.txindex.synced === true);
    require(object(runner.public_pilot) && runner.public_pilot.version === 1 && runner.store?.implementation === "typescript" && !Object.hasOwn(runner, "private_purchase"));
  }
  const after = await rpc(core.url, core.cookiePath, "getblockchaininfo");
  require(after.bestblockhash === chain.bestblockhash && after.blocks === chain.blocks && after.headers === chain.blocks && after.initialblockdownload === false);
  return { ready: true, network: value.network };
}

function pythonJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
  if (object(value)) return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`).join(", ")}}`;
  return JSON.stringify(value);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = args.length === 2 && args[0] === "--config" ? args[1] : args.length === 1 && args[0]!.startsWith("--config=") ? args[0]!.slice("--config=".length) : undefined;
  require(typeof config === "string" && config.length > 0);
  const result = await preflight(installationConfig(config));
  process.stdout.write(`${pythonJson(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then(() => {}, () => {
    process.stdout.write('{"ready": false, "code": "native-host-preflight-refused"}\n');
    process.exitCode = 2;
  });
}
