/** Generate the single supported native profile from explicit operator inputs. */
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { readJsonText, require } from "./service-launch.ts";

export const PROFILE = "existing-native-linux-x86_64-systemd255";
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  require(object(value) && Object.keys(value).sort().join() === keys.slice().sort().join());
}
class JsonNumber {
  readonly integer: boolean;
  readonly integerValue: bigint | null;
  readonly numberValue: number;

  readonly token: string;

  constructor(token: string) {
    this.token = token;
    this.integer = /^-?(?:0|[1-9]\d*)$/.test(token);
    this.integerValue = this.integer ? BigInt(token) : null;
    this.numberValue = Number(token);
  }
}

function integer(value: unknown, minimum = 0): value is JsonNumber {
  return value instanceof JsonNumber && value.integer && value.integerValue !== null && value.integerValue >= BigInt(minimum);
}

function parseJsonPreservingNumbers(text: string): unknown {
  let index = 0;
  function whitespace(): void {
    while (index < text.length && /^[ \t\r\n]$/.test(text[index]!)) index++;
  }
  function expect(character: string): void {
    require(text[index] === character);
    index++;
  }
  function parseString(): string {
    expect('"');
    let value = "";
    while (index < text.length) {
      const character = text[index++]!;
      if (character === '"') return value;
      if (character < "\x20") throw Error("invalid JSON string");
      if (character !== "\\") {
        value += character;
        continue;
      }
      const escape = text[index++];
      if (escape === undefined || !'"\\/bfnrtu'.includes(escape)) throw Error("invalid JSON escape");
      if (escape === "u") {
        const digits = text.slice(index, index + 4);
        require(/^[0-9a-fA-F]{4}$/.test(digits));
        value += String.fromCharCode(Number.parseInt(digits, 16));
        index += 4;
      } else {
        value += { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[escape]!;
      }
    }
    throw Error("unterminated JSON string");
  }
  function parseNumber(): JsonNumber {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
    require(match !== null && match[0].length > 0);
    index += match[0].length;
    return new JsonNumber(match[0]);
  }
  function parseArray(): unknown[] {
    expect("[");
    const value: unknown[] = [];
    whitespace();
    if (text[index] === "]") {
      index++;
      return value;
    }
    for (;;) {
      value.push(parseValue());
      whitespace();
      if (text[index] === "]") {
        index++;
        return value;
      }
      expect(",");
      whitespace();
    }
  }
  function parseObject(): Record<string, unknown> {
    expect("{");
    const value: Record<string, unknown> = {};
    whitespace();
    if (text[index] === "}") {
      index++;
      return value;
    }
    for (;;) {
      whitespace();
      require(text[index] === '"');
      const key = parseString();
      whitespace();
      expect(":");
      value[key] = parseValue();
      whitespace();
      if (text[index] === "}") {
        index++;
        return value;
      }
      expect(",");
    }
  }
  function parseLiteral(word: string, value: unknown): unknown {
    require(text.slice(index, index + word.length) === word);
    index += word.length;
    return value;
  }
  function parseValue(): unknown {
    whitespace();
    const character = text[index];
    if (character === '"') return parseString();
    if (character === "[") return parseArray();
    if (character === "{") return parseObject();
    if (character === "t") return parseLiteral("true", true);
    if (character === "f") return parseLiteral("false", false);
    if (character === "n") return parseLiteral("null", null);
    if (character === "N") return parseLiteral("NaN", new JsonNumber("NaN"));
    if (text.slice(index, index + 9) === "-Infinity") return parseLiteral("-Infinity", new JsonNumber("-Infinity"));
    if (character === "I") return parseLiteral("Infinity", new JsonNumber("Infinity"));
    return parseNumber();
  }
  const value = parseValue();
  whitespace();
  require(index === text.length);
  return value;
}
function stable(value: unknown): unknown {
  if (value instanceof JsonNumber) return value;
  if (Array.isArray(value)) return value.map(stable);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset, null);
}
function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function escapedJsonString(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function exponentText(exponent: number): string {
  const sign = exponent < 0 ? "-" : "+";
  return `${sign}${Math.abs(exponent).toString().padStart(2, "0")}`;
}

function pythonFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const negative = value < 0;
  const absolute = Math.abs(value);
  let digits: string, exponent: number;
  const plain = absolute.toString();
  if (plain.includes("e")) {
    const [mantissa, exponentPart] = plain.split("e") as [string, string];
    digits = mantissa.replace(".", "").replace(/0+$/, "") || "0";
    exponent = Number.parseInt(exponentPart, 10);
  } else if (plain.includes(".")) {
    const [whole, fraction] = plain.split(".") as [string, string];
    if (whole !== "0") {
      digits = (whole + fraction).replace(/0+$/, "") || "0";
      exponent = whole.length - 1;
    } else {
      const leading = fraction.match(/^0*/)![0].length;
      digits = fraction.slice(leading).replace(/0+$/, "") || "0";
      exponent = -leading - 1;
    }
  } else {
    digits = plain.replace(/0+$/, "") || "0";
    exponent = plain.length - 1;
  }
  let text: string;
  if (exponent >= 16 || exponent < -4) {
    text = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
    text += `e${exponentText(exponent)}`;
  } else if (exponent >= 0) {
    const width = exponent + 1;
    const padded = digits.length < width ? digits + "0".repeat(width - digits.length) : digits;
    text = digits.length <= width ? padded : `${padded.slice(0, width)}.${padded.slice(width)}`;
    if (!text.includes(".")) text += ".0";
  } else {
    text = `0.${"0".repeat(-exponent - 1)}${digits}`;
  }
  return negative ? `-${text}` : text;
}

