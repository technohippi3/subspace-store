import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync, lstatSync, fstatSync, constants, copyFileSync, mkdtempSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Data, Effect } from "effect";
import { decode, entry, validateChanges, type Change, type Entry, type Json } from "./codec.ts";
import { FileJournal, type Journal } from "./journal.ts";
import { SshJournal } from "./ssh-journal.ts";
import { ownDatabase } from "./ownership.ts";

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string; readonly reason: string; readonly message: string;
}> {}
function attempt<A>(operation: string, work: () => A): Effect.Effect<A, StorageError> {
  return Effect.try({ try: work, catch: error => {
    const reason = error instanceof Error ? error.message : "storage operation failed";
    return new StorageError({ operation, reason, message: `${operation}: ${reason}` });
  } });
}
export interface StorageConfig {
  readonly database: string;
  readonly journalDirectory: string;
  readonly restore?: boolean;
  /** Recovery inspection may only open an already quarantined database. */
  readonly requireRestore?: boolean;
  /** Domain validation runs on the complete projection before publication. */
  readonly validateRestore?: (records: readonly Change[], sequence: number) => void;
  /** Constructed after ownership; adapters must acknowledge only durable readback. */
  readonly makeJournal?: () => Journal;
}
export interface Receipt { readonly seq: number; readonly acknowledged: boolean }
export interface RecordValue { readonly value: Json; readonly seq: number; readonly acknowledged: boolean }
interface Saved { seq: number; payload: string; acknowledged: number }

/** Validate exact outbox/journal lineage before any projection write. */
function historyPrefix(local: Saved[], history: readonly Entry[], identity: string, restoring: boolean): Entry[] {
  if (restoring && local.length > history.length) throw Error("restore working file exceeds journal history");
  const decoded = local.map(row => decode(row.payload));
  let previous: Entry | undefined;
  let pending = false;
  for (let i = 0; i < Math.max(local.length, history.length); i++) {
    const row = local[i], remote = history[i], saved = decoded[i];
    const value = saved ?? remote;
    if (!value || value.seq !== i + 1 || value.store !== identity ||
        value.previous !== (previous?.hash ?? null) || (row && row.seq !== value.seq))
      throw Error("database/journal sequence or identity mismatch");
    if (row && row.acknowledged !== 0 && row.acknowledged !== 1) throw Error("invalid acknowledgment marker");
    if (row?.acknowledged === 0) pending = true;
    else if (row && pending) throw Error("database acknowledgments are not a prefix");
    if (saved && remote && saved.hash !== remote.hash) throw Error("database and journal disagree");
    if (!remote && row?.acknowledged === 1) throw Error("acknowledged history is missing from journal");
    previous = value;
  }
  return decoded;
}
function stageIdentity(path: string, history: readonly Entry[]): Stats {
  // SQLite may recover WAL/SHM even while inspecting. Prove lineage from an
  // isolated copy, so an untrusted preexisting stage is never opened by SQLite.
  const held = new Map<string, { fd:number; info:Stats }>();
  let inspection: string | undefined;
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const named=lstatSync(path+suffix,{throwIfNoEntry:false});
      if (!named) { if (!suffix) throw Error("restore working path disappeared"); continue; }
      const fd=openSync(path+suffix,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const info=fstatSync(fd); held.set(suffix,{fd,info});
      if (!info.isFile() || info.nlink!==1 || (info.mode&0o022)!==0 || ![0,process.geteuid!()].includes(info.uid) || named.dev!==info.dev || named.ino!==info.ino)
        throw Error("unsafe restore working path or sidecar");
    }
    inspection=mkdtempSync(join(tmpdir(),"subspace-restore-inspection-"));
    const copy=join(inspection,"stage.db");
    for (const [suffix,value] of held) if (suffix!=="-shm") copyFileSync(`/proc/self/fd/${value.fd}`,copy+suffix);
    const stage=new DatabaseSync(copy);
    try {
      const tables=stage.prepare("select name from sqlite_master where type='table' order by name").all().map(row=>row.name);
      if (tables.join()!=="outbox,records,store_meta") throw Error("unrecognized restore working schema");
      const meta=stage.prepare("select version,store,restored from store_meta where id=1").get();
      if (!meta || meta.version!==1 || meta.restored!==1 || meta.store!==history[0]!.store) throw Error("restore working identity differs from journal");
      historyPrefix(stage.prepare("select seq,payload,acknowledged from outbox order by seq").all() as unknown as Saved[],history,meta.store as string,true);
    } finally { stage.close(); }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const named=lstatSync(path+suffix,{throwIfNoEntry:false}),original=held.get(suffix)?.info;
      if (original ? !named || named.dev!==original.dev || named.ino!==original.ino || named.size!==original.size || named.mode!==original.mode || named.mtimeMs!==original.mtimeMs || named.ctimeMs!==original.ctimeMs : !!named)
        throw Error("restore working path or sidecar changed");
    }
    return held.get("")!.info;
  } finally {
    for (const value of held.values()) closeSync(value.fd);
    if (inspection) rmSync(inspection,{recursive:true});
  }
}

