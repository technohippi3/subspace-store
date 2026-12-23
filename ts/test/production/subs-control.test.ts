import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./subs-control.mjs", import.meta.url));

// A listener that keeps accepting and answers 200 only after the helper's
// 500 ms probe timeout. The helper must not call that stopped.
async function slowListener(delay: number) {
  const server = createServer((_request, response) => {
    setTimeout(() => { response.setHeader("Content-Type", "application/json"); response.end("{}"); }, delay);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert(address && typeof address !== "string");
  let closedAt = 0;
  const close = () => new Promise<void>(done => { closedAt = Date.now(); server.close(() => done()); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${address.port}`, close, closedAt: () => closedAt };
}
function stop(root: string, url: string) {
  return new Promise<{ code: number; at: number }>(done => {
    const child = execFile(process.execPath, [helper, root, url, "stop"], { timeout: 15_000 });
    child.on("exit", code => done({ code: code ?? -1, at: Date.now() }));
  });
}

test("subs stop helper waits for connection refusal while a slow listener still returns HTTP 200", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "subs-control-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const listener = await slowListener(800);
  const exited = stop(root, listener.url);
  await new Promise(done => setTimeout(done, 1500));
  await listener.close();
  const result = await exited;
  assert.equal(result.code, 0);
  assert(result.at >= listener.closedAt(), "the helper reported a stop before the listener closed");
  assert.equal(readFileSync(join(root, "subs-control-log"), "utf8"), "stop\n");
});

test("subs stop helper fails when a slow listener never stops answering", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "subs-control-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const listener = await slowListener(800); t.after(listener.close);
  assert.equal((await stop(root, listener.url)).code, 1);
});
