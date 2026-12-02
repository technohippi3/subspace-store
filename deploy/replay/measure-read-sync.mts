// Local filesystem diagnostic for the encrypted O149 fixture. Run with Node 24.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const historySha256 = "3825e0540c8652d7391986b5e5c6cde643d21a9810e2bf15bed0cf58d28f19a5";
const entries = 24_002, maxBytes = 1024 * 1024;
const encrypted = Buffer.from("SSREC1\0");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function reject(message: string): never { throw new Error(message); }
function openObject(file: string, suppressAtime = false) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (suppressAtime ? constants.O_NOATIME : 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < encrypted.length || st.size > maxBytes) reject("fixture object rejected");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const start = performance.now();
  try { fsyncSync(fd); return performance.now() - start; } finally { closeSync(fd); }
}
function stage(history: string, scratch: string) {
  const digest = createHash("sha256");
  for (const group of ["blobs", "store"]) {
    const source = join(history, group), destination = join(scratch, group);
    if (!lstatSync(source).isDirectory()) reject("fixture directory rejected");
    const files = readdirSync(source).sort();
    if (files.length !== (group === "store" ? entries : 2)) reject("fixture count differs");
    mkdirSync(destination, { mode: 0o700 });
    for (const [i, name] of files.entries()) {
      if (group === "store" ? name !== String(i + 1).padStart(16, "0") + ".json" : !/^[0-9a-f]{64}$/.test(name)) reject("fixture name differs");
      const input = openObject(join(source, name), true);
      let bytes: Buffer;
      try { bytes = readFileSync(input); } finally { closeSync(input); }
      const hash = sha(bytes);
      if (!bytes.subarray(0, encrypted.length).equals(encrypted) || group === "blobs" && hash !== name) reject("fixture ciphertext differs");
      digest.update(group + "/" + name + " " + hash + "\n");
      const copy = openSync(join(destination, name), "wx", 0o600);
      try { writeFileSync(copy, bytes); } finally { closeSync(copy); }
    }
  }
  if (digest.digest("hex") !== historySha256) reject("fixture history checksum differs");
  // The O149 installation fixture flushes its copied objects before the first SSH read.
  for (const group of ["store", "blobs"]) {
    const dir = join(scratch, group);
    for (const name of readdirSync(dir)) {
      const fd = openObject(join(dir, name));
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    syncDirectory(dir);
  }
  syncDirectory(scratch);
}
function measure(dir: string, count: number, suppressAtime: boolean) {
  const pages = [], syncTimes: number[] = [];
  const start = performance.now();
  let after = 0;
  while (after < entries) {
    const pageStart = performance.now(), names = readdirSync(dir).sort().slice(after, after + count);
    let returned = 0, size = 0, fileSyncMs = 0;
    for (const name of names) {
      const fd = openObject(join(dir, name), suppressAtime);
      try {
        const bytes = readFileSync(fd);
        const at = performance.now(); fsyncSync(fd);
        const ms = performance.now() - at;
        fileSyncMs += ms; syncTimes.push(ms);
        // The helper reads and syncs the first over-limit object before breaking.
        if (returned && size + bytes.length > 8 * maxBytes) break;
        size += bytes.length; returned++;
      } finally { closeSync(fd); }
    }
    const directorySyncMs = syncDirectory(dir);
    if (!returned) reject("empty fixture page");
    pages.push({ after, returned, fileSyncMs, directorySyncMs, pageMs: performance.now() - pageStart });
    after += returned;
  }
  syncTimes.sort((a,b) => a-b);
  const fileSyncMs = pages.reduce((sum, p) => sum + p.fileSyncMs, 0);
  const directorySyncMs = pages.reduce((sum, p) => sum + p.directorySyncMs, 0);
  return { elapsedMs: performance.now() - start, pages, fileSyncCount: syncTimes.length,
    fileSyncMs, meanFileSyncMs: fileSyncMs / syncTimes.length, directorySyncMs, meanDirectorySyncMs: directorySyncMs / pages.length,
    fileSyncP95Ms: syncTimes[Math.ceil(syncTimes.length * 0.95)-1], worstFileSyncMs: syncTimes.at(-1),
    worstPageMs: Math.max(...pages.map(p => p.pageMs)) };
}
// Resolve the scratch descriptor's mount, including bind mounts and stacked mountpoints.
// Keep host paths, volume labels, network endpoints and credentials out of receipts.
function mountOptions(raw: string) {
  const publicValues = /^(?:errors|data|commit|discard|compress|compress-force|journal_checksum|lazytime|atime|nodatacow|sunit|swidth|attr2|logbufs|logbsize|retrans|timeo|vers|rsize|wsize)$/;
  return raw.split(",").map(option => {
    const equal = option.indexOf("=");
    if (equal < 0) return /^[a-z0-9_-]+$/i.test(option) ? option : "<redacted>";
    const key = option.slice(0, equal), value = option.slice(equal + 1);
    if (!/^[a-z0-9_-]+$/i.test(key)) return "<redacted>";
    return key + "=" + (publicValues.test(key) && /^[a-z0-9.:-]+$/i.test(value) ? value : "<redacted>");
  });
}
function scratchMount(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
    const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    const line = readFileSync("/proc/self/mountinfo", "utf8").split("\n").find(row => row.startsWith(id + " "));
    if (!line) return reject("cannot identify the scratch filesystem");
    const [pre, post] = line.split(" - "), mount = pre?.split(" ")[5], [type,, superblock] = post?.split(" ") ?? [];
    if (!mount || !type || !superblock) return reject("invalid scratch mount metadata");
    return { type, mountOptions: mountOptions(mount), superblockOptions: mountOptions(superblock) };
  } finally { closeSync(fd); }
}
function main() {
  const [input, parent, page, order = "normal-first", ...extra] = process.argv.slice(2);
  if (!input || !parent || !page || extra.length || !["2048","8192"].includes(page) || !["normal-first","noatime-first"].includes(order))
    reject("usage: node measure-read-sync.mts HISTORY SCRATCH_PARENT 2048|8192 [normal-first|noatime-first]");
  if (process.platform !== "linux" || typeof constants.O_NOATIME !== "number") reject("Linux O_NOATIME is required");
  const history = realpathSync(input), target = realpathSync(parent), rel = relative(history, target);
  if (!rel.startsWith(".." + sep) && rel !== "..") reject("scratch parent overlaps history");
  if (!lstatSync(target).isDirectory()) reject("scratch parent must exist");
  const mount = scratchMount(target), modes = [];
  for (const noatime of order === "normal-first" ? [false, true] : [true, false]) {
    const own = mkdtempSync(join(target, "o149-sync-"));
    try {
      stage(history, own);
      const store = join(own, "store"), first = measure(store, Number(page), noatime), warm = measure(store, Number(page), noatime);
      modes.push({ mode: noatime ? "O_NOATIME" : "normal", first, warm });
    } finally { rmSync(own, { recursive: true, force: true }); }
  }
  console.log(JSON.stringify({ version: 2, historySha256, node: process.version, pageEntries: Number(page),
    entries, mount, order, modes }));
}
try { main(); } catch (error) {
  // OS errors can include the operator's paths. Emit only a code in that case.
  const message = error instanceof Error && !("code" in error) ? error.message : String((error as NodeJS.ErrnoException)?.code || "io-error");
  console.error(message); process.exitCode = 1;
}