const schema = `
  create table store_meta (id integer primary key check(id=1), version integer not null,
                          store text not null, restored integer not null);
  create table records (kind text not null, key text not null, value text not null,
                        seq integer not null, primary key(kind,key));
  create table outbox (seq integer primary key, payload text not null,
                       acknowledged integer not null check(acknowledged in (0,1)));
  create index outbox_pending on outbox(acknowledged,seq);
`;

/** Persistence only. Domain commands must validate their records and withhold
 * every external effect until its receipt is acknowledged. Neither this class
 * nor its journal sends Bitcoin transactions or authorizes public sales. */
export class DurableStore {
  private readonly db: DatabaseSync;
  private readonly journal: Journal;
  private readonly release: () => void;
  private readonly identity: string;
  private closed = false;
  private journalFailure: string | null = null;
  private constructor(db: DatabaseSync, journal: Journal, release: () => void, identity: string) {
    this.db = db; this.journal = journal; this.release = release; this.identity = identity;
  }
  static open(config: StorageConfig) {
    return Effect.acquireRelease(attempt("open", () => {
      const release = ownDatabase(config.database);
      let db: DatabaseSync | undefined;
      let createdStage: {path:string;dev:number;ino:number;fd:number} | undefined;
      let published = false;
      let previousStage: Stats | undefined;
      try {
        const journal = config.makeJournal?.() ?? new FileJournal(config.journalDirectory);
        // The built-in SSH reader returns newly decoded records, retaining only
        // immutable identities. Isolate and revalidate all other implementations,
        // including adapters that override read() on that class.
        const reader = journal.read;
        const history = reader === SshJournal.prototype.read && journal instanceof SshJournal
          ? reader.call(journal)
          : reader.call(journal).map(value => decode(JSON.stringify(value)));
        const existing = existsSync(config.database);
        if (config.requireRestore && !existing) throw Error("recovery requires an existing restored database");
        if (config.restore && ["", "-wal", "-shm", "-journal"].some(suffix => lstatSync(config.database + suffix, { throwIfNoEntry:false }) !== undefined))
          throw Error("restore never overwrites an existing database or sidecar");
        if (!config.restore && !existing && history.length > 0) throw Error("restore required: journal already has history");
        if (config.restore && history.length === 0) throw Error("journal is empty; nothing to restore");
        const working = config.restore ? config.database + ".restoring" : config.database;
        if (config.restore) {
          const previous = lstatSync(working, { throwIfNoEntry: false });
          if (previous) previousStage=stageIdentity(working, history);
          else {
            if (["-wal", "-shm", "-journal"].some(suffix => lstatSync(working + suffix, { throwIfNoEntry:false }))) throw Error("orphan restore working sidecars require inspection");
            const fd = openSync(working, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try { const info=fstatSync(fd); createdStage={path:working,dev:info.dev,ino:info.ino,fd}; } catch (error) { closeSync(fd); throw error; }
          }
        } else if (!existsSync(working)) closeSync(openSync(working, "wx", 0o600));
        db = new DatabaseSync(working);
        if (previousStage) {
          const named=lstatSync(working);
          if (!named.isFile() || named.nlink!==1 || named.dev!==previousStage.dev || named.ino!==previousStage.ino) throw Error("restore working path changed before opening");
        }
        const tables = db.prepare("select name from sqlite_master where type='table'").all();
        if (!tables.some(row => row.name === "store_meta")) {
          if (history.length > 0 && !config.restore) throw Error("restore required: database has no store metadata");
          if (tables.length > 0) throw Error("unsupported database; use a fresh data path or explicit import");
          db.exec("begin immediate");
          try {
            db.exec(schema);
            db.prepare("insert into store_meta values(1,1,?,?)")
              .run(history[0]?.store ?? randomUUID(), config.restore ? 1 : 0);
            db.exec("commit");
          } catch (error) { db.exec("rollback"); throw error; }
        }
        const meta = db.prepare("select * from store_meta where id=1").get();
        if (!meta || meta.version !== 1 || typeof meta.store !== "string") throw Error("unsupported storage schema");
        if (config.requireRestore && meta.restored !== 1) throw Error("database is not awaiting restore reconciliation");
        // Configure only after recognizing the database. Never migrate a
        // Python database or an unknown future version by opening it.
        chmodSync(working, 0o600);
        db.exec("pragma journal_mode=wal; pragma synchronous=full; pragma foreign_keys=on;");
        const store = new DurableStore(db, journal, release, meta.store);
        if (config.restore && meta.restored !== 1) throw Error("working file is not a restore");
        store.reconcile(history, config.restore ?? false);
        if (config.restore) config.validateRestore?.(store.projectedRecords(), history.length);
        store.flushSync();
        if (config.restore) {
          // A partially replayed working file is never the serving path.
          // Retry may reuse it; publish only a complete, checkpointed image.
          db.exec("pragma wal_checkpoint(truncate); pragma journal_mode=delete;");
          db.close();
          linkSync(working, config.database); // Atomic and never overwrites.
          published = true;
          const directory = openSync(dirname(resolve(config.database)), "r");
          try { fsyncSync(directory); } finally { closeSync(directory); }
          unlinkSync(working);
          db = new DatabaseSync(config.database);
          db.exec("pragma journal_mode=wal; pragma synchronous=full; pragma foreign_keys=on;");
          return new DurableStore(db, journal, release, meta.store);
        }
        return store;
      } catch (error) {
        try { if (db?.isOpen) db.close(); } finally {
          try {
            if (createdStage && !published) {
              const named=lstatSync(createdStage.path,{throwIfNoEntry:false});
              const sidecars=["-wal","-shm","-journal"].some(suffix=>lstatSync(createdStage!.path+suffix,{throwIfNoEntry:false}));
              // Only our newly-created, unchanged inode is disposable. A crash,
              // foreign file or ambiguous sidecar remains evidence for inspection.
              if (named?.dev===createdStage.dev && named.ino===createdStage.ino && named.nlink===1 && !sidecars) {
                unlinkSync(createdStage.path);
                const directory=openSync(dirname(resolve(createdStage.path)),"r");
                try { fsyncSync(directory); } finally { closeSync(directory); }
              }
            }
          } finally { release(); }
        }
        throw error;
      } finally {
        if (createdStage) closeSync(createdStage.fd);
      }
    }), store => Effect.sync(() => store.close()));
  }
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } finally { this.release(); }
  }
  private saved(): Saved[] {
    return this.db.prepare("select seq,payload,acknowledged from outbox order by seq").all() as unknown as Saved[];
  }
  private put(value: Entry): void {
    const statement = this.db.prepare("insert into records values(?,?,?,?) on conflict(kind,key) " +
      "do update set value=excluded.value,seq=excluded.seq");
    for (const change of value.changes) statement.run(change.kind, change.key, JSON.stringify(change.value), value.seq);
  }
  private reconcile(history: readonly Entry[], restoring: boolean): void {
    const local = this.saved(), decoded = historyPrefix(local, history, this.identity, restoring);
    // Replay into the projection atomically, including a journal ahead of a
    // coordinated SQLite snapshot. Retain pending local records for retry.
    this.db.exec("begin immediate");
    try {
      this.db.exec("delete from records");
      const insert = this.db.prepare("insert into outbox values(?,?,1)");
      const acknowledge = this.db.prepare("update outbox set acknowledged=1 where seq=?");
      for (const value of history) {
        const saved = local[value.seq - 1];
        if (!saved) insert.run(value.seq, JSON.stringify(value));
        else if (!saved.acknowledged) acknowledge.run(value.seq);
      }
      // Retain the entire outbox. Only the final change to each key is
      // observable in the rebuilt projection, including a pending local tail.
      const put = this.db.prepare("insert into records values(?,?,?,?)");
      const projected = new Set<string>();
      for (let i = Math.max(local.length, history.length) - 1; i >= 0; i--) {
        const value = decoded[i] ?? history[i]!;
        for (const { kind, key, value: record } of value.changes) {
          const id = JSON.stringify([kind, key]);
          if (projected.has(id)) continue;
          put.run(kind, key, JSON.stringify(record), value.seq);
          projected.add(id);
        }
      }
      this.db.exec("commit");
    } catch (error) { this.db.exec("rollback"); throw error; }
  }
  private flushSync(): boolean {
    for (const row of this.db.prepare("select seq,payload,acknowledged from outbox " +
      "where acknowledged=0 order by seq").all() as unknown as Saved[]) {
      try {
        const publication: unknown = this.journal.append(decode(row.payload));
        if (publication !== undefined) {
          if (publication instanceof Promise) void publication.catch(() => {});
          throw Error("journal backend must acknowledge synchronously");
        }
      }
      catch (error) {
        this.journalFailure = error instanceof Error ? error.message : "journal unavailable";
        return false; // No acknowledgment; the outbox remains retryable.
      }
      this.db.prepare("update outbox set acknowledged=1 where seq=?").run(row.seq);
    }
    this.journalFailure = null;
    return true;
  }
  commit(changes: readonly Change[]): Effect.Effect<Receipt, StorageError> {
    return attempt("commit", () => {
      if (this.closed) throw Error("store is closed");
      validateChanges(changes);
      const last = this.db.prepare("select payload from outbox order by seq desc limit 1").get();
      const previous = last ? decode(last.payload as string) : undefined;
      const value = entry(this.identity, (previous?.seq ?? 0) + 1, previous?.hash ?? null, changes);
      this.db.exec("begin immediate");
      try {
        this.db.prepare("insert into outbox values(?,?,0)").run(value.seq, JSON.stringify(value));
        this.put(value);
        this.db.exec("commit");
      } catch (error) { this.db.exec("rollback"); throw error; }
      return { seq: value.seq, acknowledged: this.flushSync() };
    });
  }
  flush(): Effect.Effect<boolean, StorageError> { return attempt("flush", () => this.flushSync()); }
  /** Live proof for the application send gate, immediately before its RPC.
   * A historical SQLite acknowledgment alone is not an availability probe. */
  confirm(seq: number): Effect.Effect<boolean, StorageError> {
    return this.confirmAll([seq]);
  }
  /** One live prefix for one decision, never reused across a write or RPC. */
  confirmAll(sequences: readonly number[]): Effect.Effect<boolean, StorageError> {
    return attempt("confirm", () => {
      if (!sequences.length) return false;
      const lookup = this.db.prepare("select payload,acknowledged from outbox where seq=?");
      const targets = new Map<number, string>();
      for (const seq of new Set(sequences)) {
        if (!Number.isSafeInteger(seq) || seq < 1) return false;
        const row = lookup.get(seq);
        if (!row || row.acknowledged !== 1) return false;
        targets.set(seq, decode(row.payload as string).hash);
      }
      try {
        const verified = this.journal.confirmedHistory?.();
        const history = verified ?? this.journal.read();
        const checked = (seq: number) => verified ? verified[seq - 1]! : decode(JSON.stringify(history[seq - 1]));
        const local = this.db.prepare("select (select max(seq) from outbox) as seq, " +
          "coalesce((select max(seq) from outbox where acknowledged=1),0) as ack").get()!;
        if (history.length > (local.seq as number) || history.length < (local.ack as number))
          throw Error("journal head differs from this database; restart and reconcile before progress");
        const head = history.at(-1);
        if (head && !targets.has(history.length)) {
          const remoteHead = checked(history.length), localHead = this.db.prepare("select payload from outbox where seq=?").get(remoteHead.seq);
          if (!localHead || remoteHead.seq !== history.length || remoteHead.store !== this.identity ||
              decode(localHead.payload as string).hash !== remoteHead.hash) throw Error("journal head conflicts with this database");
        }
        for (const [seq, hash] of targets) {
          const value = history[seq - 1];
          if (!value) throw Error("journal entry is not currently confirmed");
          const actual = checked(seq);
          if (actual.seq !== seq || actual.hash !== hash || actual.store !== this.identity)
            throw Error("live journal entry differs from acknowledged state");
        }
        this.journalFailure = null;
        return true;
      } catch (error) {
        this.journalFailure = error instanceof Error ? error.message : "journal unavailable";
        return false;
      }
    });
  }
  get(kind: string, key: string): Effect.Effect<RecordValue | null, StorageError> {
    return attempt("get", () => {
      const row = this.db.prepare("select value,seq from records where kind=? and key=?").get(kind, key);
      if (!row) return null;
      const ack = this.db.prepare("select acknowledged from outbox where seq=?").get(row.seq!);
      return { value: JSON.parse(row.value as string) as Json, seq: row.seq as number,
        acknowledged: ack?.acknowledged === 1 };
    });
  }
  private projectedRecords(): readonly Change[] {
    return this.db.prepare("select kind,key,value from records order by kind,key")
      .all().map(row => ({ kind: row.kind as string, key: row.key as string,
        value: JSON.parse(row.value as string) as Json }));
  }
  records(): Effect.Effect<readonly Change[], StorageError> { return attempt("records", () => this.projectedRecords()); }
  /** Last acknowledged value, even when a newer local transition is pending. */
  acknowledged(kind: string, key: string): Effect.Effect<RecordValue | null, StorageError> {
    return attempt("acknowledged", () => {
      const row = this.db.prepare(`select o.seq, c.value as change
        from outbox o, json_each(o.payload,'$.changes') c where o.acknowledged=1
        and json_extract(c.value,'$.kind')=? and json_extract(c.value,'$.key')=?
        order by o.seq desc limit 1`).get(kind, key);
      return row ? { value: (JSON.parse(row.change as string) as Change).value,
        seq: row.seq as number, acknowledged: true } : null;
    });
  }
  status() {
    return attempt("status", () => {
      // Count from the acknowledgment index without materializing historical
      // payloads on every request. Startup separately validates continuity.
      const totals = this.db.prepare("select count(*) as total, " +
        "count(*) filter (where acknowledged=1) as acknowledged from outbox").get()!;
      return { seq: Number(totals.total), journalFailure: this.journalFailure, acknowledged: Number(totals.acknowledged),
        restoreRequired: this.db.prepare("select restored from store_meta where id=1").get()?.restored === 1 };
    });
  }
  checkpoint() {
    return attempt("checkpoint", () => {
      const row=this.db.prepare("select payload from outbox order by seq desc limit 1").get();
      const last=row?decode(row.payload as string):null;
      return { store:this.identity,sequence:last?.seq??0,hash:last?.hash??null };
    });
  }
  clearRestoreRequired(sequence: number) {
    return attempt("complete restore", () => {
      const row=this.db.prepare("select seq,acknowledged from outbox order by seq desc limit 1").get();
      if(!row||row.seq!==sequence||row.acknowledged!==1)throw Error("recovery completion is not acknowledged at the current head");
      this.db.prepare("update store_meta set restored=0 where id=1").run();
    });
  }
}
