#!/usr/bin/env node
/** Fresh, bounded host retrieval with explicit attended recovery selection. */
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeSync } from "node:fs";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const MAXIMUM_RESPONSE = 65536;
const MAXIMUM_CREDENTIAL = 16384;

class Refused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function require(condition: boolean, code = "invalid-configuration"): asserts condition {
  if (!condition) throw new Refused(code);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type SecretReference = {
  readonly name: string;
  readonly path: string;
  readonly encoding: "text" | "base64-key32";
};

type SecretConfig = {
  readonly version: 1;
  readonly source: "infisical" | "attended";
  readonly endpoint: string;
  readonly projectId: string;
  readonly environment: string;
  readonly roles: Record<string, Record<string, SecretReference>>;
  readonly outputRoot: string;
  readonly caFile: string;
};

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validate(config: unknown, role: string): asserts config is SecretConfig {
  require(object(config) && exactKeys(config, ["version", "source", "endpoint", "projectId", "environment", "roles", "outputRoot", "caFile"]) &&
    config.version === 1);
  require((config.source === "infisical" || config.source === "attended") && ID.test(role) && object(config.roles) && object(config.roles[role]));
  require(typeof config.projectId === "string" && typeof config.environment === "string" && typeof config.outputRoot === "string" &&
    typeof config.caFile === "string" && typeof config.endpoint === "string");
  let endpoint: URL;
  try {
    endpoint = new URL(config.endpoint);
  } catch {
    throw new Refused("invalid-configuration");
  }
  require(endpoint.protocol === "https:" && !!endpoint.hostname && !endpoint.username && !endpoint.password &&
    endpoint.pathname === "/" && !endpoint.search && !endpoint.hash);
  require(isAbsolute(config.outputRoot) && config.outputRoot.startsWith("/run/"), "runtime-storage-required");
  const roleReferences = config.roles[role];
  require(object(roleReferences));
  const entries = Object.entries(roleReferences);
  require(entries.length >= 1 && entries.length <= 16);
  for (const [name, value] of entries) {
    require(ID.test(name) && object(value) && exactKeys(value, ["name", "path", "encoding"]));
    require(typeof value.name === "string" && ID.test(value.name) && typeof value.path === "string" &&
      (value.encoding === "text" || value.encoding === "base64-key32") &&
      value.path.startsWith("/") && !value.path.split("/").includes(".."));
  }
}

function readBounded(fd: number, maximum: number, oversizeCode = "oversize-credential"): Buffer {
  const bytes = Buffer.alloc(maximum + 1);
  let count = 0;
  while (count < bytes.length) {
    const amount = readSync(fd, bytes, count, bytes.length - count, null);
    if (amount === 0) break;
    count += amount;
  }
  require(count <= maximum, oversizeCode);
  return bytes.subarray(0, count);
}

function readOnlyMount(directory: string): boolean {
  let fd: number;
  try {
    fd = openSync("/proc/self/mountinfo", constants.O_RDONLY);
  } catch {
    return false;
  }
  try {
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    let count = 0;
    while (count < bytes.length) {
      const amount = readSync(fd, bytes, count, bytes.length - count, null);
      if (amount === 0) break;
      count += amount;
    }
    if (count === bytes.length) return false;
    return bytes.subarray(0, count).toString("utf8").split("\n").some(line => {
      const fields = line.split(" ");
      return fields[4] === directory && (fields[5]?.split(",") ?? []).includes("ro");
    });
  } finally {
    closeSync(fd);
  }
}

export function protectedFile(path: string, maximum = MAXIMUM_CREDENTIAL): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    require(info.isFile(), "unsafe-credential-type");
    require(info.nlink === 1, "unsafe-credential-links");
    let restricted = (info.mode & 0o077) === 0;
    const directory = process.env.CREDENTIALS_DIRECTORY;
    if (!restricted && directory && /^\/run\/credentials\/[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,240}\.service$/.test(directory)) {
      try {
        const parent = dirname(path);
        const directoryInfo = lstatSync(parent);
        restricted = parent === directory && realpathSync(directory) === directory &&
          directoryInfo.isDirectory() && !directoryInfo.isSymbolicLink() && directoryInfo.uid === 0 && directoryInfo.gid === 0 &&
          (directoryInfo.mode & 0o777) === 0o550 && info.uid === 0 && info.gid === 0 && (info.mode & 0o777) === 0o440 &&
          readOnlyMount(directory);
      } catch {
        restricted = false;
      }
    }
    require(restricted, "unsafe-credential-permissions");
    require(info.size <= maximum, "oversize-credential");
    return readBounded(fd, maximum);
  } finally {
    closeSync(fd);
  }
}

