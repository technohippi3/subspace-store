/** A disposable KVM guest with an independently pinned test SSH host key. */
import { spawn, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { DRAFT, freePort, run, write } from "./fixtures.ts";
import { guestState, withPhase } from "./progress.ts";

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export class Guest {
  readonly root: string;
  process: ChildProcess | null = null;
  readonly port: number;
  readonly identity: string;
  readonly hostKey: string;
  readonly known: string;
  private errorFd: number | null = null;

  private constructor(root: string, port: number) {
    this.root = root;
    this.port = port;
    this.identity = join(root, "vm-client");
    this.hostKey = join(root, "vm-host");
    this.known = join(root, "vm-known-hosts");
  }

  static async boot(root: string): Promise<Guest> {
    return await withPhase("guest.boot", async () => {
      const port = await freePort();
      const g = new Guest(root, port);
      for (const key of [g.identity, g.hostKey]) {
        run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", key]);
      }
      const pub = readFileSync(`${g.hostKey}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
      write(g.known, `[127.0.0.1]:${g.port} ${pub}\n`, 0o600);

      const seed = join(root, "seed");
      write(
        join(seed, "meta-data"),
        { "instance-id": `subspace-fixture-${randomBytes(16).toString("hex")}`, "local-hostname": "fixture" },
        0o600,
      );
      const userdata = {
        disable_root: false,
        ssh_pwauth: false,
        ssh_deletekeys: false,
        users: [
          {
            name: "root",
            lock_passwd: true,
            ssh_authorized_keys: [readFileSync(`${g.identity}.pub`, "utf8").trim()],
          },
        ],
        ssh_keys: {
          ed25519_private: readFileSync(g.hostKey, "utf8"),
          ed25519_public: readFileSync(`${g.hostKey}.pub`, "utf8"),
        },
        package_update: false,
        package_upgrade: false,
      };
      write(join(seed, "user-data"), `#cloud-config\n${JSON.stringify(userdata)}\n`, 0o600);

      const iso = join(root, "seed.iso");
      run(["genisoimage", "-quiet", "-output", iso, "-volid", "cidata", "-joliet", "-rock", join(seed, "user-data"), join(seed, "meta-data")]);
      const base = process.env.SUBSPACE_PACKAGE_VM_IMAGE ?? join(DRAFT, "vm-cache/ubuntu-24.04-minimal-cloudimg-amd64.img");
      const disk = join(root, "guest.qcow2");
      run(["qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", base, disk, "32G"]);

      const serial = join(root, "serial.log");
      g.errorFd = openSync(join(root, "qemu.log"), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
      const accelerator = process.env.SUBSPACE_PACKAGE_VM_ACCELERATOR ?? "kvm";
      if (accelerator !== "kvm" && accelerator !== "tcg") {
        throw Error("explicit supported fixture accelerator required");
      }
      g.process = spawn(
        "qemu-system-x86_64",
        [
          "-accel", accelerator,
          "-cpu", accelerator === "kvm" ? "host" : "max",
          "-m", "2048",
          "-smp", "2",
          "-display", "none",
          "-monitor", "none",
          "-serial", `file:${serial}`,
          "-drive", `file=${disk},if=virtio,format=qcow2`,
          "-drive", `file=${iso},if=virtio,format=raw,readonly=on`,
          "-nic", `user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:${g.port}-:22`,
        ],
        { stdio: ["ignore", "ignore", g.errorFd] },
      );

      try {
        const deadline = performance.now() + 120_000;
        let ready = false;
        while (performance.now() < deadline) {
          if (g.process.exitCode !== null || g.process.signalCode !== null) {
            throw Error("disposable guest stopped before SSH");
          }
          try {
            if (g.exec(["true"], { success: false, timeout: 3 }).status === 0) {
              ready = true;
              break;
            }
          } catch {
            /* SSH daemon still starting */
          }
          await new Promise(r => setTimeout(r, 200));
        }
        if (!ready) {
          throw Error("disposable guest SSH deadline exceeded");
        }
        guestState(g.process);
        withPhase("guest.cloud-init", () => {
          g.exec(["cloud-init", "status", "--wait"], { timeout: 120 });
        });
        withPhase("guest.bootstrap", () => {
          // Disable cloud-init for subsequent reboots and remove all Python binaries
          // (including versioned /usr/bin/python3.12) inside the disposable guest.
          g.exec(["/bin/sh", "-c", "touch /etc/cloud/cloud-init.disabled && rm -f /usr/bin/python* /usr/local/bin/python*"]);
          g.exec(["mkdir", "-p", "/bootstrap/native", "/bootstrap/client"]);
          g.copyTree(join(DRAFT, "native"), "/bootstrap/native");
          g.copyTree(join(DRAFT, "client"), "/bootstrap/client");
          g.copy(process.execPath, "/usr/local/bin/node");
          g.exec(["chmod", "0755", "/usr/local/bin/node"]);
          const appSource = process.env.SUBSPACE_PACKAGE_APPLICATION_SOURCE ?? resolve(DRAFT, "..");
          const effectNodeModules = join(appSource, "ts/node_modules");
          if (existsSync(join(effectNodeModules, "effect"))) {
            const effectArchive = join(root, "effect-node-modules.tar");
            run(["tar", "-cf", effectArchive, "-C", effectNodeModules, "effect"]);
            g.copy(effectArchive, "/tmp/effect-node-modules.tar");
            g.exec(["mkdir", "-p", "/node_modules"]);
            g.exec(["tar", "-xf", "/tmp/effect-node-modules.tar", "-C", "/node_modules"]);
            g.exec(["rm", "-f", "/tmp/effect-node-modules.tar"]);
          }
        });
        return g;
      } catch (err) {
        await g.close();
        throw err;
      }
    });
  }

  options(): string[] {
    return [
      "-F", "/dev/null",
      "-oBatchMode=yes",
      "-oIdentitiesOnly=yes",
      "-oIdentityAgent=none",
      "-oStrictHostKeyChecking=yes",
      "-oGlobalKnownHostsFile=/dev/null",
      `-oUserKnownHostsFile=${this.known}`,
      "-oConnectTimeout=2",
      "-oServerAliveInterval=2",
      "-oServerAliveCountMax=2",
      "-i", this.identity,
    ];
  }

  exec(
    args: string[],
    options: { success?: boolean; timeout?: number } = {},
  ): SpawnSyncReturns<Buffer> {
    guestState(this.process);
    let label = "guest.command";
    if (args[0] === "systemctl") {
      const verb = args[1] ?? "other";
      label = `guest.systemctl-${["start", "stop", "restart", "show"].includes(verb) ? verb : "other"}`;
    }
    return withPhase(label, () =>
      run(
        ["ssh", ...this.options(), "-T", "-p", String(this.port), "root@127.0.0.1", args.map(shellQuote).join(" ")],
        options,
      ),
    );
  }

  copy(source: string, destination: string): void {
    withPhase("guest.copy", () => {
      run(["scp", ...this.options(), "-P", String(this.port), source, `root@127.0.0.1:${destination}`], { timeout: 60 });
      this.exec(["chown", "root:root", destination]);
    });
  }

  copyTree(sourceDir: string, destinationDir: string): void {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith("test")) continue;
      const ext = extname(entry.name);
      if (ext === ".ts" || ext === ".mjs" || entry.name === "package.json") {
        this.copy(join(sourceDir, entry.name), `${destinationDir}/${entry.name}`);
      }
    }
  }

  async close(): Promise<void> {
    await withPhase("guest.close", async () => {
      guestState(this.process);
      if (this.process && this.process.exitCode === null && this.process.signalCode === null) {
        const proc = this.process;
        const exited = new Promise<void>(r => proc.once("exit", () => r()));
        proc.kill("SIGTERM");
        const done = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>(r => setTimeout(() => r(false), 10_000)),
        ]);
        if (!done && proc.exitCode === null) {
          proc.kill("SIGKILL");
          await exited;
        }
      }
      this.process = null;
      if (this.errorFd !== null) {
        try { closeSync(this.errorFd); } catch { /* ignore */ }
        this.errorFd = null;
      }
    });
  }
}
