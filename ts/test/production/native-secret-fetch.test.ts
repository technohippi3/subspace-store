import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

function concat(parts: Buffer[]): Buffer {
  return Buffer.concat(parts);
}

function lengthBytes(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  while (length) {
    bytes.unshift(length & 0xff);
    length = Math.floor(length / 256);
  }
  return concat([Buffer.from([0x80 | bytes.length]), Buffer.from(bytes)]);
}

function tlv(tag: number, content: Buffer): Buffer {
  return concat([Buffer.from([tag]), lengthBytes(content.length), content]);
}

function sequence(...parts: Buffer[]): Buffer {
  return tlv(0x30, concat(parts));
}

function setOf(...parts: Buffer[]): Buffer {
  return tlv(0x31, concat(parts));
}

function oid(value: string): Buffer {
  const parts = value.split(".").map(Number);
  const bytes = [40 * parts[0]! + parts[1]!];
  for (let part of parts.slice(2)) {
    const encoded = [part & 0x7f];
    part = Math.floor(part / 128);
    while (part) {
      encoded.unshift(0x80 | (part & 0x7f));
      part = Math.floor(part / 128);
    }
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function integer(value: number): Buffer {
  const bytes: number[] = [];
  do {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  } while (value);
  if (bytes[0]! & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function booleanDer(value: boolean): Buffer {
  return tlv(0x01, Buffer.from([value ? 0xff : 0]));
}

function utf8(value: string): Buffer {
  return tlv(0x0c, Buffer.from(value, "utf8"));
}

function utcTime(date: Date): Buffer {
  const iso = date.toISOString();
  const value = iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + "Z";
  return tlv(0x17, Buffer.from(value, "ascii"));
}

function octetString(value: Buffer): Buffer {
  return tlv(0x04, value);
}

function bitString(value: Buffer): Buffer {
  return tlv(0x03, concat([Buffer.from([0]), value]));
}

function nullDer(): Buffer {
  return Buffer.from([0x05, 0]);
}

function contextConstructed(index: number, value: Buffer): Buffer {
  return tlv(0xa0 + index, value);
}

function distinguishedName(commonName: string): Buffer {
  return sequence(setOf(sequence(oid("2.5.4.3"), utf8(commonName))));
}

function pem(label: string, der: Buffer): string {
  const body = (der.toString("base64").match(/.{1,64}/g) ?? []).join("\n");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function certificateFixture(): { key: string; cert: string } {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicExponent: 0x10001,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }) as { publicKey: Buffer; privateKey: string };
  const algorithm = sequence(oid("1.2.840.113549.1.1.11"), nullDer());
  const basicConstraints = sequence(oid("2.5.29.19"), booleanDer(true), octetString(sequence(booleanDer(true))));
  const subjectAltName = sequence(oid("2.5.29.17"), octetString(sequence(Buffer.from([0x87, 4, 127, 0, 0, 1]))));
  const now = Date.now();
  const tbs = sequence(
    contextConstructed(0, integer(2)),
    integer(1),
    algorithm,
    distinguishedName("fixture"),
    sequence(utcTime(new Date(now - 3600000)), utcTime(new Date(now + 86400000))),
    distinguishedName("fixture"),
    pair.publicKey,
    contextConstructed(3, sequence(basicConstraints, subjectAltName)),
  );
  const signature = sign("sha256", tbs, pair.privateKey);
  return { key: pair.privateKey, cert: pem("CERTIFICATE", sequence(tbs, algorithm, bitString(signature))) };
}

type SeenRequest = {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
};

type SecretFixture = {
  readonly port: number;
  readonly requests: SeenRequest[];
  readonly server: Server;
  setFault(fault: "path" | "project" | "drop" | "drop-valid" | null): void;
  close(): Promise<void>;
};

function respond(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function startSecretFixture(key: string, cert: string): Promise<SecretFixture> {
  const requests: SeenRequest[] = [];
  let fault: "path" | "project" | "drop" | "drop-valid" | null = null;
  const server = createServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      const method = request.method ?? "";
      const url = request.url ?? "";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method, url, authorization: request.headers.authorization, body });
      if (method === "POST" && url === "/api/v1/auth/universal-auth/login") {
        if (body !== JSON.stringify({ clientId: "fixture-client", clientSecret: "fixture-bootstrap" })) {
          respond(response, 403, { error: "bootstrap" });
          return;
        }
        respond(response, 200, { accessToken: "fixture-access", tokenType: "Bearer" });
        return;
      }
      if (method !== "GET" || request.headers.authorization !== "Bearer fixture-access") {
        respond(response, 403, { error: "request" });
        return;
      }
      const parsed = new URL(url, "https://fixture");
      const match = /^\/api\/v4\/secrets\/([^/]+)$/.exec(parsed.pathname);
      if (!match) {
        respond(response, 403, { error: "path" });
        return;
      }
      const name = decodeURIComponent(match[1]!);
      const expectedPath = name === "operator-token" ? "/installation/store" : name === "recovery-key" ? "/installation/maintenance" : null;
      const expectedQuery: Record<string, string> = {
        projectId: "fixture-project",
        environment: "fixture",
        secretPath: expectedPath ?? "",
        type: "shared",
        viewSecretValue: "true",
        expandSecretReferences: "false",
        includeImports: "false",
      };
      const keys = [...parsed.searchParams.keys()].sort();
      if (!expectedPath || keys.join(" ") !== Object.keys(expectedQuery).sort().join(" ") ||
          Object.entries(expectedQuery).some(([keyName, value]) => parsed.searchParams.get(keyName) !== value)) {
        respond(response, 403, { error: "query" });
        return;
      }
      const secretValues: Record<string, string> = {
        "operator-token": "fixture-service-token-value-32-bytes",
        "recovery-key": Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64"),
      };
      const payload = JSON.stringify({
        secret: {
          secretKey: name,
          secretPath: fault === "path" ? "/wrong-path" : expectedPath,
          environment: "fixture",
          workspace: fault === "project" ? "wrong-project" : "fixture-project",
          type: "shared",
          secretValueHidden: false,
          secretValue: secretValues[name],
        },
      });
      if (fault === "drop" || fault === "drop-valid") {
        const visible = fault === "drop" ? payload.slice(0, Math.floor(payload.length / 2)) : payload;
        response.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload) + (fault === "drop-valid" ? 1 : 0),
        });
        response.write(visible, () => response.socket?.destroy());
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(payload);
    });
  });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", () => resolveListen()));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    server,
    setFault(next) {
      fault = next;
    },
    close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
  };
}

