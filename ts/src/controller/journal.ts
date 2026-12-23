import { closeSync, existsSync, fsyncSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { json, type Json } from "../storage/codec.ts";
import { JOURNAL_PAGE_BYTES, JOURNAL_PAGE_ENTRIES, type RecoveryCommand } from "../storage/ssh-journal.ts";
import { batch, type Batch } from "./records.ts";
import { ControllerError, refuse } from "./errors.ts";
import { guardRecord } from "./rebuild-policy.ts";
import { preparationRecord } from "./preparation-history.ts";
import { frameRecord, decodeRecord } from "./journal-protocol.ts";

export interface ControllerEvent { readonly seq: number; readonly kind: string; readonly [key: string]: Json }
/** Existing Python controller envelope; store DurableStore envelopes are distinct. */
export interface ReceiptBlobs {
  put(operation: string, index: number, bytes: Buffer): string;
  get(operation: string, index: number, sha256: string): Buffer;
}
export interface ControllerJournal {
  readonly receiptBlobs?: ReceiptBlobs;
  entries(): readonly ControllerEvent[];
  append(value: Batch): void;
  appendEvent(kind: string, data: Readonly<Record<string, Json>>): void;
  appendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): void;
  canAppendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): boolean;
}
const maximumBytes = 512 * 1024 * 1024;
function utf8(raw: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(raw); }
  catch { return refuse("invalid controller journal UTF-8", "invalid"); }
}
function decode(raw: string, sequence: number): ControllerEvent {
  const value = decodeRecord(raw);
  try { json(value); } catch { return refuse("invalid controller journal JSON value", "invalid"); }
  if (!value || typeof value !== "object" || Array.isArray(value) || value.seq !== sequence ||
      typeof value.kind !== "string" || !/^[a-z][a-z_]{0,63}$/.test(value.kind)) refuse("invalid controller journal envelope", "invalid");
  if (value.kind === "batch") {
    if (Object.keys(value).sort().join() !== "batch,kind,seq") refuse("invalid controller batch envelope", "invalid");
    batch(value.batch);
  }
  if (value.kind === "rebuild_guard") guardRecord(value);
  if (["preparation_pending", "preparation_effect", "preparation_abort"].includes(value.kind)) preparationRecord(value);
  return value as ControllerEvent;
}
export function latest(entries: readonly ControllerEvent[]): Map<string, Batch> {
  const result = new Map<string, Batch>();
  for (const event of entries) if (event.kind === "batch") {
    const value = batch(event.batch); result.set(value.bid, value);
  }
  return result;
}
/** Semantic prefix evidence for an append-only controller journal. */
export function journalEvidence(entries: readonly ControllerEvent[], through = entries.length) {
  if (!Number.isSafeInteger(through) || through < 0 || through > entries.length) refuse("invalid controller journal evidence bound", "invalid");
  const sha256 = createHash("sha256");
  for (const event of entries.slice(0, through)) sha256.update(frameRecord(event) + "\n");
  return { sequence: through, sha256: sha256.digest("hex") };
}
function eventData(kind: string, data: Readonly<Record<string, Json>>): Record<string, Json> {
  if (Object.hasOwn(data, "seq") || Object.hasOwn(data, "kind")) refuse("reserved controller event fields", "invalid");
  const value = { kind, ...data }; decode(frameRecord({ seq: 1, ...value }), 1); return value;
}
function digest(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }

/** Python JSONL compatibility. A dedicated existing off-host directory is required.
 * No directory is created and a .down marker never falls back to local authority. */