function jsonFile(path: string, maximum = 65536): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const owner = process.geteuid ? process.geteuid() : 0;
    require(info.isFile() && info.nlink === 1 && info.size <= maximum && (info.uid === 0 || info.uid === owner) &&
      (info.mode & 0o022) === 0, "unsafe-file");
    const data = readBounded(fd, maximum, "oversize-file");
    return JSON.parse(data.toString("utf8")) as unknown;
  } finally {
    closeSync(fd);
  }
}

function decodeJsonResponse(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

async function secretRequest(endpoint: URL, ca: Buffer, path: string, body?: unknown, token?: string): Promise<unknown> {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string | number> = { "Content-Type": "application/json" };
  if (serialized !== undefined) headers["Content-Length"] = Buffer.byteLength(serialized);
  if (token) headers.Authorization = "Bearer " + token;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const request = httpsRequest({
      hostname: endpoint.hostname,
      port: endpoint.port || 443,
      path,
      method: serialized === undefined ? "GET" : "POST",
      headers,
      ca,
      rejectUnauthorized: true,
      agent: false,
      timeout: 5000,
    }, response => {
      if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) {
        response.resume();
        fail(new Refused("secret-source-redirect"));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        fail(new Refused("secret-source-request-refused"));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", chunk => {
        if (settled) return;
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += part.length;
        if (size > MAXIMUM_RESPONSE) {
          request.destroy();
          fail(new Refused("oversize-secret-response"));
          return;
        }
        chunks.push(part);
      });
      response.on("end", () => {
        if (settled) return;
        if (!response.complete) {
          fail(new Refused("secret-source-incomplete"));
          return;
        }
        try {
          const decoded = decodeJsonResponse(Buffer.concat(chunks));
          settled = true;
          resolve(decoded);
        } catch {
          fail(new Refused("invalid-secret-response"));
        }
      });
      response.on("error", () => fail(new Refused("secret-source-incomplete")));
      response.on("close", () => {
        if (!settled) fail(new Refused("secret-source-incomplete"));
      });
    });
    request.on("timeout", () => request.destroy(new Error("secret source timeout")));
    request.on("error", () => fail(new Refused("secret-source-unavailable")));
    request.on("close", () => {
      if (!settled) fail(new Refused("secret-source-incomplete"));
    });
    if (serialized !== undefined) request.write(serialized);
    request.end();
  });
}

function querySecretPath(projectId: string, environment: string, path: string): string {
  const query = new URLSearchParams();
  query.append("projectId", projectId);
  query.append("environment", environment);
  query.append("secretPath", path);
  query.append("type", "shared");
  query.append("viewSecretValue", "true");
  query.append("expandSecretReferences", "false");
  query.append("includeImports", "false");
  return query.toString();
}

function writeAll(fd: number, value: Buffer): void {
  let offset = 0;
  while (offset < value.length) offset += writeSync(fd, value, offset);
}

function decodeOutput(value: Buffer, encoding: SecretReference["encoding"]): Buffer {
  if (encoding === "text") return value;
  const text = value.toString("utf8");
  require(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text), "invalid-recovery-key");
  const decoded = Buffer.from(text, "base64");
  require(decoded.length === 32, "invalid-recovery-key");
  return decoded;
}

