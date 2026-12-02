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
function openObject(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
      const input = openObject(join(source, name));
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
function measure(dir: string, count: number) {
  const pages = [], syncTimes: number[] = [];
  const start = performance.now();
  let after = 0;
  while (after < entries) {
    const pageStart = performance.now(), names = readdirSync(dir).sort().slice(after, after + count);
    let returned = 0, size = 0, fileSyncMs = 0;
    for (const name of names) {
      const fd = openObject(join(dir, name));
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
  return { elapsedMs: performance.now() - start, pages, fileSyncCount: syncTimes.length,
    fileSyncMs: pages.reduce((sum,p) => sum+p.fileSyncMs,0), directorySyncMs: pages.reduce((sum,p) => sum+p.directorySyncMs,0),
    fileSyncP95Ms: syncTimes[Math.ceil(syncTimes.length * 0.95)-1], worstFileSyncMs: syncTimes.at(-1),
    worstPageMs: Math.max(...pages.map(p => p.pageMs)) };
}
function main() {
  const [input, parent, page, ...extra] = process.argv.slice(2);
  if (!input || !parent || !page || extra.length || !["1024","2048","8192"].includes(page))
    reject("usage: node measure-read-sync.ts HISTORY SCRATCH_PARENT 1024|2048|8192");
  const history = realpathSync(input), target = realpathSync(parent), rel = relative(history, target);
  if (!rel.startsWith(".." + sep) && rel !== "..") reject("scratch parent overlaps history");
  if (!lstatSync(target).isDirectory()) reject("scratch parent must exist");
  const own = mkdtempSync(join(target, "o149-sync-"));
  try {
    stage(history, own);
    const store = join(own, "store");
    const first = measure(store, Number(page)), second = measure(store, Number(page));
    console.log(JSON.stringify({ version: 1, historySha256, node: process.version, pageEntries: Number(page),
      entries, first, second }));
  } finally { rmSync(own, { recursive: true, force: true }); }
}
try { main(); } catch (error) {
  // OS errors can include the operator's paths. Emit only a code in that case.
  const message = error instanceof Error && !("code" in error) ? error.message : String((error as NodeJS.ErrnoException)?.code || "io-error");
  console.error(message); process.exitCode = 1;
}
