import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { credential } from "./entry-http-common.ts";
import { runtimeFixture } from "./runtime-fixture.ts";
import { sale, sends } from "./pilot-sale-fixture.ts";

test("A1: issuing requires a checkpointed batch and an exact batch ID", async (t) => {
  await sale(t, async w => {
    await w.step("commit"); await w.step("prove");
    await assert.rejects(w.confirm("issue"), /not an available checkpoint/);
    assert.equal(w.batch().state, "proved"); assert.equal(sends(w), 0);
    await w.confirm("continue");
    for (const tail of [[], ["--confirm", "b2"], ["--confirm", ""], ["--confirm", " b1"]]) {
      await assert.rejects(w.cli(["issue", "b1", "--fee-rate", "1", ...tail]), /not confirmed/);
      assert.equal(w.batch().state, "checkpointed"); assert.equal(w.proxy.control.creates, 0);
      assert.equal(sends(w), 0);
    }
  });
});

async function reviewedRefund(t: TestContext, run: (world: {
  id: string; sent: readonly unknown[]; call: (args: string[]) => Promise<{txid: string}>; txid: string;
  paths: readonly string[];
}) => Promise<void>) {
  await sale(t, async w => {
    await Effect.runPromise(w.store.setRefundDestination(w.tokens[0]!, "buyer-refund"));
    await Effect.runPromise(w.store.cancel(w.tokens[0]!));
    const refund = await Effect.runPromise(w.store.prepareOperatorRefund("o1", "cancellation", "buyer"));
    assert(refund.txid);
    const { root, config } = await runtimeFixture(t), path = join(root, "test-runtime.json");
    writeFileSync(config.credentials.operator, credential, { mode: 0o600 });
    writeFileSync(path, JSON.stringify({ ...config, listen: { ...config.listen, operator: Number(new URL(w.proxy.url).port) } }));
    const seller = fileURLToPath(new URL("../../src/seller.ts", import.meta.url));
    const call = async (args: string[]) => {
      const {stdout} = await promisify(execFile)(process.execPath, [seller, path, "broadcast-refund", refund.id, "--txid", refund.txid!, ...args], {timeout: 15_000});
      return JSON.parse(stdout) as {txid: string};
    };
    await run({ id: refund.id, txid: refund.txid, sent: w.f.sent, call, paths: w.proxy.control.paths });
  });
}
test("A2: missing or inexact group confirmation refuses before contacting the refund store", async (t) => {
  await reviewedRefund(t, async w => {
    const initial = w.paths.length;
    for (const args of [[], ["--confirm", "g2"], ["--confirm", w.id.toUpperCase()]]) {
      await assert.rejects(w.call(args), /seller command failed/);
      assert.equal(w.paths.length, initial); assert.equal(w.sent.length, 0);
    }
  });
});
test("A5: the seller command sends exactly the reviewed refund after exact group confirmation", async (t) => {
  await reviewedRefund(t, async w => {
    assert.equal((await w.call(["--confirm", w.id])).txid, w.txid);
    assert.equal(w.sent.length, 1);
    assert.deepEqual(w.paths, [`GET /operator/refunds/${w.id}`, `POST /operator/refunds/${w.id}/broadcast`]);
  });
});

test("A4: shipped issue accepts only a bounded reviewed fee and forwards that rate once", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    const confirm = ["--confirm", "b1"];
    for (const flags of [confirm, ["--fee-rate"], ["--fee-rate", "3"], ["--fee-rate", "0", ...confirm],
      ["--fee-rate", "5", ...confirm], ["--fee-rate", "1.5", ...confirm], ["--fee-rate", "-1", ...confirm],
      ["--fee-rate", "3", "--fee-rate", "3", ...confirm], ["--fee-rate", "3", ...confirm, ...confirm],
      ["--fee-rate", "3", "--confirm", "b2"], ["--fee-rate", "3", ...confirm, "--unknown", "2"]]) {
      await assert.rejects(w.cli(["issue", "b1", ...flags]), /invalid:|not confirmed|explicit.*fee|duplicate attended|unknown attended/);
      assert.equal(w.batch().state, "checkpointed");
    }
    await assert.rejects(w.cli(["issue", "b0", ...confirm, "--fee-rate", "3"]), /unknown attended controller batch/);
    for (const [minimum, maximum] of [[0, 4], [4, 3], [1, 100001]] as const) {
      Object.assign(w.config, { minimumFeeRateSatVb: minimum, maximumFeeRateSatVb: maximum }); w.save();
      await assert.rejects(w.cli(["issue", "b1", ...confirm, "--fee-rate", "3"]), /bounded issuance fee range/);
    }
    Object.assign(w.config, { space: "other", minimumFeeRateSatVb: 1, maximumFeeRateSatVb: 4 }); w.save();
    await assert.rejects(w.cli(["issue", "b1", ...confirm, "--fee-rate", "3"]), /different configured space/);
    w.config.space = "space"; w.save();
    assert.equal(w.proxy.control.creates, 0); assert.equal(sends(w), 0);
    const result = await w.cli(["issue", "b1", ...confirm, "--fee-rate", "3"]);
    assert.equal(result.state, "broadcast"); assert.equal(result.bid, "b1");
    assert.equal(w.batch().fee_rate, 3); assert.deepEqual(w.native.control.broadcastRates, [3]);
  });
});
