#!/usr/bin/env node
/** Fetch the exact official signed Ubuntu image used by the package fixture. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SHA = "406630c08b5e545fcc7209854b129d47e3af822db128c9f19336593b5a2d3fe0";
const NAME = "ubuntu-24.04-minimal-cloudimg-amd64.img";
const BASE = "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261105/";

function digest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY);
  const hasher = createHash("sha256");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hasher.update(buf.subarray(0, n));
    }
    return hasher.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export async function fetchVmImage(outputInput: string): Promise<void> {
  const output = resolve(outputInput);
  if (existsSync(output)) {
    const info = lstatSync(output);
    if (!info.isFile() || info.isSymbolicLink() || digest(output) !== SHA) {
      throw Error("fixture image digest differs");
    }
    return;
  }
  const parent = dirname(output);
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "ubuntu-image-"));
  try {
    for (const [name, cap] of [
      ["SHA256SUMS", 2 * 1024 * 1024],
      ["SHA256SUMS.gpg", 16384],
      [NAME, 300 * 1024 * 1024],
    ] as const) {
      const response = await fetch(BASE + name, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
      if (!response.ok || !response.body) throw Error(`failed to download ${name}: HTTP ${response.status}`);
      const fd = openSync(join(root, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        let size = 0;
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > cap) throw Error("fixture image download exceeded bounds");
          let offset = 0;
          while (offset < value.byteLength) {
            offset += writeSync(fd, value, offset, value.byteLength - offset, null);
          }
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    const keyring = "/usr/share/keyrings/ubuntu-cloudimage-keyring.gpg";
    const gpg = spawnSync("gpgv", ["--keyring", keyring, join(root, "SHA256SUMS.gpg"), join(root, "SHA256SUMS")], {
      timeout: 30_000,
    });
    if (gpg.status !== 0) throw Error("gpgv verification failed");
    const lines = readFileSync(join(root, "SHA256SUMS"), "utf8").split(/\r?\n/).filter(Boolean);
    const matched = lines.some(line => {
      const parts = line.trim().split(/\s+/);
      return parts.length >= 2 && parts[0] === SHA && parts[parts.length - 1]!.replace(/^\*/, "") === NAME;
    });
    if (!matched || digest(join(root, NAME)) !== SHA) {
      throw Error("official signed image checksum differs");
    }
    linkSync(join(root, NAME), output);
    const dirFd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let output: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--output" && argv[i + 1]) output = argv[++i];
    else throw Error("usage: fetch-vm.ts --output <path>");
  }
  if (!output) throw Error("usage: fetch-vm.ts --output <path>");
  await fetchVmImage(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