type FetchConfig = {
  version: 1;
  source: "infisical" | "attended";
  endpoint: string;
  projectId: string;
  environment: string;
  roles: Record<string, Record<string, { name: string; path: string; encoding: "text" | "base64-key32" }>>;
  outputRoot: string;
  caFile: string;
};

async function executeGenerated(command: string, credentialsDirectory: string, includeCredentialsDirectory = true): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const expanded = command.replaceAll("%d", credentialsDirectory);
  const parts = expanded.split(" ");
  return await new Promise((resolve, reject) => {
    const child = spawn(parts[0]!, parts.slice(1), {
      env: { PATH: "/tmp/no-python-path", ...(includeCredentialsDirectory ? { CREDENTIALS_DIRECTORY: credentialsDirectory } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function assertWritten(storeDirectory: string, outputRoot: string, operator: string, recoveryKey: string): void {
  assert.deepEqual(readdirSync(outputRoot).sort(), ["store"]);
  assert.deepEqual(readdirSync(storeDirectory).sort(), ["operator", "recovery-key"]);
  assert.equal(statSync(storeDirectory).mode & 0o777, 0o700);
  for (const name of ["operator", "recovery-key"]) assert.equal(statSync(join(storeDirectory, name)).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(storeDirectory, "operator"), "utf8"), operator);
  assert.ok(readFileSync(join(storeDirectory, "recovery-key")).equals(Buffer.from(recoveryKey, "base64")));
}

test("O145: packaged credential fetch uses pinned Node, exact scope and explicit attended source", async () => {
  const repository = resolve(import.meta.dirname, "../../..");
  const units = readFileSync(join(repository, "deploy/native/units.ts"), "utf8");
  assert.ok(units.includes('`ExecStart=${fetchCommand(releaseInput, config.secretsConfig, role)}`'));
  assert.ok(units.includes('`ExecStart=${fetchCommand(releaseInput, "%d/source-config", role)}`'));
  const installerUnits = readFileSync(join(repository, "deploy/native/units.py"), "utf8");
  assert.ok(installerUnits.includes('str(release / "native/units.ts")'));

  const root = mkdtempSync(join(tmpdir(), "o145-package-"));
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const runtimeBase = join(existsSync(`/run/user/${uid}`) ? `/run/user/${uid}` : "/run", `subspace-o145-${process.pid}`);
  const server = { current: null as Server | null };
  try {
    mkdirSync(runtimeBase, { recursive: true, mode: 0o700 });
    chmodSync(runtimeBase, 0o700);
    const outputRoot = join(runtimeBase, "runtime");
    mkdirSync(outputRoot, { mode: 0o700 });

    const layout = join(root, "payload");
    mkdirSync(join(layout, "bin"), { recursive: true });
    mkdirSync(join(layout, "native"), { recursive: true });
    const node = join(layout, "bin/node");
    copyFileSync(process.execPath, node);
    chmodSync(node, 0o755);
    const pinned = spawnSync(node, ["--version"], { encoding: "utf8" });
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(pinned.stdout.trim(), "v24.14.0");
    const fetcher = join(layout, "native/fetch-secrets.ts");
    copyFileSync(join(repository, "deploy/native/fetch-secrets.ts"), fetcher);
    copyFileSync(join(repository, "deploy/native/package.json"), join(layout, "native/package.json"));
    assert.ok(existsSync(fetcher));
    assert.ok(readFileSync(fetcher).equals(readFileSync(join(repository, "deploy/native/fetch-secrets.ts"))));

    const credentials = join(root, "credentials");
    mkdirSync(credentials, { mode: 0o700 });
    writeFileSync(join(credentials, "bootstrap"), JSON.stringify({ clientId: "fixture-client", clientSecret: "fixture-bootstrap" }), { mode: 0o600 });
    const certificate = certificateFixture();
    const caFile = join(root, "fixture-ca.pem");
    writeFileSync(caFile, certificate.cert, { mode: 0o644 });
    const fixture = await startSecretFixture(certificate.key, certificate.cert);
    server.current = fixture.server;

    const config: FetchConfig = {
      version: 1,
      source: "infisical",
      endpoint: `https://127.0.0.1:${fixture.port}`,
      projectId: "fixture-project",
      environment: "fixture",
      roles: {
        store: {
          operator: { name: "operator-token", path: "/installation/store", encoding: "text" },
          "recovery-key": { name: "recovery-key", path: "/installation/maintenance", encoding: "base64-key32" },
        },
        maintenance: {
          operator: { name: "operator-token", path: "/installation/maintenance", encoding: "text" },
        },
      },
      outputRoot,
      caFile,
    };
    const configPath = join(root, "secrets.json");
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o644 });

    const normalCommand = `${node} ${fetcher} --config ${configPath} --role store`;
    const attendedCommand = `${node} ${fetcher} --config %d/source-config --role store`;
    console.log("O145 generated normal command: " + normalCommand);
    console.log("O145 generated attended command: " + attendedCommand);

    const missingOnline = await executeGenerated(normalCommand, credentials, false);
    assert.equal(missingOnline.status, 2, missingOnline.stdout + missingOnline.stderr);
    assert.deepEqual(JSON.parse(missingOnline.stdout), { ok: false, code: "credential-directory-required" });
    assert.equal(missingOnline.stderr, "");
    const relativeOnline = await executeGenerated(normalCommand, "relative-credentials");
    assert.equal(relativeOnline.status, 2, relativeOnline.stdout + relativeOnline.stderr);
    assert.deepEqual(JSON.parse(relativeOnline.stdout), { ok: false, code: "credential-directory-required" });
    assert.equal(relativeOnline.stderr, "");

    const onlineKey = Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64");
    const first = await executeGenerated(normalCommand, credentials);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), { ok: true, role: "store", source: "infisical" });
    assert.equal(first.stderr, "");
    const storeDirectory = join(outputRoot, "store");
    assertWritten(storeDirectory, outputRoot, "fixture-service-token-value-32-bytes", onlineKey);
    assert.equal(fixture.requests.length, 3);
    assert.deepEqual(fixture.requests.map(request => request.method), ["POST", "GET", "GET"]);

    fixture.setFault("path");
    const wrongPath = await executeGenerated(normalCommand, credentials);
    assert.equal(wrongPath.status, 2, wrongPath.stdout + wrongPath.stderr);
    assert.deepEqual(JSON.parse(wrongPath.stdout), { ok: false, code: "secret-scope-mismatch" });
    assert.equal(existsSync(storeDirectory), false);

    fixture.setFault(null);
    const refreshed = await executeGenerated(normalCommand, credentials);
    assert.equal(refreshed.status, 0, refreshed.stdout + refreshed.stderr);
    fixture.setFault("project");
    const wrongProject = await executeGenerated(normalCommand, credentials);
    assert.equal(wrongProject.status, 2, wrongProject.stdout + wrongProject.stderr);
    assert.deepEqual(JSON.parse(wrongProject.stdout), { ok: false, code: "secret-scope-mismatch" });
    assert.equal(existsSync(storeDirectory), false);

    fixture.setFault("drop");
    const dropped = await executeGenerated(normalCommand, credentials);
    assert.equal(dropped.status, 2, dropped.stdout + dropped.stderr);
    assert.deepEqual(JSON.parse(dropped.stdout), { ok: false, code: "secret-source-incomplete" });
    assert.equal(dropped.stderr, "");
    assert.equal(existsSync(storeDirectory), false);

    fixture.setFault(null);
    const recovered = await executeGenerated(normalCommand, credentials);
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), { ok: true, role: "store", source: "infisical" });
    assertWritten(storeDirectory, outputRoot, "fixture-service-token-value-32-bytes", onlineKey);

    fixture.setFault("drop-valid");
    const falselyComplete = await executeGenerated(normalCommand, credentials);
    assert.equal(falselyComplete.status, 2, falselyComplete.stdout + falselyComplete.stderr);
    assert.deepEqual(JSON.parse(falselyComplete.stdout), { ok: false, code: "secret-source-incomplete" });
    assert.equal(falselyComplete.stderr, "");
    assert.equal(existsSync(storeDirectory), false);

    fixture.setFault(null);
    const recoveredAgain = await executeGenerated(normalCommand, credentials);
    assert.equal(recoveredAgain.status, 0, recoveredAgain.stdout + recoveredAgain.stderr);
    assert.deepEqual(JSON.parse(recoveredAgain.stdout), { ok: true, role: "store", source: "infisical" });
    assertWritten(storeDirectory, outputRoot, "fixture-service-token-value-32-bytes", onlineKey);

    config.source = "attended";
    writeFileSync(join(credentials, "source-config"), JSON.stringify(config), { mode: 0o600 });
    unlinkSync(join(credentials, "bootstrap"));
    const offlineOperator = "fixture-independent-runtime-value";
    const offlineKey = Buffer.from(Array.from({ length: 32 }, (_, index) => 255 - index)).toString("base64");
    writeFileSync(join(credentials, "offline-operator"), offlineOperator, { mode: 0o600 });
    writeFileSync(join(credentials, "offline-recovery-key"), offlineKey, { mode: 0o600 });
    const missingAttended = await executeGenerated(attendedCommand, credentials, false);
    assert.equal(missingAttended.status, 2, missingAttended.stdout + missingAttended.stderr);
    assert.deepEqual(JSON.parse(missingAttended.stdout), { ok: false, code: "credential-directory-required" });
    assert.equal(missingAttended.stderr, "");
    const requestsBeforeOffline = fixture.requests.length;
    const attended = await executeGenerated(attendedCommand, credentials);
    assert.equal(attended.status, 0, attended.stdout + attended.stderr);
    assert.deepEqual(JSON.parse(attended.stdout), { ok: true, role: "store", source: "attended" });
    assert.equal(attended.stderr, "");
    assert.equal(fixture.requests.length, requestsBeforeOffline);
    assertWritten(storeDirectory, outputRoot, offlineOperator, offlineKey);
    await fixture.close();
    server.current = null;
  } finally {
    const current = server.current;
    if (current) await new Promise<void>(resolveClose => current.close(() => resolveClose()));
    rmSync(runtimeBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