function primitiveJson(value: unknown): string | null {
  if (value === null) return "null";
  if (value instanceof JsonNumber) return value.integer ? value.integerValue!.toString() : pythonFloat(value.numberValue);
  if (typeof value === "string") return escapedJsonString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : pythonFloat(value);
  return null;
}

function asciiJson(value: unknown): string {
  const primitive = primitiveJson(value);
  if (primitive !== null) return primitive;
  if (Array.isArray(value)) return `[${value.map(asciiJson).join(",")}]`;
  if (object(value)) return `{${Object.entries(value).map(([key, item]) => `${escapedJsonString(key)}:${asciiJson(item)}`).join(",")}}`;
  throw Error("unsupported JSON value");
}
function atomicJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.pending-${process.pid}-${randomBytes(8).toString("hex")}`);
  const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeAll(fd, Buffer.from(asciiJson(stable(value)) + "\n"));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    try { unlinkSync(temporary); } catch { /* already renamed */ }
  }
}
function publicDirectory(path: string, parents = false, existOk = false): void {
  if (parents && !existsSync(dirname(path))) publicDirectory(dirname(path), true, true);
  try {
    mkdirSync(path, { mode: 0o755 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    require(existOk, "configuration-never-overwrites");
    const info = lstatSync(path);
    require(info.isDirectory() && !info.isSymbolicLink(), "unsafe-public-directory");
    return;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    require(fstatSync(fd).uid === (process.geteuid?.() ?? 0), "unsafe-public-directory");
    fchmodSync(fd, 0o755);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
interface SplitUrl {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
  username: string | null;
  password: string | null;
  hostname: string | null;
  portText: string | null;
}

function ascii(value: string): boolean {
  return !/[^\x00-\x7f]/.test(value);
}

function checkBracketedHost(hostname: string): void {
  if (hostname.startsWith("v")) require(/^v[a-fA-F0-9]+\..+$/.test(hostname));
  else {
    require(!isIPv4(hostname));
    require(isIPv6(hostname));
  }
}

function splitUrl(value: string): SplitUrl {
  require(typeof value === "string");
  let url = value.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z]/.test(url[0]!) && /^[A-Za-z0-9+.-]+$/.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  let netloc = "";
  if (url.startsWith("//")) {
    const rest = url.slice(2);
    const end = rest.search(/[/?#]/);
    netloc = end < 0 ? rest : rest.slice(0, end);
    url = end < 0 ? "" : rest.slice(end);
    const open = netloc.includes("["), close = netloc.includes("]");
    require(open === close);
    if (open) {
      const hostAndPort = netloc.slice(netloc.lastIndexOf("@") + 1);
      require(hostAndPort.startsWith("["));
      const bracketed = hostAndPort.slice(1);
      const bracketEnd = bracketed.indexOf("]");
      require(bracketEnd >= 0);
      const after = bracketed.slice(bracketEnd + 1);
      require(after === "" || after.startsWith(":"));
      checkBracketedHost(bracketed.slice(0, bracketEnd));
    }
  }
  let fragment = "";
  const fragmentIndex = url.indexOf("#");
  if (fragmentIndex >= 0) {
    fragment = url.slice(fragmentIndex + 1);
    url = url.slice(0, fragmentIndex);
  }
  let query = "";
  const queryIndex = url.indexOf("?");
  if (queryIndex >= 0) {
    query = url.slice(queryIndex + 1);
    url = url.slice(0, queryIndex);
  }
  if (netloc && !ascii(netloc)) {
    const reduced = netloc.replace(/[@:#?]/g, "");
    const normalized = reduced.normalize("NFKC");
    require(reduced === normalized || !/[/?#@:]/.test(normalized));
  }
  const userinfoEnd = netloc.lastIndexOf("@");
  const userinfo = userinfoEnd >= 0 ? netloc.slice(0, userinfoEnd) : null;
  const hostinfo = userinfoEnd >= 0 ? netloc.slice(userinfoEnd + 1) : netloc;
  let username: string | null = null, password: string | null = null;
  if (userinfo !== null) {
    const passwordIndex = userinfo.indexOf(":");
    username = passwordIndex < 0 ? userinfo : userinfo.slice(0, passwordIndex);
    password = passwordIndex < 0 ? null : userinfo.slice(passwordIndex + 1);
  }
  let host: string, portText: string | null = null;
  const bracketIndex = hostinfo.indexOf("[");
  if (bracketIndex >= 0) {
    const bracketed = hostinfo.slice(bracketIndex + 1);
    const closeIndex = bracketed.indexOf("]");
    host = closeIndex < 0 ? bracketed : bracketed.slice(0, closeIndex);
    const after = closeIndex < 0 ? "" : bracketed.slice(closeIndex + 1);
    const portIndex = after.indexOf(":");
    if (portIndex >= 0) portText = after.slice(portIndex + 1) || null;
  } else {
    const portIndex = hostinfo.indexOf(":");
    host = portIndex < 0 ? hostinfo : hostinfo.slice(0, portIndex);
    if (portIndex >= 0) portText = hostinfo.slice(portIndex + 1) || null;
  }
  let hostname: string | null = host || null;
  if (hostname !== null) {
    const zone = hostname.indexOf("%");
    hostname = zone < 0 ? hostname.toLowerCase() : hostname.slice(0, zone).toLowerCase() + hostname.slice(zone);
  }
  return { scheme, netloc, path: url, query, fragment, username, password, hostname, portText };
}

function splitPort(url: SplitUrl): number | null {
  if (url.portText === null) return null;
  require(/^[0-9]+$/.test(url.portText));
  const port = Number.parseInt(url.portText, 10);
  require(port <= 65535);
  return port;
}

function pythonJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return escapedJsonString(value);
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
  if (object(value)) return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`).join(", ")}}`;
  throw Error("unsupported receipt value");
}

function endpoint(value: unknown, schemes: string[], loopback = false): SplitUrl {
  require(typeof value === "string");
  const url = splitUrl(value as string);
  require(schemes.includes(url.scheme) && !!url.hostname && url.username === null && url.password === null &&
    url.query === "" && url.fragment === "" && (url.path === "/" || url.path === ""));
  if (loopback) require(url.hostname === "127.0.0.1" || url.hostname === "::1");
  return url;
}

function nodeEndpoint(value: unknown): void {
  require(typeof value === "string");
  const url = splitUrl(value as string);
  require(url.scheme === "http" && (url.hostname === "127.0.0.1" || url.hostname === "::1") &&
    url.username === null && url.password === null && url.query === "" && url.fragment === "");
}

type Input = Record<string, any>;

function validate(input: unknown): Input {
  const keys = ["profile", "installation", "network", "publicOrigin", "tlsCAFile", "core", "spaced", "proverUrl", "relayUrl", "ports", "limits",
    "minimumFeeRateSatVb", "maximumFeeRateSatVb", "riskBudgetSats", "refundPolicy", "merchantDestinations", "recovery", "secrets", "certificateTTLSeconds"];
  if (object(input) && Object.hasOwn(input, "operatorEmail")) keys.push("operatorEmail");
  exact(input, keys);
  const p = input as any;
  if (p.operatorEmail !== undefined) {
    require(typeof p.operatorEmail === "string" && p.operatorEmail.length >= 3 && p.operatorEmail.length <= 254 &&
      /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(p.operatorEmail), "invalid-operator-email");
  }
  require(p.profile === PROFILE && (p.network === "mainnet" || p.network === "regtest"), "unsupported-profile");
  require(typeof p.installation === "string" && ID.test(p.installation), "invalid-installation");
  exact(p.ports, ["buyer", "operator", "registry", "subs", "https"]);
  const portValues = Object.values(p.ports);
  require(portValues.every(port => integer(port, 1) && port.integerValue! <= 65535n) &&
    new Set(portValues.map(port => integer(port) ? port.integerValue!.toString() : "invalid")).size === 5, "invalid-ports");
  exact(p.limits, ["windowSeconds", "maximumRequests", "maximumOrders"]);
  require(Object.values(p.limits).every(limit => integer(limit, 1)) && p.limits.maximumOrders.integerValue! <= 10000n, "unqualified-retained-order-capacity");
  require(integer(p.minimumFeeRateSatVb, 1) && integer(p.maximumFeeRateSatVb, 1) &&
    p.minimumFeeRateSatVb.integerValue! <= p.maximumFeeRateSatVb.integerValue!, "explicit-fee-range-required");
  exact(p.core, ["url", "cookiePath", "wallet", "genesis", "descriptorHash"]);
  exact(p.spaced, ["url", "cookiePath", "operatorWallet", "space"]);
  require(typeof p.core.genesis === "string" && typeof p.core.descriptorHash === "string" && typeof p.core.wallet === "string" &&
    typeof p.spaced.operatorWallet === "string" && typeof p.spaced.space === "string" &&
    /^[0-9a-f]{64}$/.test(p.core.genesis) && /^[0-9a-f]{64}$/.test(p.core.descriptorHash) &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(p.core.wallet) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(p.spaced.operatorWallet) &&
    /^[a-z0-9][a-z0-9-]{0,62}$/.test(p.spaced.space), "explicit-native-wallets-required");
  for (const node of [p.core, p.spaced]) {
    nodeEndpoint(node.url);
    require(typeof node.cookiePath === "string" && isAbsolute(node.cookiePath));
  }
  const publicOrigin = endpoint(p.publicOrigin, ["https"]);
  endpoint(p.relayUrl, ["http", "https"]);
  const prover = endpoint(p.proverUrl, ["http", "https"]);
  require(prover.scheme === "https" || prover.hostname === "127.0.0.1" || prover.hostname === "::1",
    "prover-requires-https-or-loopback");
  const origin = new URL(p.proverUrl).origin;
  require(p.proverUrl === origin || p.proverUrl === origin + "/", "invalid-prover-origin");
  require(object(p.secrets));
  endpoint(p.secrets.endpoint, ["https"]);
  exact(p.recovery, ["host", "port", "user", "knownHostsFile"]);
  require(typeof p.recovery.host === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,252}$/.test(p.recovery.host) &&
    typeof p.recovery.user === "string" && /^[a-z_][a-z0-9_-]{0,31}$/.test(p.recovery.user) &&
    integer(p.recovery.port, 1) && p.recovery.port.integerValue! <= 65535n && typeof p.recovery.knownHostsFile === "string" &&
    isAbsolute(p.recovery.knownHostsFile) && p.recovery.knownHostsFile.length <= 4096 && !p.recovery.knownHostsFile.includes("\0"),
    "invalid-recovery-reference");
  require(BigInt(splitPort(publicOrigin) || 443) === p.ports.https.integerValue!, "public-port-mismatch");
  return p;
}

export function generate(source: string, destinationInput: string): Record<string, unknown> {
  const p = validate(parseJsonPreservingNumbers(readJsonText(source)));
  const normalizedDestination = normalize(destinationInput).replace(/\/+$/, "");
  const destination = normalizedDestination || (destinationInput.startsWith("/") ? "/" : ".");
  require(!existsSync(destination), "configuration-never-overwrites");
  const identifier = p.installation, base = `/srv/subspace-store/${identifier}`, etc = `/etc/subspace-store/${identifier}`;
  const current = `/opt/subspace-store/${identifier}/current`, lock = `${base}/lifecycle/maintenance.lock`, secretRoot = `/run/subspace-secrets-${identifier}`;
  const credential = (role: string, name: string) => `/run/credentials/subspace-${identifier}-${role}.service/${name}`;
  const backend = (role: string) => ({ version: 1, node: `${current}/bin/node`, client: `${current}/client/client.ts`, config: `${etc}/recovery-${role}.json` });
  const ports = p.ports, origin = p.publicOrigin.replace(/\/$/, "");
  const portNumber = (name: "operator" | "subs") => Number(ports[name].integerValue);
  const runtime = { version: 2, network: p.network === "mainnet" ? "main" : "regtest", maintenanceLock: lock,
    installation: { genesis: p.core.genesis, descriptorHash: p.core.descriptorHash }, database: `${base}/store/store.db`, journalDirectory: `${base}/legacy-unused-store-journal`,
    listen: { buyer: ports.buyer, operator: ports.operator, subs: ports.registry },
    core: { url: p.core.url, wallet: p.core.wallet, cookiePath: credential("store", "core-cookie") },
    credentials: { operator: credential("store", "operator-token"), subs: credential("store", "registry-token") },
    recoveryBackend: backend("store"), ...(p.operatorEmail !== undefined ? { operatorEmail: p.operatorEmail } : {}), riskBudgetSats: p.riskBudgetSats, refundPolicy: p.refundPolicy, merchantDestinations: p.merchantDestinations,
    pollMilliseconds: 2000, certificateExport: { trustedOrigin: origin, binary: `${current}/bin/subspace-export`,
      artifactManifest: `${current}/share/native/subspace-export.manifest.json`, directory: `${base}/store/exports`, ttlSeconds: p.certificateTTLSeconds,
      spaced: { url: p.spaced.url, cookiePath: credential("store", "spaced-cookie") } } };
  const runner: Record<string, any> = { version: 2, network: p.network, maintenance_lock: lock, recovery_backend: backend("maintenance"),
    store: { implementation: "typescript", url: `http://127.0.0.1:${portNumber("operator")}`, operator_token_file: `${secretRoot}/maintenance/operator-token`,
      db: runtime.database, journal_dir: runtime.journalDirectory },
    controller: { dir: `${base}/controller`, journal_dir: `${base}/legacy-unused-controller-journal`, journal_name: "runner",
      operator_wallet: p.spaced.operatorWallet, snapshot_dir: `${base}/runtime-checkpoints` },
    bitcoind: { url: p.core.url, cookie_file: p.core.cookiePath }, spaced: { url: p.spaced.url, cookie_file: p.spaced.cookiePath },
    subs: { url: `http://127.0.0.1:${portNumber("subs")}`, write_url: `http://127.0.0.1:${portNumber("subs")}`, data_dir: `${base}/subs`,
      stop_command: [`${current}/bin/node`, `${current}/native/subs-fence.ts`, "--config", `${etc}/installation.json`, "stop"],
      start_command: [`${current}/bin/node`, `${current}/native/subs-fence.ts`, "--config", `${etc}/installation.json`, "start"], command_timeout: 40, ready_timeout: 120, capabilities: { attach_txid: true } },
    prover: { endpoint: p.proverUrl, jobIdFormat: "input-sha256", auth: "bearer",
      token_file: `${secretRoot}/maintenance/prover-token`, verifier: `${current}/bin/subspace-export` },
    relay: { url: p.relayUrl }, verifier: `${current}/bin/subspace-verifier` };
  if (p.network === "mainnet") runner.public_pilot = { version: 1, space: p.spaced.space,
    minimum_fee_rate_sat_vb: p.minimumFeeRateSatVb, maximum_fee_rate_sat_vb: p.maximumFeeRateSatVb };
  const roles: Record<string, string[]> = { store: ["operator-token", "registry-token", "recovery-ssh-key", "recovery-key"], subs: ["registry-token"], proxy: ["tls-cert", "tls-key"],
    maintenance: ["operator-token", "prover-token", "registry-token", "recovery-ssh-key", "recovery-key"] };
  const secrets = { version: 1, source: "infisical", endpoint: p.secrets.endpoint, projectId: p.secrets.projectId, environment: p.secrets.environment,
    outputRoot: secretRoot, caFile: p.secrets.caFile, roles: Object.fromEntries(Object.entries(roles).map(([role, names]) => [role,
      Object.fromEntries(names.map(name => [name, { name, path: p.secrets.path, encoding: name === "recovery-key" ? "base64-key32" : "text" }]))])) };
  const services: Record<string, any> = Object.fromEntries(["store", "subs", "proxy"].map(role => [role,
    { user: `subspace-${role}`, group: `subspace-${role}`, credentials: {}, command: [] }]));
  Object.assign(services.store, { command: ["bin/node", "app/ts/src/main.ts", `${etc}/store.json`], credentials: Object.fromEntries(roles.store!.map(name => [name, name])),
    externalCredentials: { "core-cookie": p.core.cookiePath, "spaced-cookie": p.spaced.cookiePath } });
  Object.assign(services.subs, { command: ["bin/node", "native/subs-start.ts", "--config", `${etc}/installation.json`], credentials: { "registry-token": "registry-token" },
    externalCredentials: { "spaced-cookie": p.spaced.cookiePath } });
  Object.assign(services.proxy, { command: ["bin/node", "native/proxy.ts", "--serve", `${etc}/installation.json`], credentials: { "tls-cert": "tls-cert", "tls-key": "tls-key" } });
  const installation = { version: 1, profile: PROFILE, installation: identifier, network: p.network, baseDirectory: base, releaseDirectory: `/opt/subspace-store/${identifier}/releases`,
    currentPath: current, runtimeDirectory: `/run/subspace-store-${identifier}`, trustKey: `${etc}/release-trust.pem`, storeConfig: `${etc}/store.json`, runnerConfig: `${etc}/runner.json`,
    secretsConfig: `${etc}/secrets.json`, recoveryConfig: `${etc}/recovery-maintenance.json`, walletBackupDirectory: `${base}/onboarding`, minimumFreeBytes: 20 * 1024 ** 3,
    services, commands: { preflight: ["bin/node", "native/host-preflight.ts", "--config", "${INSTALLATION_CONFIG}"],
      ...Object.fromEntries([["reconcile", "reconcile.ts"], ["controllerReadiness", "controller-readiness.ts"]].map(([name, file]) =>
        [name, ["bin/node", "native/" + file, "--config", "${INSTALLATION_CONFIG}"]])) },
    operator: { url: runner.store.url, credentialFile: `${secretRoot}/maintenance/operator-token` }, publicOrigin: origin,
    tls: { certificateFile: `${secretRoot}/proxy/tls-cert`, privateKeyFile: `${secretRoot}/proxy/tls-key`, caFile: p.tlsCAFile, listenPort: ports.https, listenAddress: "0.0.0.0" },
    nativeRpc: { core: { url: p.core.url, wallet: p.core.wallet, cookiePath: p.core.cookiePath }, spaced: { url: p.spaced.url, cookiePath: p.spaced.cookiePath } } };
  const recovery = { ...p.recovery, version: 1, installation: identifier, identityFile: "", encryptionKeyFile: "", connectTimeoutSeconds: 5, operationTimeoutSeconds: 30 };
  publicDirectory(destination, true);
  for (const [name, value] of [["installation", installation], ["store", runtime], ["runner", runner], ["secrets", secrets]] as const) {
    atomicJson(join(destination, `${name}.json`), value);
    chmodSync(join(destination, `${name}.json`), 0o644);
  }
  for (const role of ["store", "maintenance"] as const) {
    recovery.identityFile = role === "store" ? credential("store", "recovery-ssh-key") : `${secretRoot}/maintenance/recovery-ssh-key`;
    recovery.encryptionKeyFile = role === "store" ? credential("store", "recovery-key") : `${secretRoot}/maintenance/recovery-key`;
    atomicJson(join(destination, `recovery-${role}.json`), recovery);
    chmodSync(join(destination, `recovery-${role}.json`), 0o644);
  }
  atomicJson(join(destination, "admission-input.json"), { action: "admission", window_seconds: p.limits.windowSeconds,
    maximum_requests: p.limits.maximumRequests, maximum_orders: p.limits.maximumOrders });
  return { profile: PROFILE, configurationDirectory: etc, generatedDirectory: destination, admissionConfigured: false };
}

function cliArguments(argv: string[]): { input: string; output: string } {
  const values: Partial<Record<"input" | "output", string>> = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    if (argument === "--input" || argument === "--output") {
      const key = argument.slice(2) as "input" | "output";
      require(values[key] === undefined && argv[index + 1] !== undefined && !argv[index + 1]!.startsWith("--"));
      values[key] = argv[++index]!;
      continue;
    }
    const inline = /^--(input|output)=(.*)$/.exec(argument);
    require(inline !== null && inline[1] !== undefined && inline[2] !== undefined && inline[2].length > 0 && values[inline[1] as "input" | "output"] === undefined);
    values[inline[1] as "input" | "output"] = inline[2];
  }
  require(!!values.input && !!values.output);
  return { input: values.input!, output: values.output! };
}

function main(): void {
  try {
    const args = cliArguments(process.argv.slice(2));
    process.stdout.write(pythonJson({ ok: true, ...generate(args.input, args.output) }) + "\n");
  } catch {
    process.stdout.write(pythonJson({ ok: false, code: "explicit-native-profile-refused" }) + "\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