export async function fetchSecrets(config: unknown, role: string, credentialsDirectory: string): Promise<{ ok: true; role: string; source: string }> {
  validate(config, role);
  const references = config.roles[role];
  require(references !== undefined);
  const output = join(config.outputRoot, role);
  let parent;
  try {
    parent = lstatSync(dirname(output));
  } catch {
    throw new Refused("runtime-storage-required");
  }
  require(parent.isDirectory() && !parent.isSymbolicLink(), "runtime-storage-required");
  let existing = false;
  try {
    const outputInfo = lstatSync(output);
    existing = true;
    require(outputInfo.isDirectory() && !outputInfo.isSymbolicLink(), "unsafe-runtime-directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing) rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { mode: 0o700 });
  try {
    const values = new Map<string, Buffer>();
    if (config.source === "infisical") {
      const bootstrapValue: unknown = JSON.parse(protectedFile(join(credentialsDirectory, "bootstrap")).toString("utf8"));
      require(object(bootstrapValue) && exactKeys(bootstrapValue, ["clientId", "clientSecret"]) &&
        Object.values(bootstrapValue).every(value => typeof value === "string" && value.length >= 1 && value.length <= 4096), "invalid-bootstrap");
      const endpoint = new URL(config.endpoint);
      const ca = readFileSync(config.caFile);
      const auth = await secretRequest(endpoint, ca, "/api/v1/auth/universal-auth/login", bootstrapValue);
      require(object(auth) && typeof auth.accessToken === "string" && auth.accessToken.length >= 1 && auth.accessToken.length <= 16384 &&
        auth.tokenType === "Bearer", "invalid-secret-response");
      const token = auth.accessToken;
      for (const [name, reference] of Object.entries(references)) {
        const query = querySecretPath(config.projectId, config.environment, reference.path);
        const response = await secretRequest(endpoint, ca, "/api/v4/secrets/" + encodeURIComponent(reference.name) + "?" + query, undefined, token);
        require(object(response) && object(response.secret), "invalid-secret-response");
        const secret = response.secret;
        require(secret.secretKey === reference.name && secret.secretPath === reference.path &&
          secret.environment === config.environment && secret.workspace === config.projectId &&
          secret.type === "shared" && secret.secretValueHidden === false, "secret-scope-mismatch");
        require(typeof secret.secretValue === "string" && Buffer.byteLength(secret.secretValue, "utf8") > 0 &&
          Buffer.byteLength(secret.secretValue, "utf8") <= 16384, "invalid-secret-response");
        values.set(name, Buffer.from(secret.secretValue, "utf8"));
      }
    } else {
      for (const name of Object.keys(references)) {
        values.set(name, protectedFile(join(credentialsDirectory, "offline-" + name)));
      }
    }
    for (const [name, original] of values) {
      const value = decodeOutput(original, references[name]!.encoding);
      const path = join(output, name);
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeAll(fd, value);
      } finally {
        closeSync(fd);
      }
    }
    const written = new Set(readdirSync(output));
    require(written.size === Object.keys(references).length &&
      Object.keys(references).every(name => written.has(name)), "incomplete-credentials");
    return { ok: true, role, source: config.source };
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

function argumentsConfig(argv: string[]): { config: string; role: string } {
  const values: Partial<{ config: string; role: string }> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const separator = argument.indexOf("=");
    const option = separator === -1 ? argument : argument.slice(0, separator);
    if (option !== "--config" && option !== "--role") throw new Refused("invalid-arguments");
    const value = separator === -1 ? argv[++index] : argument.slice(separator + 1);
    require(typeof value === "string" && value.length > 0 && !value.startsWith("--"), "invalid-arguments");
    if (option === "--config") values.config = value;
    else values.role = value;
  }
  require(typeof values.config === "string" && typeof values.role === "string", "invalid-arguments");
  return { config: values.config, role: values.role };
}

function failureCode(error: unknown): string {
  if (error instanceof Refused) return error.code;
  const system = error as NodeJS.ErrnoException;
  if (system?.code === "EACCES" || system?.code === "EPERM") return "credential-permission-denied";
  if (system?.code === "ENOENT") {
    const path = String(system.path ?? "");
    if (basename(path) === "bootstrap") return "runtime-bootstrap-missing";
    if (path.endsWith(".pem")) return "secret-source-ca-missing";
    return "runtime-credential-file-missing";
  }
  return "runtime-credentials-unavailable";
}

async function main(): Promise<void> {
  const args = argumentsConfig(process.argv.slice(2));
  const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY;
  require(typeof credentialsDirectory === "string" && isAbsolute(credentialsDirectory), "credential-directory-required");
  const result = await fetchSecrets(jsonFile(args.config), args.role, credentialsDirectory);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => undefined, error => {
    console.log(JSON.stringify({ ok: false, code: failureCode(error) }));
    process.exitCode = 2;
  });
}
