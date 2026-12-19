import {
  base64,
  digest,
  exact,
  integer,
  MAX_PAGE,
  MAX_PLAIN,
  MAX_RECORD,
  type RecoveryClient,
  Refused,
  require,
  sha,
} from "./transport.ts";

function stream(value: unknown): "store" | "controller" {
  require(value === "store" || value === "controller");
  return value;
}

function context(name: unknown, sequence: number): string {
  return "journal:" + stream(name) + ":" + sequence;
}

function chunkContext(name: unknown, sequence: number, index: number): string {
  return "journal-chunk:" + stream(name) + ":" + sequence + ":" + index;
}

function descriptor(client: RecoveryClient, name: unknown, sequence: number, envelope: Buffer) {
  const body = client.decrypt(envelope, context(name, sequence));
  if (body.subarray(0, 3).equals(Buffer.from("J1\0"))) {
    const raw = body.subarray(3);
    return { raw, chunks: [] as string[], size: raw.length, sha256: sha(raw) };
  }
  require(body.subarray(0, 3).equals(Buffer.from("J2\0")), "invalid-journal-envelope");
  const descriptor = JSON.parse(body.subarray(3).toString("utf8")) as Record<string, unknown>;
  exact(descriptor, "size sha256 chunks");
  const totalSize = integer(descriptor.size, 1, MAX_RECORD);
  require(
    Array.isArray(descriptor.chunks) && descriptor.chunks.length === Math.ceil(totalSize / MAX_PLAIN),
    "invalid-journal-chunks",
  );
  return { raw: null, chunks: descriptor.chunks.map(digest), size: totalSize, sha256: digest(descriptor.sha256) };
}

function plaintext(client: RecoveryClient, name: unknown, sequence: number, envelope: Buffer) {
  const info = descriptor(client, name, sequence, envelope);
  if (info.raw) return { value: info.raw, chunks: info.chunks };
  const totalSize = info.size;
  const pieces: Buffer[] = [];
  let size = 0;
  for (const [index, hash] of info.chunks.entries()) {
    require(typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash), "invalid-journal-chunks");
    const object = client.request({ op: "blob-get", sha256: hash });
    const encrypted = base64(object.data);
    require(object.sha256 === hash && sha(encrypted) === hash, "digest-mismatch");
    const piece = client.decrypt(encrypted, chunkContext(name, sequence, index));
    require(piece.length === Math.min(MAX_PLAIN, totalSize - size), "invalid-journal-chunks");
    pieces.push(piece);
    size += piece.length;
  }
  const value = Buffer.concat(pieces);
  require(size === totalSize && sha(value) === info.sha256, "journal-record-digest-mismatch");
  return { value, chunks: info.chunks };
}

// The restricted server sees only opaque objects. Authenticate the current
// head here, including a J2 descriptor, without a second transport request.
export function journalConfirm(client: RecoveryClient, request: unknown) {
  exact(request, "op stream head nonce chunks headSha256");
  require(request.stream === "store" && Array.isArray(request.chunks) && request.chunks.length <= 1024);
  const head = integer(request.head, 1), nonce = digest(request.nonce), chunks = request.chunks.map(digest);
  const live = client.request({ op: "journal-confirm", stream: "store", head, nonce, chunks });
  require(live.head === head, "journal-changed");
  const cipher = base64(live.data), remoteSha256 = sha(cipher);
  require(remoteSha256 === digest(request.headSha256), "journal-changed");
  const info = descriptor(client, "store", head, cipher);
  return { head, proof: digest(live.proof), remoteSha256, sha256: info.sha256,
    size: info.size, chunks: info.chunks };
}

function encryptedRecord(client: RecoveryClient, name: unknown, sequence: number, data: Buffer): Buffer {
  if (data.length + 3 <= MAX_PLAIN) {
    return client.encrypt(Buffer.concat([Buffer.from("J1\0"), data]), context(name, sequence));
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < data.length; offset += MAX_PLAIN) {
    const encrypted = client.encrypt(data.subarray(offset, offset + MAX_PLAIN), chunkContext(name, sequence, chunks.length));
    const hash = sha(encrypted);
    const ack = client.request({ op: "blob-put", sha256: hash, data: encrypted.toString("base64") });
    require(ack.sha256 === hash && ack.size === encrypted.length, "invalid-remote-response");
    chunks.push(hash);
  }
  const metadata = Buffer.from(JSON.stringify({ size: data.length, sha256: sha(data), chunks }));
  return client.encrypt(Buffer.concat([Buffer.from("J2\0"), metadata]), context(name, sequence));
}

