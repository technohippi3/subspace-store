/** Bounded count; byte limits may yield an earlier nonempty page. */
export const JOURNAL_PAGE_ENTRIES = 8192;
export const JOURNAL_PAGE_BYTES = 16 * 1024 * 1024;
export interface RecoveryBackendReference { readonly version:1; readonly node:string; readonly client:string; readonly config:string }
export function backendReference(value:unknown):RecoveryBackendReference {
  const invalid=()=>{throw Error("invalid recovery backend reference");};
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join()!=="client,config,node,version")return invalid();
  const v=value as Record<string,unknown>;
  if(v.version!==1)return invalid();
  for(const key of ["node","client","config"])if(typeof v[key]!=="string"||!isAbsolute(v[key])||v[key].includes("\0")||v[key].length>4096)return invalid();
  if(new Set([v.node,v.client,v.config]).size!==3)return invalid();
  return {version:1,node:v.node as string,client:v.client as string,config:v.config as string};
}
export function sameBackend(a:RecoveryBackendReference|undefined,b:RecoveryBackendReference|undefined):boolean {
  return a===undefined||b===undefined?a===b:["version","node","client","config"].every(key=>a[key as keyof RecoveryBackendReference]===b[key as keyof RecoveryBackendReference]);
}
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
// These two imports are the owning runtime's existing storage contract.
import { decode, type Entry } from './codec.ts';
import type { Journal, JournalIdentity } from './journal.ts';

