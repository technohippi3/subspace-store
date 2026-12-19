import { Effect } from "effect";
import { ApplicationError } from "./records.ts";
import type { SalesStore } from "./store.ts";
import { body } from "./http.ts";
import { listenAuthenticated, type OperatorToken } from "./authenticated-http.ts";
import { certificateBody } from "./certificate-http.ts";
import { deliveryBody } from "./delivery-http.ts";
import { catalogBody, pauseBody } from "./catalog-http.ts";
import { groupId, refundBody, refundSendBody } from "./refund-http.ts";
import { refundReceipt } from "./refund-receipt.ts";
import { sellerBody, sellerApplyBody } from "./seller-http.ts";
import { supersessionBody } from "./supersession-http.ts";
export type { OperatorToken } from "./authenticated-http.ts";

function empty(request: import("node:http").IncomingMessage) {
  return Effect.tryPromise({ try: async () => {
    const raw = (await body(request)).trim();
    if (raw !== "" && raw !== "{}") throw Error("invalid body");
  }, catch: () => new ApplicationError({ code: "invalid", message: "invalid empty request" }) });
}
function pendingBody(request: import("node:http").IncomingMessage) {
  return Effect.tryPromise({ try: async () => {
    const raw = await body(request), id = '"o[1-9][0-9]{0,15}"';
    const pattern = new RegExp('^\\s*\\{\\s*"oids"\\s*:\\s*\\[\\s*(?:' + id + '(?:\\s*,\\s*' + id +
      ')*)?\\s*\\]\\s*(?:,\\s*"intent"\\s*:\\s*"[1-9][0-9]{0,15}\\.[0-9a-f]{64}"\\s*)?\\}\\s*$');
    if (!pattern.test(raw)) throw Error("invalid body");
    return JSON.parse(raw) as { oids: string[]; intent?: string };
  }, catch: () => new ApplicationError({ code: "invalid", message: "invalid batch request" }) });
}
function bound(request: import("node:http").IncomingMessage, arm = false) {
  return Effect.tryPromise({ try: async () => {
    const raw = await body(request), id = '"o[1-9][0-9]{0,15}"';
    const array = `\\[\\s*(?:${id}(?:\\s*,\\s*${id})*)?\\s*\\]`;
    const field = `"(?:entry|root|oids${arm ? "|delegate" : ""})"\\s*:\\s*(?:"[0-9a-f]{1,64}(?::[0-9]{1,10})?"|${array})`;
    const fields = Array(arm ? 4 : 3).fill(field).join("\\s*,\\s*");
    if (!new RegExp(`^\\s*\\{\\s*${fields}\\s*\\}\\s*$`).test(raw)) throw Error("invalid body");
    return JSON.parse(raw) as unknown;
  }, catch: () => new ApplicationError({ code: "invalid", message: "invalid issuance entry request" }) });
}
function commitment(request: import("node:http").IncomingMessage) {
  return Effect.tryPromise({ try: async () => {
    const raw = await body(request), keys = new Set<string>();
    const number = '(?:0|[1-9][0-9]{0,15})', hash = '"[0-9a-f]{64}"', id = '"o[1-9][0-9]{0,15}"';
    const fact = `(?:"(?:txid|tipHash)"\\s*:\\s*${hash}|"(?:tipHeight|minedHeight|rootHeight|anchorHeight)"\\s*:\\s*(?:${number}|null))`;
    const observed = `\\{\\s*${Array(6).fill(fact).join("\\s*,\\s*")}\\s*\\}`;
    const field = `(?:"(?:entry|root|delegate)"\\s*:\\s*"[0-9a-f:]{1,80}"|"oids"\\s*:\\s*\\[\\s*(?:${id}(?:\\s*,\\s*${id})*)?\\s*\\]|"expectedRevision"\\s*:\\s*${number}|"observation"\\s*:\\s*${observed})`;
    if (!new RegExp(`^\\s*\\{\\s*${Array(6).fill(field).join("\\s*,\\s*")}\\s*\\}\\s*$`).test(raw)) throw Error("invalid body");
    // The grammar excludes escapes; JSON.parse cannot hide duplicate keys.
    const key = /"([^"\\]*)"\s*:/g;
    for (const match of raw.matchAll(key)) { if (keys.has(match[1]!)) throw Error("duplicate field"); keys.add(match[1]!); }
    return JSON.parse(raw) as unknown;
  }, catch: () => new ApplicationError({ code: "invalid", message: "invalid commitment request" }) });
}
/** Operator role only. The controller still owns roots, binding evidence,
 * commitment sends and recovery. Refund sends require exact confirmation. */
