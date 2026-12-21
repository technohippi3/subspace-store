/** Disposable hosts and HTTPS secret source. No product checkout mutation. */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { withCommand, withPhase } from "./progress.ts";
import { Guest } from "./vm.ts";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const DRAFT = resolve(HERE, "..");

// Mirror the installed release layout. Exclude sources and maps from the small VM images.
export function copyFixtureEffect(repository: string, source: string): void {
  const effect = join(repository, "ts/node_modules/effect");
  const lock = JSON.parse(readFileSync(join(repository, "ts/package-lock.json"), "utf8"));
  if (JSON.parse(readFileSync(join(effect, "package.json"), "utf8")).version !== lock.packages["node_modules/effect"].version) {
    throw new Error("fixture Effect version does not match ts/package-lock.json");
  }
  cpSync(effect, join(source, "app/ts/node_modules/effect"), {
    recursive: true,
    filter: path => !["src", "ai-docs"].includes(basename(path)) && !path.endsWith(".map") && !path.endsWith(".d.ts"),
  });
}

export function run(
  args: string[],
  options: { data?: Buffer; timeout?: number; success?: boolean } = {},
): SpawnSyncReturns<Buffer> {
  const { data, timeout = 30, success = true } = options;
  return withCommand(args, () => {
    const result = spawnSync(args[0]!, args.slice(1), {
      input: data,
      timeout: timeout * 1000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) {
      if ((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
        throw result.error;
      }
      if (success) throw result.error;
    }
    if (success && result.status !== 0) {
      const out = (result.stdout ?? Buffer.alloc(0)).toString("utf8").slice(-1000);
      const err = (result.stderr ?? Buffer.alloc(0)).toString("utf8").slice(-1000);
      throw Error(`fixture command failed: ${JSON.stringify(args.slice(0, 3))}: ${out} ${err}`);
    }
    return result;
  });
}

export async function freePort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

export function write(path: string, value: unknown, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  const bytes = Buffer.isBuffer(value)
    ? value
    : typeof value === "string"
      ? Buffer.from(value, "utf8")
      : Buffer.from(JSON.stringify(value), "utf8");
  writeFileSync(path, bytes);
  chmodSync(path, mode);
}

export interface HostsOptions {
  enableApi?: boolean;
  enableNative?: boolean;
}

export class Hosts {
  readonly root: string;
  readonly native: string;
  readonly remote: string;
  readonly containers: string[] = [];
  apiWorker: Worker | null = null;
  apiPort = 0;
  guest: Guest | null = null;
  readonly useVm: boolean;
  readonly bridgeAddress: string;
  values: Record<string, string> = {};
  private readonly apiShared = new Int32Array(new SharedArrayBuffer(8));
  private readonly requestsLogPath: string;
  tlsPort = 0;
  buyerPort = 0;
  operatorPort = 0;
  subsPort = 0;
  recoveryPort = 0;
  cert = "";
  tlsKey = "";
  signer = "";
  trust = "";
  clientKey = "";
  known = "";

  private constructor() {
    this.root = mkdtempSync(join(tmpdir(), "subspace-native-package-"));
    chmodSync(this.root, 0o700);
    this.requestsLogPath = join(this.root, "api-requests.jsonl");
    Atomics.store(this.apiShared, 0, 1);
    this.native = `subspace-native-${randomBytes(5).toString("hex")}`;
    this.remote = `subspace-recovery-${randomBytes(5).toString("hex")}`;
    this.useVm = (process.env.SUBSPACE_PACKAGE_FIXTURE_BACKEND ?? "vm") === "vm";
    this.bridgeAddress = this.useVm ? "10.0.2.2" : "127.0.0.1";
  }

  get apiAvailable(): boolean {
    return Atomics.load(this.apiShared, 0) === 1;
  }

  set apiAvailable(value: boolean) {
    Atomics.store(this.apiShared, 0, value ? 1 : 0);
  }

  get requests(): [string, Record<string, string[]>][] {
    if (!existsSync(this.requestsLogPath)) return [];
    return readFileSync(this.requestsLogPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as [string, Record<string, string[]>]);
  }

  static async create(options: HostsOptions = {}): Promise<Hosts> {
    const { enableApi = true, enableNative = true } = options;
    const h = new Hosts();
    try {
      h.tlsPort = await freePort();
      h.buyerPort = await freePort();
      h.operatorPort = await freePort();
      h.subsPort = await freePort();
      h.recoveryPort = await freePort();
      withPhase("hosts.keys", () => h.keys());
      withPhase("hosts.recovery", () => h.startRecovery());
      if (enableApi) await withPhase("hosts.api", () => h.startApi());
      if (enableNative) await withPhase("hosts.native", () => h.startNative());
      return h;
    } catch (err) {
      await h.close();
      throw err;
    }
  }

  private keys(): void {
    this.cert = join(this.root, "fixture-cert.pem");
    this.tlsKey = join(this.root, "fixture-tls.key");
    run([
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3",
      "-subj", "/CN=fixture",
      "-addext", "subjectAltName=IP:127.0.0.1,IP:10.0.2.2,DNS:store.fixture.test",
      "-keyout", this.tlsKey, "-out", this.cert,
    ]);
    chmodSync(this.cert, 0o644);
    chmodSync(this.tlsKey, 0o600);
    this.signer = join(this.root, "release-signing.key");
    this.trust = join(this.root, "release-trust.pem");
    run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", this.signer]);
    chmodSync(this.signer, 0o600);
    run(["openssl", "pkey", "-in", this.signer, "-pubout", "-out", this.trust]);
    chmodSync(this.trust, 0o644);
    this.clientKey = join(this.root, "client");
    run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", this.clientKey]);
  }

  private startRecovery(): void {
    const server = join(this.root, "recovery-server");
    mkdirSync(server, { mode: 0o755 });
    // The container's unprivileged recovery user needs the public fixture key
    // even under umask 077. The parent directory stays private on the host.
    chmodSync(server, 0o755);
    run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", join(server, "host")]);
    write(join(server, "client.pub"), readFileSync(`${this.clientKey}.pub`), 0o644);
    const configuration = [
      `Port ${this.recoveryPort}`,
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
      "LogLevel ERROR",
      "ForceCommand /usr/local/bin/node /code/helper.ts --root /recovery --installation fixture",
    ].join("\n") + "\n";
    write(join(server, "sshd_config"), configuration, 0o600);
    run([
      "docker", "run", "--detach", "--rm", "--name", this.remote, "--network", "host",
      "--mount", `type=bind,source=${server},target=/fixture,readonly`,
      "--mount", `type=bind,source=${join(DRAFT, "recovery")},target=/code,readonly`,
      "--mount", `type=bind,source=${process.execPath},target=/usr/local/bin/node,readonly`,
      "subspace-recovery-ssh-fixture:20261112",
    ]);
    this.containers.push(this.remote);
    const pub = readFileSync(join(server, "host.pub"), "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
    this.known = `[${this.bridgeAddress}]:${this.recoveryPort} ${pub}\n`;
  }

  private async startApi(): Promise<void> {
    this.values = {
      "operator-token": "fixture-operator-service-token-32-bytes",
      "registry-token": "fixture-registry-service-token-32-bytes",
      "prover-token": randomBytes(32).toString("hex"),
      "tls-cert": readFileSync(this.cert, "utf8"),
      "tls-key": readFileSync(this.tlsKey, "utf8"),
      "recovery-ssh-key": readFileSync(this.clientKey, "utf8"),
      "recovery-key": randomBytes(32).toString("base64"),
    };
    writeFileSync(this.requestsLogPath, "", { mode: 0o600 });
    const worker = new Worker(new URL("./api-worker.ts", import.meta.url), {
      workerData: {
        certPath: this.cert,
        keyPath: this.tlsKey,
        values: this.values,
        shared: this.apiShared,
        requestsLogPath: this.requestsLogPath,
      },
    });
    this.apiPort = await new Promise<number>((resolvePort, rejectPort) => {
      worker.once("error", rejectPort);
      worker.once("message", (msg: { port?: number }) => {
        if (typeof msg?.port === "number" && msg.port > 0) resolvePort(msg.port);
        else rejectPort(new Error("failed to bind fixture API worker"));
      });
    });
    this.apiWorker = worker;
  }

  private async startNative(): Promise<void> {
    if (this.useVm) {
      this.guest = await Guest.boot(this.root);
      this.initializeNative();
      return;
    }
    run([
      "docker", "run", "--detach", "--rm", "--name", this.native,
      "--privileged", "--cgroupns=private", "--network", "host",
      "--tmpfs", "/run", "--tmpfs", "/run/lock",
      "--mount", `type=bind,source=${DRAFT},target=/bootstrap,readonly`,
      "--mount", `type=bind,source=${process.execPath},target=/usr/local/bin/node,readonly`,
      "subspace-native-systemd-fixture:20261112",
    ]);
    this.containers.push(this.native);
    for (let i = 0; i < 50; i++) {
      const state = this.exec(["systemctl", "show", "--property=SystemState", "--value"], { success: false });
      const val = state.stdout.toString("utf8").trim();
      if (val === "running" || val === "degraded") break;
      await new Promise(r => setTimeout(r, 100));
    }
    this.initializeNative();
  }

  private initializeNative(): void {
    this.exec(["mkdir", "-p", "/etc/subspace-store", "/etc/credstore.encrypted"]);
    this.copy(this.trust, "/etc/subspace-store/trust.pem");
    this.copy(this.cert, "/etc/subspace-store/fixture-ca.pem");
    const bootstrap = join(this.root, "bootstrap");
    write(bootstrap, { clientId: "fixture", clientSecret: "fixture-bootstrap" }, 0o600);
    this.copy(bootstrap, "/run/fixture-bootstrap");
    this.exec([
      "systemd-creds", "encrypt", "--with-key=host", "--name=bootstrap",
      "/run/fixture-bootstrap", "/etc/credstore.encrypted/subspace-fixture-infisical.cred",
    ]);
    this.exec(["rm", "/run/fixture-bootstrap"]);
  }

  copy(source: string, destination: string): void {
    if (this.guest) {
      this.guest.copy(source, destination);
      return;
    }
    if (destination.startsWith("/run/")) {
      const modeOct = (statSync(source).mode & 0o777).toString(8);
      run(
        [
          "docker", "exec", "-i", this.native,
          "/usr/local/bin/node", "-e",
          "const fs=require('node:fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(0));fs.chmodSync(p,parseInt(process.argv[2],8));",
          destination, modeOct,
        ],
        { data: readFileSync(source) },
      );
    } else {
      run(["docker", "cp", source, `${this.native}:${destination}`]);
      this.exec(["chown", "root:root", destination]);
    }
  }

  put(destination: string, value: unknown, mode = 0o644): void {
    const source = join(this.root, `copy-${randomBytes(8).toString("hex")}`);
    write(source, value, mode);
    this.copy(source, destination);
  }

  exec(
    args: string[],
    options: { success?: boolean; timeout?: number } = {},
  ): SpawnSyncReturns<Buffer> {
    if (this.guest) {
      return this.guest.exec(args, options);
    }
    return run(["docker", "exec", this.native, ...args], options);
  }

  async close(): Promise<void> {
    await withPhase("hosts.close", async () => {
      if (this.guest) {
        await this.guest.close();
        this.guest = null;
      }
      for (const container of [...this.containers].reverse()) {
        run(["docker", "rm", "--force", container], { success: false });
      }
      this.containers.length = 0;
      if (this.apiWorker) {
        await this.apiWorker.terminate();
        this.apiWorker = null;
      }
      rmSync(this.root, { recursive: true, force: true });
    });
  }
}