export class RecoveryCommand {
  readonly node: string; readonly client: string; readonly config: string;
  constructor(node: string, client: string, config: string) { this.node = node; this.client = client; this.config = config; }
  request<T>(request: object): T {
    const input = JSON.stringify(request);
    if (Buffer.byteLength(input) > 24 * 1024 * 1024) throw Error('recovery request exceeds bounds');
    const result = spawnSync(this.node, [this.client, '--config', this.config], {
      input, timeout: (request as { op?: unknown }).op === 'snapshot-get' || (request as { op?: unknown }).op === 'snapshot-put' ? 300_000 : 30_000, maxBuffer: 24 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (result.error || result.status !== 0) {
      const operation = typeof (request as { op?: unknown }).op === 'string' && /^[a-z-]{1,64}$/.test((request as { op: string }).op) ? (request as { op: string }).op : 'unknown';
      let code = 'unavailable';
      try {
        const row = JSON.parse(result.stdout.toString()) as { ok?: unknown; code?: unknown };
        if (row.ok === false && typeof row.code === 'string' && /^[a-z-]{1,64}$/.test(row.code)) code = row.code;
      } catch { /* keep the sanitized fallback */ }
      throw Error(`off-host recovery unavailable operation=${operation} code=${code}`);
    }
    try {
      const value = JSON.parse(result.stdout.toString()) as { ok?: unknown };
      if (value.ok !== true) throw Error();
      return value as T;
    } catch { throw Error('off-host recovery response invalid'); }
  }
}
interface Evidence {
  sha256: string;
  remoteSha256: string;
  chunks: string[];
}
interface Prefix {
  installation: string;
  seal: string;
  hashes: Buffer[];
  blobs: Set<string>;
  bytes: number;
  last?: Evidence & { size: number };
}
const validHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function record(prefix: Prefix, item: Evidence, size: number) {
  if (!validHash(item.remoteSha256) || !Array.isArray(item.chunks) || item.chunks.length > 17 ||
      !item.chunks.every(validHash) || (size > 1024 * 1024 - 38 && !item.chunks.length))
    throw Error("journal ciphertext evidence invalid");
  prefix.hashes.push(Buffer.from(item.remoteSha256, "hex"));
  for (const hash of item.chunks) prefix.blobs.add(hash);
  prefix.last = { sha256: item.sha256, remoteSha256: item.remoteSha256, chunks: [...item.chunks], size };
  prefix.bytes += size;
}

// The caller owns replayed changes. Keep only immutable identities after
// validating lineage so later mutation cannot rewrite confirmation evidence.
function identity({ seq, store, hash }: Entry): JournalIdentity {
  return Object.freeze({ seq, store, hash });
}

export class SshJournal implements Journal {
  private entries: JournalIdentity[] | undefined;
  private prefix: Prefix | undefined;
  readonly command: RecoveryCommand;
  constructor(command: RecoveryCommand) { this.command = command; }
  read(): readonly Entry[] {
    const entries: Entry[] = []; let after = 0, bytes = 0, head:number|undefined;
    let prefix: Prefix | undefined;
    while (true) {
      const page = this.command.request<{ entries: (Evidence & { sequence: number; data: string })[]; head: number; installation?: string; seal?: string }>(
        { op: 'journal-read', stream: 'store', after, limit: JOURNAL_PAGE_ENTRIES, ...(prefix && { seal: prefix.seal }) });
      if (!Array.isArray(page.entries) || page.entries.length>JOURNAL_PAGE_ENTRIES || !Number.isSafeInteger(page.head) || page.head < after || page.head > 1_000_000 || head!==undefined&&page.head!==head) throw Error('journal prefix invalid');
      if (after === 0 && (page.seal !== undefined || page.installation !== undefined)) {
        if (typeof page.installation !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(page.installation) ||
            typeof page.seal !== "string" || !/^[a-zA-Z0-9+/]{47}=$/.test(page.seal)) throw Error("journal context invalid");
        prefix = { installation: page.installation, seal: page.seal, hashes: [], blobs: new Set(), bytes: 0 };
      }
      if (page.seal !== prefix?.seal || page.installation !== prefix?.installation)
        throw Error("journal context changed");
      head=page.head;
      let pageBytes = 0;
      for (const item of page.entries) {
        if (typeof item.data !== "string") throw Error("journal record invalid");
        const raw = Buffer.from(item.data, 'base64'); bytes += raw.length; pageBytes += raw.length;
        if (raw.toString('base64')!==item.data || pageBytes > JOURNAL_PAGE_BYTES || bytes > 512 * 1024 * 1024 || entries.length >= 1_000_000 || item.sequence !== after + 1 ||
          typeof item.sha256 !== 'string' || createHash('sha256').update(raw).digest('hex') !== item.sha256) throw Error('journal replay bounds or digest invalid');
        const entry = decode(raw.toString()); const previous = entries.at(-1);
        if (entry.seq !== after + 1 || entry.previous !== (previous?.hash ?? null) || previous && entry.store !== previous.store) throw Error('journal lineage invalid');
        if (prefix) record(prefix, item, raw.length);
        entries.push(entry); after++;
      }
      if (after === page.head) { this.entries = entries.map(identity); this.prefix = prefix; return entries; }
      if (!page.entries.length || after > page.head) throw Error('journal prefix changed');
    }
  }
  confirmedHistory(): readonly JournalIdentity[] {
    const prefix = this.prefix, entries = this.entries;
    // Older clients without replay evidence must still deliver every live
    // decrypted byte. Never retry a failed confirmation via another path.
    if (!prefix || !entries) return this.read().map(identity);
    const head = entries.length, last = prefix.last;
    if (!head || !last || prefix.hashes.length !== head || prefix.blobs.size > 1024)
      throw Error("journal evidence incomplete");
    const nonce = randomBytes(32).toString("hex"), chunks = [...prefix.blobs].sort();
    const expected = createHash("sha256").update(JSON.stringify(["store-confirm-v1", prefix.installation, nonce, head, chunks.length]));
    for (const hash of prefix.hashes) expected.update(hash);
    for (const hash of chunks) expected.update(hash, "hex");
    const live = this.command.request<Evidence & { head: number; proof: string; size: number }>({
      op: "journal-confirm", stream: "store", head, nonce, chunks, seal: prefix.seal, headSha256: last.remoteSha256,
    });
    if (live.head !== head || live.proof !== expected.digest("hex") || live.remoteSha256 !== last.remoteSha256 ||
        live.sha256 !== last.sha256 || live.size !== last.size || JSON.stringify(live.chunks) !== JSON.stringify(last.chunks))
      throw Error("live journal prefix differs from verified replay");
    return entries.slice();
  }
  append(input: Entry): undefined {
    const raw = JSON.stringify(input), value = decode(raw);
    if (!this.entries) this.read();
    const entries = this.entries!;
    const previous = entries.at(-1);
    if (value.seq > entries.length && (value.seq !== entries.length + 1 || value.previous !== (previous?.hash ?? null) || previous && value.store !== previous.store)) throw Error('journal append lineage invalid');
    const prefix = this.prefix;
    if (value.seq > 1_000_000 || (prefix && value.seq > entries.length && prefix.bytes + Buffer.byteLength(raw) > 512 * 1024 * 1024))
      throw Error("journal replay bounds exceeded");
    const ack = this.command.request<Evidence & { sequence: number }>({ op: 'journal-append', stream: 'store', sequence: value.seq,
      ...(prefix && { seal: prefix.seal }),
      sha256: createHash('sha256').update(raw).digest('hex'), data: Buffer.from(raw).toString('base64') });
    if (ack.sequence !== value.seq || ack.sha256 !== createHash('sha256').update(raw).digest('hex')) throw Error('journal acknowledgment invalid');
    if (value.seq === entries.length + 1) {
      if (prefix) record(prefix, ack, Buffer.byteLength(raw));
      entries.push(identity(value));
    } else if (prefix && prefix.hashes[value.seq - 1]?.toString("hex") !== ack.remoteSha256)
      throw Error("journal retry changed stored ciphertext");
    return undefined;
  }
}

/** Created lazily inside DurableStore ownership; an error never selects FileJournal. */
export function backendStorage(reference:RecoveryBackendReference|undefined) {
  return reference?{makeJournal:()=>new SshJournal(new RecoveryCommand(reference.node,reference.client,reference.config))}:{};
}