export function serveOperator(store: SalesStore, token: OperatorToken, port = 0) {
  return listenAuthenticated(request => Effect.gen(function* () {
    const raw = request.url ?? "";
    if (!raw.startsWith("/operator/") || raw.length > 1024) return { code: 404, value: { error: "not found" } };
    const url = new URL(raw, "http://127.0.0.1"), path = url.pathname;
    if (request.method === "GET" && path === "/operator/orders") {
      if ([...url.searchParams].length > 1 || [...url.searchParams.keys()].some(k => k !== "status"))
        return { code: 400, value: { error: "invalid order filter" } };
      const result = yield* store.inspectionOrders(url.searchParams.get("status") ?? undefined);
      return { code: 200, value: { orders: result.orders.map(o => o.oid) } };
    }
    if (url.search) return { code: 404, value: { error: "not found" } };
    const refund = new RegExp(`^/operator/refunds/(${groupId})(/broadcast)?$`).exec(path);
    if (request.method === "GET" && refund && !refund[2])
      return { code: 200, value: refundReceipt(yield* store.inspectionRefund(refund[1]!)) };
    const prepare = /^\/operator\/orders\/(o[1-9][0-9]{0,15})\/refunds$/.exec(path);
    if (request.method === "POST" && prepare) {
      const input = yield* refundBody(request);
      return { code: 200, value: refundReceipt(yield* store.prepareOperatorRefund(prepare[1]!, input.kind, input.cause)) };
    }
    if (request.method === "POST" && refund?.[2]) {
      const txid = yield* refundSendBody(request, refund[1]!);
      return { code: 200, value: refundReceipt(yield* store.broadcastOperatorRefund(refund[1]!, txid)) };
    }
    const order = /^\/operator\/orders\/(o[1-9][0-9]{0,15})(\/(?:batch-entry|journal))?$/.exec(path);
    if (request.method === "GET" && order && !order[2]) return { code: 200, value: yield* store.inspectionOrder(order[1]!) };
    if (request.method === "GET" && path === "/operator/status") return { code: 200, value: yield* store.operatorStatus() };
    if (request.method === "GET" && path === "/operator/maintenance") return { code: 200, value: yield* store.seller.maintenance() };
    if (request.method === "GET" && path === "/operator/alerts") return { code: 200, value: { alerts: (yield* store.operatorStatus()).alerts } };
    if (request.method === "POST") {
      if (path === "/operator/seller/preview") return {code:200,value:yield* store.seller.preview(yield* sellerBody(request))};
      if (path === "/operator/seller/apply") {const input=yield* sellerApplyBody(request);const result=yield* store.seller.apply(input.command,input.review);return {code:result.acknowledged?200:503,value:result};}
      if (path === "/operator/owner-orders/preview") return {code:200,value:yield* store.seller.ownerPreview(yield* sellerBody(request))};
      if (path === "/operator/owner-orders") {const result=yield* store.seller.ownerInvoice(yield* sellerBody(request));return {code:result.created&& !result.invoice?.acknowledged?503:200,value:result};}

      if (path === "/operator/supersessions/lookup") return { code: 200, value: yield* store.registry.supersessions.current(yield* bound(request, true)) };
      if (path === "/operator/supersessions") return { code: 200, value: yield* store.registry.supersessions.accept(yield* supersessionBody(request)) };
      if (path === "/operator/listings") {
        const input = yield* catalogBody(request), result = yield* store.listName(input.handle, input.price_sats);
        return { code: result.acknowledged ? 200 : 503, value: result };
      }
      if (path === "/operator/pause") {
        const result = yield* store.pause(yield* pauseBody(request));
        return { code: result.acknowledged ? 200 : 503, value: result };
      }
      if (path === "/operator/deliveries/lookup") return { code: 200, value: yield* store.registry.deliveries.status(yield* deliveryBody(request, "lookup")) };
      if (path === "/operator/fulfillments") return { code: 200, value: yield* store.registry.deliveries.fulfill(yield* deliveryBody(request, "fulfill")) };
      if (path === "/operator/incidents/resolve") return { code: 200, value: yield* store.registry.deliveries.resolve(yield* deliveryBody(request, "resolve")) };
      if (path === "/operator/certificates/lookup") return { code: 200, value: yield* store.registry.certificates.status(yield* bound(request, true)) };
      if (path === "/operator/certificates") return { code: 200, value: yield* store.registry.certificates.accept(yield* certificateBody(request)) };
      if (path === "/operator/commitments/lookup") return { code: 200, value: yield* store.registry.commitments.current(yield* bound(request, true)) };
      if (path === "/operator/commitments") return { code: 200, value: yield* store.registry.commitments.observe(yield* commitment(request)) };
      if (path === "/operator/issuance-entries") return { code: 200, value: yield* store.registry.entries.enter(yield* bound(request)) };
      if (path === "/operator/issuance-entries/lookup") return { code: 200, value: yield* store.registry.entries.find(yield* bound(request)) };
      if (path === "/operator/issuance-entries/close") return { code: 200, value: yield* store.registry.entries.close(yield* bound(request)) };
      if (path === "/operator/issuance-entries/arm") return { code: 200, value: yield* store.registry.entries.arm(yield* bound(request, true)) };
      if (path === "/operator/pending" || path === "/operator/pending/receipt") {
        const input = yield* pendingBody(request);
        const lookup = path.endsWith("/receipt");
        if (lookup && !input.intent) return yield* Effect.fail(new ApplicationError({ code: "invalid", message: "pending receipt requires an intent" }));
        return { code: 200, value: yield* store.registry.setPending(input.oids, input.intent, lookup) };
      }
      if (order?.[2]) {
        yield* empty(request);
        return { code: 200, value: yield* (order[2] === "/batch-entry" ? store.registry.entry(order[1]!) : store.registry.journal(order[1]!)) };
      }
      if (path === "/operator/observe") { yield* empty(request); yield* store.observe(); return { code: 200, value: { observed: true } }; }
    }
    return { code: 404, value: { error: "not found" } };
  }), token, port);
}
