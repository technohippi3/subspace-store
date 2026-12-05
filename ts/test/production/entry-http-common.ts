import { createServer } from "node:http";
import { SINGLE_USE } from "../../src/http-client.ts";
import type { TestContext } from "node:test";

export const credential = "mock-bound-entry-operator-token".padEnd(48, "x");
export async function faultProxy(t: TestContext, target: string) {
  const control = { before: false, after: false, creates: 0, upstreamCreates: 0, lookups: 0, beforePath: "", afterPath: "", closes: 0, arms: 0,
    beforeClose: null as (() => void) | null, commitments: 0, commitmentLookups: 0, commitmentPayloads: [] as unknown[], beforeCommitment: null as ((payload: unknown) => void) | null, commitmentResponse: null as string | null, certificates: 0, certificatePayloads: [] as unknown[], beforeCertificate: null as ((payload: unknown) => void) | null, deliveryLookups: 0, fulfillments: 0, beforeFulfillment: null as ((payload: unknown) => void) | null, journalChecks: 0, journalResponse: null as string | null, beforeJournal: null as ((path: string) => void | Promise<void>) | null, afterJournal: null as ((path: string) => void | Promise<void>) | null, paths: [] as string[] };
  const server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = []; for await (const part of request) parts.push(Buffer.from(part));
      control.paths.push(`${request.method} ${request.url}`);
      const create = request.url === "/operator/issuance-entries";
      if (request.url?.endsWith("/close")) control.closes++;
      if (request.url?.endsWith("/arm")) control.arms++;
      if (create) control.creates++;
      if (request.url?.endsWith("/lookup")) control.lookups++;
      if (request.url === "/operator/commitments") {
        control.commitments++;
        let payload: unknown = null;
        try { payload = JSON.parse(Buffer.concat(parts).toString()); } catch { payload = null; }
        control.commitmentPayloads.push(payload); control.beforeCommitment?.(payload);
      }
      if (request.url === "/operator/certificates") {
        control.certificates++;
        let payload: unknown = null;
        try { payload = JSON.parse(Buffer.concat(parts).toString()); } catch { payload = null; }
        control.certificatePayloads.push(payload); control.beforeCertificate?.(payload);
      }
      if (request.url === "/operator/deliveries/lookup") control.deliveryLookups++;
      if (request.url === "/operator/fulfillments") {
        control.fulfillments++;
        let payload: unknown = null;
        try { payload = JSON.parse(Buffer.concat(parts).toString()); } catch { payload = null; }
        control.beforeFulfillment?.(payload);
      }
      if (request.url === "/operator/commitments/lookup") control.commitmentLookups++;
      if (request.url?.endsWith("/journal")) control.journalChecks++;
      if (create && control.before) { control.before = false; response.destroy(); return; }
      if (control.beforePath && request.url === control.beforePath) { control.beforePath = ""; response.destroy(); return; }
      if (request.url?.endsWith("/journal") && control.beforeJournal) await control.beforeJournal(request.url);
      if (create) control.upstreamCreates++;
      if (request.url?.endsWith("/close")) control.beforeClose?.();
      const upstream = await fetch(target + request.url, { method: request.method!,
        headers: { ...SINGLE_USE, Authorization: request.headers.authorization ?? "" },
        ...(request.method === "POST" ? { body: Buffer.concat(parts).toString() } : {}) });
      const body = await upstream.text();
      if (request.url?.endsWith("/journal") && control.afterJournal) await control.afterJournal(request.url);
      if (create && control.after) { control.after = false; response.destroy(); return; }
      if (control.afterPath && request.url === control.afterPath) { control.afterPath = ""; response.destroy(); return; }
      response.writeHead(upstream.status, { "Content-Type": "application/json" });
      response.end(request.url === "/operator/commitments" && control.commitmentResponse !== null ? control.commitmentResponse :
        request.url?.endsWith("/journal") === true && control.journalResponse !== null ? control.journalResponse : body);
    } catch { response.destroy(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); if (!address || typeof address === "string") throw Error("proxy unavailable");
  return { url: `http://127.0.0.1:${address.port}`, control };
}