export interface DecodedJournalEntry {
  sequence: number;
  sha256: string;
  remoteSha256: string;
  chunks: string[];
  data: string;
}

function decode(client: RecoveryClient, name: unknown, item: unknown): DecodedJournalEntry {
  exact(item, "sequence sha256 data");
  const sequence = integer(item.sequence, 1);
  const encrypted = base64(item.data);
  require(typeof item.sha256 === "string" && sha(encrypted) === item.sha256, "digest-mismatch");
  const { value: data, chunks } = plaintext(client, name, sequence, encrypted);
  return { sequence, sha256: sha(data), remoteSha256: item.sha256, data: data.toString("base64"), chunks };
}

export function journalRead(
  client: RecoveryClient,
  name: unknown,
  afterInput: unknown,
  limitInput: unknown = MAX_PAGE,
): { entries: DecodedJournalEntry[]; head: number } {
  const s = stream(name);
  const after = integer(afterInput);
  const limit = integer(limitInput, 1, MAX_PAGE);
  const result = client.request({ op: "journal-read", stream: s, after, limit });
  require(Array.isArray(result.entries) && result.entries.length <= limit, "invalid-remote-response");
  const head = integer(result.head, after);
  const entries: DecodedJournalEntry[] = [];
  let total = 0;
  for (const [index, item] of (result.entries as any[]).entries()) {
    require(item?.sequence === after + index + 1 && item.sequence <= head, "journal-gap");
    const decoded = decode(client, s, item);
    const size = base64(decoded.data, MAX_RECORD).length;
    if (entries.length && total + size > MAX_RECORD) break;
    total += size;
    entries.push(decoded);
  }
  require(entries.length > 0 || after === head, "journal-gap");
  return { entries, head };
}

export function journalPosition(
  client: RecoveryClient,
  name: unknown,
  sequenceInput: unknown,
): { sequence: number; sha256: string | null; remoteSha256: string | null } {
  const s = stream(name);
  const sequence = integer(sequenceInput);
  if (!sequence) return { sequence: 0, sha256: null, remoteSha256: null };
  const result = journalRead(client, s, sequence - 1, 1);
  require(result.entries[0]?.sequence === sequence, "journal-gap");
  const { sha256, remoteSha256 } = result.entries[0]!;
  return { sequence, sha256, remoteSha256 };
}

export function journalHead(
  client: RecoveryClient,
  name: unknown,
): { sequence: number; sha256: string | null; remoteSha256: string | null } {
  const s = stream(name);
  const result = client.request({ op: "journal-head", stream: s });
  const seq = integer(result.sequence);
  const position = journalPosition(client, s, seq);
  require(position.remoteSha256 === result.sha256, "journal-changed");
  return position;
}

export function journalAppend(
  client: RecoveryClient,
  request: unknown,
): { sequence: number; sha256: string; remoteSha256: string; chunks: string[] } {
  exact(request, "op stream sequence sha256 data");
  const s = stream(request.stream);
  const sequence = integer(request.sequence, 1);
  const data = base64(request.data, MAX_RECORD);
  require(sha(data) === request.sha256, "digest-mismatch");
  const existing = () => {
    const result = journalRead(client, s, sequence - 1, 1);
    const item = result.entries[0];
    if (!item) return undefined;
    require(base64(item.data, MAX_RECORD).equals(data), "immutable-conflict");
    return { sequence, sha256: sha(data), remoteSha256: item.remoteSha256, chunks: item.chunks };
  };
  const previous = existing();
  if (previous) return previous;
  const encrypted = encryptedRecord(client, s, sequence, data);
  try {
    const result = client.request({
      op: "journal-append",
      stream: s,
      sequence,
      sha256: sha(encrypted),
      data: encrypted.toString("base64"),
    });
    require(result.sequence === sequence && result.sha256 === sha(encrypted), "invalid-remote-response");
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    const recovered = existing();
    if (recovered) return recovered;
    throw error;
  }
  const recovered = existing();
  require(recovered !== undefined, "journal-readback-failed");
  return recovered;
}
