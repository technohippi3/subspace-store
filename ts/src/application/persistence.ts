import { Effect } from "effect";
import type { DurableStore } from "../storage/store.ts";
import { decode, encode, verified, type Record, type RefundSettings, type State } from "./records.ts";

// A price window can expire without changing an order record. Persist that
// boundary even on an outage tick so a restart cannot reopen the old window.
function observationOnly(before: readonly Record[], state: State): boolean {
  const old = before.find(r => r.kind === "sales_settings")?.value as State["settings"] | undefined;
  if (!old || state.settings.tip < old.tip ||
      JSON.stringify(old) !== JSON.stringify({ ...state.settings, lastTime: old.lastTime, tip: old.tip })) return false;
  const crossed = (end: number) => old.lastTime < end && end <= state.settings.lastTime;
  // A height-based hold is inclusive through its sixth additional block.
  const expired = (height: number | null) => height !== null &&
    old.tip <= height + 6 && state.settings.tip > height + 6;
  const { requestWindow, limits } = state.seller;
  if (requestWindow.created && crossed(requestWindow.startedAt + limits.windowSeconds)) return false;
  return !state.orders.some(o =>
    (o.quotedAt !== null && crossed(o.quotedAt + 900)) ||
    o.grants.some(g => !g.converted && (crossed(g.until) || crossed(g.at + 86_400) ||
      !g.released && (expired(g.seenHeight) || expired(g.acquiredHeight)))));
}

/** Shared validation and changed-record persistence, never model logic. */
export function persist(storage: DurableStore, before: readonly Record[], state: State, riskBudget: number, refunds: RefundSettings) {
  return Effect.gen(function* () {
    const after = yield* verified(() => { const records = encode(state); decode(records, riskBudget, refunds); return records; });
    const previous = new Map(before.map(r => [JSON.stringify([r.kind, r.key]), JSON.stringify(r.value)]));
    const changed = after.filter(r => previous.get(JSON.stringify([r.kind, r.key])) !== JSON.stringify(r.value));
    if (changed.length === 1 && changed[0]!.kind === "sales_settings" && observationOnly(before, state)) {
      // Keep retrying older unacknowledged outbox entries even on idle polls.
      yield* storage.flush();
      return;
    }
    if (changed.length) yield* storage.commit(changed);
  });
}
