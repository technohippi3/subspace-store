import type { TestContext } from "node:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { DurableStore, type StorageConfig } from "../../src/storage/store.ts";
import { FileJournal } from "../../src/storage/journal.ts";
import type { Entry } from "../../src/storage/codec.ts";

export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "store-durability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journalDirectory = join(root, "journal"); mkdirSync(journalDirectory);
  return { root, database: join(root, "store.db"), journalDirectory };
}
export function use<A, E>(config: StorageConfig, work: (store: DurableStore) => Effect.Effect<A, E>) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const store = yield* DurableStore.open(config);
    return yield* work(store);
  })));
}
export const name = (price: number) => ({ kind: "name", key: "one@space", value: { price } });

export class FailingJournal extends FileJournal {
  down = false;
  lostAnswer = false;
  override append(entry: Entry): undefined {
    if (this.down) throw Error("simulated journal outage");
    super.append(entry);
    if (this.lostAnswer) throw Error("simulated lost acknowledgment");
  }
}