export class FileControllerJournal implements ControllerJournal {
  private prefix: string[] = [];
  readonly path: string;
  private readonly directory: string;
  private readonly unavailableMarker: string;
  private readonly byteLimit: number;
  private readonly entryLimit: number;
  constructor(directory: string, name = "controller", byteLimit = maximumBytes, entryLimit = 1_000_000) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name) || !statSync(directory).isDirectory() ||
        !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > maximumBytes ||
        !Number.isSafeInteger(entryLimit) || entryLimit < 1 || entryLimit > 1_000_000) refuse("invalid controller journal directory", "invalid");
    this.directory = directory; this.path = join(directory, name + ".jsonl"); this.unavailableMarker = join(directory, name + ".down");
    this.byteLimit = byteLimit; this.entryLimit = entryLimit;
  }
  entries(): readonly ControllerEvent[] {
    if (existsSync(this.unavailableMarker)) refuse("controller journal unavailable", "unavailable");
    if (existsSync(this.path) && statSync(this.path).size > this.byteLimit) refuse("controller journal exceeds replay bounds", "invalid");
    const text = existsSync(this.path) ? utf8(readFileSync(this.path)) : "";
    if (text && !text.endsWith("\n")) refuse("truncated controller journal", "invalid");
    const lines = text ? text.slice(0, -1).split("\n") : [];
    if (lines.length > this.entryLimit || lines.length < this.prefix.length || this.prefix.some((raw, i) => lines[i] !== raw))
      refuse("controller journal prefix changed", "invalid");
    const entries = lines.map((raw, i) => decode(raw, i + 1));
    // A surviving append is acknowledged only after both file and directory sync.
    if (existsSync(this.path)) { const fd = openSync(this.path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
    this.syncDirectory(); this.prefix = lines; return entries;
  }
  append(value: Batch): void {
    this.appendEvent("batch", { batch: batch(value) as unknown as Json });
  }
  appendEvent(kind: string, data: Readonly<Record<string, Json>>): void {
    this.appendEvents([{ kind, data }]);
  }
  private planAppend(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]) {
    const values = events.map(event => eventData(event.kind, event.data)), before = this.entries();
    const rawEvents = values.map((value, index) => frameRecord({ seq: before.length + index + 1, ...value }));
    const currentBytes = existsSync(this.path) ? statSync(this.path).size : 0;
    const addedBytes = rawEvents.reduce((sum, raw) => sum + Buffer.byteLength(raw) + 1, 0);
    const fits = before.length + events.length <= this.entryLimit && currentBytes + addedBytes <= this.byteLimit;
    return { before, rawEvents, fits };
  }
  canAppendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): boolean {
    if (!events.length) return true;
    const values = events.map(event => eventData(event.kind, event.data)), before = this.entries();
    const currentBytes = existsSync(this.path) ? statSync(this.path).size : 0;
    let addedBytes = 0;
    for (const [index, value] of values.entries()) addedBytes += Buffer.byteLength(frameRecord({ seq: before.length + index + 1, ...value })) + 1;
    return before.length + events.length <= this.entryLimit && currentBytes + addedBytes <= this.byteLimit;
  }
  appendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): void {
    if (!events.length) return;
    const { before, rawEvents, fits } = this.planAppend(events);
    if (!fits) refuse("controller journal exceeds replay bounds", "invalid");
    const fd = openSync(this.path, "a", 0o600);
    try { writeFileSync(fd, rawEvents.map(raw => raw + "\n").join("")); fsyncSync(fd); } finally { closeSync(fd); }
    this.syncDirectory();
    const entries = this.entries();
    if (entries.length !== before.length + events.length ||
        rawEvents.some((raw, index) => this.prefix[before.length + index] !== raw))
      refuse("controller journal readback differs", "unavailable");
  }
  private syncDirectory(): void {
    const fd = openSync(this.directory, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

/** Uses the shipped recovery client's authenticated controller stream protocol.
 * Pending exact bytes survive a lost reply within this instance; no alternate backend. */
export class RemoteControllerJournal implements ControllerJournal {
  private pendingBatch: { values: string[]; raws: string[]; start: number } | undefined;
  private prefix: string[] = [];
  private bytes = 0;
  private readonly command: Pick<RecoveryCommand, "request">;
  private readonly byteLimit: number;
  private readonly entryLimit: number;
  constructor(command: Pick<RecoveryCommand, "request">, byteLimit = maximumBytes, entryLimit = 1_000_000) {
    if (!Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > maximumBytes ||
        !Number.isSafeInteger(entryLimit) || entryLimit < 1 || entryLimit > 1_000_000) refuse("invalid controller journal replay bound", "invalid");
    this.command = command; this.byteLimit = byteLimit; this.entryLimit = entryLimit;
  }
  entries(): readonly ControllerEvent[] {
    // Policy must never derive its next write from history that excludes this
    // instance's unresolved exact batch, including a loss before forwarding.
    return this.pendingBatch ? this.confirmPendingBatch(this.pendingBatch) : this.readEntries();
  }
  private callRemote<T>(request: Record<string, unknown>): T {
    try {
      return this.command.request<T>(request);
    } catch (error) {
      if (error instanceof ControllerError) throw error;
      return refuse(error instanceof Error ? error.message : "off-host recovery unavailable", "unavailable");
    }
  }
  readonly receiptBlobs: ReceiptBlobs = {
    put: (operation, index, bytes) => {
      const reply = this.callRemote<{ sha256: string }>({ op: "prover-blob-put", operation, index, data: bytes.toString("base64") });
      if (typeof reply.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(reply.sha256))
        refuse("invalid receipt blob acknowledgment", "unavailable");
      return reply.sha256;
    },
    get: (operation, index, sha256) => {
      const reply = this.callRemote<{ sha256: string; data: string }>({ op: "prover-blob-get", operation, index, sha256 });
      if (reply.sha256 !== sha256 || typeof reply.data !== "string" || reply.data.length > 699052)
        refuse("invalid receipt blob response", "unavailable");
      const bytes = Buffer.from(reply.data, "base64");
      if (!bytes.length || bytes.length > 512 * 1024 || bytes.toString("base64") !== reply.data)
        refuse("invalid receipt blob bytes", "unavailable");
      return bytes;
    },
  };
  private readEntries(): readonly ControllerEvent[] {
    const entries: ControllerEvent[] = [], prefix: string[] = []; let after = 0, bytes = 0, head: number | undefined;
    while (true) {
      const page = this.callRemote<{ head: number; entries: { sequence: number; sha256: string; data: string }[] }>({
        op: "journal-read", stream: "controller", after, limit: JOURNAL_PAGE_ENTRIES });
      if (!page || typeof page !== "object" || !Number.isSafeInteger(page.head) || page.head < after || page.head > this.entryLimit ||
          head !== undefined && head !== page.head || !Array.isArray(page.entries) || page.entries.length > JOURNAL_PAGE_ENTRIES)
        refuse("controller journal prefix changed or exceeds replay bounds", "invalid");
      head = page.head; let pageBytes = 0;
      for (const item of page.entries) {
        if (!item || typeof item !== "object" || typeof item.data !== "string") refuse("invalid controller journal object", "invalid");
        const raw = Buffer.from(item.data, "base64"); bytes += raw.length; pageBytes += raw.length;
        if (raw.toString("base64") !== item.data || pageBytes > JOURNAL_PAGE_BYTES || bytes > this.byteLimit ||
            item.sequence !== after + 1 || item.sha256 !== digest(raw)) refuse("controller journal digest or sequence differs", "invalid");
        const text = utf8(raw);
        entries.push(decode(text, ++after)); prefix.push(text);
      }
      if (after === head) break;
      if (!page.entries.length || after > head) refuse("controller journal prefix incomplete", "invalid");
    }
    if (prefix.length < this.prefix.length || this.prefix.some((raw, i) => prefix[i] !== raw)) refuse("controller journal prefix changed", "invalid");
    this.prefix = prefix; this.bytes = bytes; return entries;
  }
  append(value: Batch): void {
    this.appendEvent("batch", { batch: batch(value) as unknown as Json });
  }
  appendEvent(kind: string, data: Readonly<Record<string, Json>>): void {
    this.appendEvents([{ kind, data }]);
  }
  private planned(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[], before: number) {
    const values = events.map(event => eventData(event.kind, event.data));
    return { values, encoded: values.map(value => JSON.stringify(value)),
      raws: values.map((value, index) => frameRecord({ seq: before + index + 1, ...value })) };
  }
  private fits(before: number, raws: readonly string[]): boolean {
    return before + raws.length <= this.entryLimit &&
      this.bytes + raws.reduce((sum, raw) => sum + Buffer.byteLength(raw), 0) <= this.byteLimit;
  }
  canAppendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): boolean {
    if (!events.length) return true;
    const before = this.entries().length, values = events.map(event => eventData(event.kind, event.data));
    let addedBytes = 0;
    for (const [index, value] of values.entries()) addedBytes += Buffer.byteLength(frameRecord({ seq: before + index + 1, ...value }));
    return before + events.length <= this.entryLimit && this.bytes + addedBytes <= this.byteLimit;
  }
  appendEvents(events: readonly { kind: string; data: Readonly<Record<string, Json>> }[]): void {
    if (!events.length) return;
    const values = events.map(event => eventData(event.kind, event.data)), encoded = values.map(value => JSON.stringify(value));
    let before: readonly ControllerEvent[];
    if (this.pendingBatch) {
      const pending = this.pendingBatch, same = pending.values.length === encoded.length &&
        pending.values.every((value, index) => value === encoded[index]);
      before = this.confirmPendingBatch(pending);
      if (same) return;
    } else before = this.readEntries();
    const start = before.length + 1, batch = this.planned(events, start - 1);
    if (!this.fits(start - 1, batch.raws)) refuse("controller journal exceeds replay bounds", "invalid");
    this.pendingBatch = { values: batch.encoded, raws: batch.raws, start };
    this.confirmPendingBatch(this.pendingBatch, before);
  }
  // The immediately preceding full replay already determines the append
  // position. An interrupted append always starts again with a fresh replay.
  private confirmPendingBatch(batch: { values: string[]; raws: string[]; start: number },
    entries = this.readEntries()): readonly ControllerEvent[] {
    let durable = entries.length - batch.start + 1;
    if (durable < 0) refuse("controller journal prefix changed", "invalid");
    const confirmed = Math.min(durable, batch.raws.length);
    for (let index = 0; index < confirmed; index++)
      if (this.prefix[batch.start - 1 + index] !== batch.raws[index]) refuse("controller journal readback differs", "unavailable");
    const remainingBytes = batch.raws.slice(confirmed).reduce((sum, raw) => sum + Buffer.byteLength(raw), 0);
    if (entries.length + batch.raws.length - confirmed > this.entryLimit || this.bytes + remainingBytes > this.byteLimit)
      refuse("controller journal exceeds replay bounds", "invalid");
    for (let index = confirmed; index < batch.raws.length; index++) {
      const sequence = batch.start + index, raw = batch.raws[index]!, sha256 = digest(raw);
      const response = this.callRemote<{ sequence: number; sha256: string }>({
        op: "journal-append", stream: "controller", sequence, sha256, data: Buffer.from(raw).toString("base64") });
      if (!response || typeof response !== "object" || response.sequence !== sequence || response.sha256 !== sha256)
        refuse("controller journal acknowledgment differs", "unavailable");
    }
    entries = this.readEntries(); durable = entries.length - batch.start + 1;
    if (durable < batch.raws.length || batch.raws.some((raw, index) => this.prefix[batch.start - 1 + index] !== raw))
      refuse("controller journal readback differs", "unavailable");
    if (this.pendingBatch === batch) this.pendingBatch = undefined;
    return entries;
  }
}
