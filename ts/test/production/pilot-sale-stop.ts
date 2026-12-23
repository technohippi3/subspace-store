// Stop a disposable controller at a specific production callback, before it can return to its caller.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { HttpKernelAdapter } from "../../src/controller/kernel-adapters.ts";
const stop = () => Effect.sync(() => process.exit(9));
switch (process.env.PILOT_TEST_STOP) {
  case "after-arm": {
    const arm = HttpRegistry.prototype.arm;
    HttpRegistry.prototype.arm = function (...args) {
      return arm.apply(this, args).pipe(Effect.tap(stop));
    }; break;
  }
  case "controller-down-after-enter": {
    const append = FileControllerJournal.prototype.append;
    let triggered = false;
    FileControllerJournal.prototype.append = function (value) {
      if (!triggered && value.state === "issuing") {
        triggered = true;
        const cfg = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as {
          controller: { journalDirectory: string; journalName?: string };
        };
        const name = cfg.controller.journalName ?? "controller";
        writeFileSync(join(cfg.controller.journalDirectory, `${name}.down`), "");
      }
      return append.call(this, value);
    }; break;
  }
  case "before-send":
  case "after-send": {
    const broadcast = HttpKernelAdapter.prototype.broadcast;
    HttpKernelAdapter.prototype.broadcast = function (...args) {
      return process.env.PILOT_TEST_STOP === "before-send" ? stop() : broadcast.apply(this, args).pipe(Effect.tap(stop));
    }; break;
  }
  case "observation": {
    const report = HttpRegistry.prototype.reportCommitment;
    HttpRegistry.prototype.reportCommitment = function (...args) { return report.apply(this, args).pipe(Effect.tap(stop)); }; break;
  }
  case "certificate": {
    const accept = HttpRegistry.prototype.acceptCertificate;
    HttpRegistry.prototype.acceptCertificate = function (...args) { return accept.apply(this, args).pipe(Effect.tap(stop)); }; break;
  }
  case "fulfillment": {
    const accept = HttpRegistry.prototype.fulfillOrder;
    HttpRegistry.prototype.fulfillOrder = function (...args) { return accept.apply(this, args).pipe(Effect.tap(stop)); }; break;
  }
  case "delivered": {
    const append = FileControllerJournal.prototype.appendEvent;
    FileControllerJournal.prototype.appendEvent = function (kind, data) {
      append.call(this, kind, data);
      if (kind === "publication" && Array.isArray(data.handles) &&
          data.handles.some(h => h && typeof h === "object" && "state" in h && h.state === "delivered")) process.exit(9);
    }; break;
  }
}
