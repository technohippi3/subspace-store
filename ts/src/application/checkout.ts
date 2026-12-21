import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { canonicalHandle } from "../recipient.ts";
import { ApplicationError, checked, fail, request as recipientRequest } from "./records.ts";
import { body, parseRequest } from "./http.ts";
import type { SalesStore } from "./store.ts";

export type OrderView = Effect.Success<ReturnType<SalesStore["order"]>>;
export type Catalog = Effect.Success<ReturnType<SalesStore["catalog"]>>;
export interface CheckoutResponse { code: number; data: string | Buffer; location?: string }
/** Optional presentation settings. Version 2 runtime configuration may supply
 * a bare operatorEmail; without them a page names no mailbox and shows the order path. */
export interface CheckoutSettings { operatorEmail?: string; origin?: string }
export function validOperatorEmail(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 254 &&
    /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value);
}
export const checkoutHeaders = {
  "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
export function sendCheckout(response: ServerResponse, answer: CheckoutResponse) {
  if (response.destroyed) return;
  const binary = Buffer.isBuffer(answer.data);
  response.writeHead(answer.code, { ...checkoutHeaders, "Content-Type": binary ? "application/octet-stream" : "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(answer.data),
    ...(binary ? { "Content-Disposition": 'attachment; filename="certificate.message"' } : {}),
    ...(answer.location ? { Location: answer.location } : {}) });
  response.end(answer.data);
}
export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export function btc(sats: number) {
  const value = BigInt(sats), whole = value / 100_000_000n, fraction = (value % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return `${whole}${fraction ? "." + fraction : ""}`;
}
const amount = (sats: number) => sats.toLocaleString("en-US");
// The 15-minute payment window is shown to the minute, rounded down.
const clock = (seconds: number) => esc(new Date(seconds * 1000).toISOString().slice(11, 16) + " UTC");
const time = (seconds: number) => esc(new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC"));
// System fonts only: the content security policy admits no font resource.
const style = `
:root{color-scheme:light;--fog:#F1F4F3;--foam:#FFFFFF;--ink:#102E3D;--muted:#4F6A72;--line:#C7D3D0;--teal:#25736B;--teal-soft:#DDEBE7;--amber:#A86216;--amber-soft:#FFF0DA;--sans:Inter,system-ui,sans-serif;--mono:"IBM Plex Mono",ui-monospace,monospace}
*{box-sizing:border-box}body{margin:0;background:var(--fog);color:var(--ink);font:15px/22px var(--sans);overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}
main{max-width:430px;margin:0 auto;padding:18px 20px 40px;display:flex;flex-direction:column;gap:15px}
h1,h2,p,ol,ul,dl,dd,form{margin:0}ol,ul{padding:0;list-style:none}h1{font:700 30px/36px var(--sans);letter-spacing:-.03em}h2{font:700 17px/22px var(--sans)}
a{color:var(--teal);font-weight:600;text-decoration:underline 1px;text-underline-offset:3px}code{font:13px/19px var(--mono)}
.head{display:flex;flex-direction:column;gap:10px;padding-bottom:2px}.nav{display:flex;align-items:center;justify-content:space-between;gap:12px;color:var(--muted);font-weight:600}.nav a{color:inherit;text-decoration:none}
.nav .brand{color:var(--ink);font:700 17px/22px var(--sans);letter-spacing:-.015em}.step{font-size:13px;line-height:18px;text-align:right}
.bar{display:flex;gap:4px}.bar i{flex:1;height:4px;border-radius:999px;background:var(--line)}.bar .done{background:var(--teal)}.bar .now{background:var(--ink)}
.hero{display:flex;flex-direction:column;gap:6px;padding:4px 0 2px}.sub{color:var(--muted)}.sub b{color:var(--ink)}.price{font:700 21px/27px var(--sans)}
.body,.note{padding:0 2px}.note,label{color:var(--muted);font-size:13px;line-height:18px}.center{text-align:center}
.caps{color:var(--muted);font:700 13px/18px var(--sans);letter-spacing:.06em;text-transform:uppercase}
.card{background:var(--foam);border:1px solid var(--line);border-radius:22px;padding:16px;display:flex;flex-direction:column;gap:14px}.field{display:flex;flex-direction:column;gap:5px}
.cardhead{display:flex;align-items:center;justify-content:space-between;gap:12px}
.well{display:block;background:var(--fog);border:1px solid var(--line);border-radius:8px;padding:12px;color:var(--ink);font:400 13px/19px var(--mono);text-decoration:none}
.btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;border:0;border-radius:14px;background:var(--ink);color:var(--foam);font:700 17px/22px var(--sans);text-decoration:none;cursor:pointer}.btn.quiet{background:var(--teal-soft);color:var(--ink)}
.banner{display:flex;align-items:center;gap:10px;background:var(--amber-soft);border-radius:14px;padding:12px 16px}.banner.small{align-items:flex-start;gap:8px;padding:12px 14px;font-size:13px;line-height:18px}
.ico{flex:none;color:var(--amber)}.warn{display:flex;align-items:flex-start;gap:7px;color:var(--amber);font:600 13px/18px var(--sans)}.warn .ico,.small .ico{margin-top:2px}
.how{display:flex;flex-direction:column;gap:12px;padding-top:8px}.steps{display:flex;flex-direction:column;gap:10px;counter-reset:n}.steps li{display:flex;gap:9px;counter-increment:n}
.steps li::before{content:counter(n);flex:none;width:22px;height:22px;border-radius:999px;background:var(--teal-soft);color:var(--teal);font:700 13px/22px var(--sans);text-align:center}
textarea,input{width:100%;background:var(--fog);border:1px solid var(--line);border-radius:8px;padding:12px;color:var(--ink);font:13px/18px var(--mono)}textarea{min-height:92px;resize:vertical}::placeholder{color:var(--muted);opacity:1}
.send{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;color:var(--muted)}.send strong{color:var(--ink);font:700 30px/36px var(--sans);letter-spacing:-.03em}
.progress,.checks{display:flex;flex-direction:column;gap:10px}.checks{gap:8px;padding:0 2px;font-weight:500}.progress li,.checks li{display:flex;align-items:flex-start;gap:10px}
.progress i,.checks i{flex:none;display:flex;align-items:center;justify-content:center;width:18px;height:18px;margin:2px 1px;border:1.5px solid var(--line);border-radius:999px}
.done>i{background:var(--teal);border-color:var(--teal)}.now>i{border:2px solid var(--ink)}.now>i::after{content:"";width:6px;height:6px;border-radius:999px;background:var(--ink)}
.progress .now span{font-weight:700}.progress .todo{color:var(--muted)}.progress small{display:block;color:var(--muted);font-size:13px;line-height:18px;font-weight:400}
.kv{display:grid;grid-template-columns:auto 1fr;gap:8px 12px}.kv dt{color:var(--muted)}.kv dd{text-align:right}
.mock{background:var(--fog);border:1px solid var(--line);border-radius:14px;padding:14px;display:flex;flex-direction:column;gap:8px}.mock dd{color:var(--teal);font-weight:700}
.list{background:var(--foam);border:1px solid var(--line);border-radius:22px;overflow:clip}.item{display:flex;align-items:center;gap:10px;min-height:56px;padding:8px 14px 8px 16px;border-bottom:1px solid var(--line);color:var(--ink);text-decoration:none}.item:last-child{border-bottom:0}
.name{flex:1;min-width:0;font:600 17px/22px var(--sans)}.name small{display:block;font:500 13px/18px var(--sans)}.amt{flex:none;width:104px;text-align:right;font-weight:500}.go{flex:none;width:14px;text-align:center;color:var(--muted);font-size:17px;font-weight:400}.off{color:var(--muted)}
.rows{display:flex;flex-direction:column;border-top:1px solid var(--line)}.rows>*{border-bottom:1px solid var(--line)}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:48px;padding:0 2px;color:var(--ink);font-weight:500;text-decoration:none;cursor:pointer;list-style:none}.row::-webkit-details-marker{display:none}
.act{display:flex;align-items:center;gap:8px;color:var(--teal);font-weight:600}.chev{flex:none;color:var(--muted)}details[open] .chev{transform:rotate(180deg)}details[open] .go{transform:rotate(90deg)}.fold input{background:var(--foam)}
.fold,.fold form{display:flex;flex-direction:column;gap:12px}.fold{padding:2px 2px 16px}:focus-visible{outline:3px solid var(--amber);outline-offset:3px}
.qr{display:flex;justify-content:center;padding:14px;background:var(--foam);border:1px solid var(--line);border-radius:14px}.qr svg{display:block;width:100%;max-width:240px;height:auto}
`;
const caution = '<svg class="ico" width="15" height="14" viewBox="0 0 15 14" aria-hidden="true"><path d="M7.5 1.2 14 12.6H1L7.5 1.2Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.5 5.4v3.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="7.5" cy="10.6" r=".9" fill="currentColor"/></svg>';
const tick = '<svg width="10" height="10" viewBox="0 0 14 14" aria-hidden="true"><path d="m2.5 7.4 2.8 2.8 6.2-6.4" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const chevron = '<svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const go = '<span class="go" aria-hidden="true">›</span>';
// These helpers take trusted markup. Callers escape every inserted value.
const banner = (html: string, id = "") => `<div class="banner"${id ? ` id="${id}"` : ""}>${caution}<p>${html}</p></div>`;
const warn = (html: string, id = "") => `<p class="warn"${id ? ` id="${id}"` : ""}>${caution}<span>${html}</span></p>`;
const hero = (title: string, sub = "") => `<div class="hero"><h1>${title}</h1>${sub ? `<p class="sub">${sub}</p>` : ""}</div>`;
const para = (html: string) => `<p class="body">${html}</p>`;
const note = (html: string, id = "") => `<p class="note center"${id ? ` id="${id}"` : ""}>${html}</p>`;
export function checkoutPage(code: number, title: string, content: string): CheckoutResponse {
  return page(code, title, content);
}
function page(code: number, title: string, content: string): CheckoutResponse {
  return { code, data: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Subspace</title><style>${style}</style></head><body><main>${content}</main></body></html>` };
}
const plain = (code: number, title: string, content: string) => page(code, title, `<div class="nav"><a class="brand" href="/">Subspace</a></div>${content}`);
export const notFound = () => plain(404, "Not found", `${hero("Not found.", "This page is unavailable.")}<a class="btn" href="/">All names</a>`);
/** Fixed copy and fixed relative links only: never reflect a pasted request,
 * secret member, token, wallet/RPC error or other untrusted exception. */
export function refusalPage(error: unknown, area: "request" | "order" = "request", back = ""): CheckoutResponse {
  if (error instanceof ApplicationError && error.code === "not_found") return notFound();
  const code = error instanceof ApplicationError ? ({ invalid: 400, refused: 409, unavailable: 503, not_found: 404, throttled: 429 })[error.code] : 503;
  if (code === 503) return plain(503, "Store unavailable", `${hero("Can't check this order right now.", "Try again in a moment. A payment already sent can still confirm.")}${banner("<b>Don't pay again.</b>")}<a class="btn" href="${back}">Try again</a>`);
  // Throttling is raised only on request creation, for rate or for capacity.
  if (code === 429) return plain(429, "Try again later", `${hero("Not taking requests right now.", "Try again later.")}<a class="btn" href="/">All names</a>`);
  return area === "order" ?
    plain(code, "Change refused", `${hero("Change refused.", "Return to your order and check the details.")}<a class="btn" href="${back}">Back to order</a>`) :
    plain(code, "Request refused", `${hero("Request refused.", "Check the form. Copy your Nacho request exactly, for the chosen name.")}${warn("Never paste seed words or a private key.")}<a class="btn" href="/">All names</a>`);
}
const redirect = (token: string): CheckoutResponse => ({ code: 303, data: "", location: `/o/${token}` });
const pausedNote = (paused: boolean) => paused ? banner("<b>New invoices are paused.</b><br>Existing invoices keep their original payment and refund rules.", "paused") : "";
export function namesPage(catalog: Catalog) {
  const spaces = new Set(catalog.listings.map(n => n.handle.slice(n.handle.indexOf("@"))));
  const space = spaces.size === 1 ? [...spaces][0]! : null;
  const rows = catalog.listings.map(n => {
    const data = `data-handle="${esc(n.handle)}" data-available="${n.available}"`, label = esc(space ? n.handle.slice(0, n.handle.indexOf("@")) : n.handle);
    return n.available ?
      `<a ${data} class="item" href="/buy/${esc(n.handle)}"><span class="name">${label}</span><span class="amt">${amount(n.price_sats)} sats</span>${go}</a>` :
      `<div ${data} class="item off"><span class="name">${label}<small>Taken for now</small></span><span class="amt">${amount(n.price_sats)} sats</span><span class="go"></span></div>`;
  }).join("");
  return page(200, "Names", `<div class="nav"><span class="brand">Subspace</span></div>${hero(esc(space ?? "Names"), "Fixed prices. You hold the keys.")}${pausedNote(catalog.paused)}${rows ? `<div class="list">${rows}</div>` : para("No names are listed right now.")}`);
}
export function buyPage(catalog: Catalog, handle: string) {
  const listing = catalog.listings.find(n => n.handle === handle);
  if (!listing) return notFound();
  const name = esc(handle);
  return page(200, handle, `<div class="nav"><a href="/">‹ All names</a><span class="step">Subspace</span></div><div class="hero"><h1>${name}</h1><p class="price">${amount(listing.price_sats)} sats</p></div>${pausedNote(catalog.paused)}${listing.available ? "" : banner("<b>Taken for now.</b><br>A request doesn't reserve it or guarantee an invoice.")}<div class="how"><h2>Get your request in Nacho</h2><ol class="steps"><li><span>Tap <b>Add a handle</b>.</span></li><li><span>Create a request for <b>${name}</b>.</span></li><li><span>Tap <b>Copy request</b>.</span></li></ol></div><form class="card" method="post" action="/buy/${name}"><textarea id="request" name="request" required spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="Paste your request" aria-label="Paste your request" aria-describedby="request-safety"></textarea>${warn("Never paste seed words or a private key.", "request-safety")}<button class="btn" type="submit">Create order</button></form>`);
}
const steps = ["Request", "Invoice", "Payment", "Issued on chain", "Certificate", "Delivery"];
const hints: Record<number, string> = { 2: "Needs 3 confirmations", 3: "At least 150 blocks once mined" };
const acknowledgedAs: Partial<Record<OrderView["status"], string>> = { requested: "Order created", quoted: "Invoice issued", converted: "Payment confirmed", issuing: "Payment confirmed", ready: "Certificate ready" };
/** The header shows the order's own status, including under a notice that
 * replaces the title. A pending cancellation names the last acknowledged step. */
function header(v: OrderView) {
  const invoiced = v.quoted_price_sats === null ? 1 : 2;
  const [done, now, fixed] = ({ requested: [1, 1, ""], quoted: [2, 2, ""], converted: [3, 3, ""], issuing: [3, 3, ""], ready: [5, 5, ""], fulfilled: [6, -1, "Complete"],
    cancelled: [invoiced, -1, "Cancelled"], unpaid: [invoiced, -1, "Expired"], refund_due: [invoiced, -1, "Refund"] } satisfies Record<OrderView["status"], [number, number, string]>)[v.status];
  const step = fixed || `Step ${now + 1} of 6`, last = v.cancellation === "unconfirmed" ? acknowledgedAs[v.status] : undefined;
  return `<div class="head"><div class="nav"><span>Private order</span><span class="step" id="status" data-status="${esc(v.status)}"${v.cancellation ? ` data-cancellation="${esc(v.cancellation)}"` : ""}>${step}${last ? ` · ${last}` : ""}</span></div><div class="bar">${steps.map((_, i) => `<i${i < done ? ' class="done"' : i === now ? ' class="now"' : ""}></i>`).join("")}</div></div>`;
}
function progress(base: string, done: number) {
  return `<div class="card"><div class="cardhead"><h2>Progress</h2><a href="${base}">Refresh</a></div><ol class="progress">${steps.map((s, i) =>
    `<li class="${i < done ? "done" : i === done ? "now" : "todo"}"><i>${i < done ? tick : ""}</i><span>${s}${i === done && hints[i] ? `<small>${hints[i]}</small>` : ""}</span></li>`).join("")}</ol></div>${note("You can leave. Your link brings you back.")}`;
}
const refundWords: Record<string, string> = { settled: "Settled", confirming: "Confirming", mempool: "In mempool", needs_rebuild: "Needs rebuilding", built: "Prepared", reserved: "Being prepared", void: "Voided" };
type RefundGroup = OrderView["refund_groups"][number];
// A recorded send intent is not a broadcast: the wallet may never have been
// called. Only an accepted broadcast or a transaction the node saw is "sent".
const broadcast = (g: RefundGroup) => ["mempool", "confirming", "settled"].includes(g.status) || (g.status === "broadcast_unknown" && g.broadcast_result === "accepted");
const refundWord = (g: RefundGroup) => g.status === "broadcast_unknown" ? (broadcast(g) ? "Sent, not seen yet" : "Broadcast unconfirmed") : refundWords[g.status] ?? g.status;
function refunds(v: OrderView, labelled: boolean) {
  const cards = v.refund_groups.map(g => {
    const many = g.attempts.length > 1, address = g.refund_address ? `<dt>Address</dt><dd><code>${esc(g.refund_address)}</code></dd>` : "";
    return `<div class="card" data-refund-status="${esc(g.status)}">${labelled ? '<p class="caps">Refund</p>' : ""}<dl class="kv">${g.attempts.map(a =>
      `${many ? `<dt class="caps">Attempt ${a.ordinal + 1}</dt><dd>${esc(a.seen)}</dd>` : ""}<dt>To you</dt><dd>${a.to_buyer_sats === null ? "Being prepared" : `<b>${amount(a.to_buyer_sats)} sats</b>`}</dd>${a.fee_sats === null ? "" : `<dt>Network fee</dt><dd>${amount(a.fee_sats)} sats</dd>`}${many ? "" : address}<dt>Confirmations</dt><dd>${a.confirmations}</dd>${a.txid ? `<dt>Transaction</dt><dd><code>${esc(a.txid)}</code></dd>` : ""}`).join("")}${
      many ? address : ""}<dt>Status</dt><dd>${esc(refundWord(g))}</dd></dl></div>`;
  }).join("");
  return cards + v.refund_deadlines.map(d => `<p class="note">Refund target: ${time(d.target_at)}.${d.incident ? " Missed; the operator has an incident to resolve." : ""}</p>`).join("");
}
/** One order link, one of the buyer states drawn in the design. `pending`
 * names a command this response could not yet show as acknowledged. */
export function orderPage(v: OrderView, token: string, code = 200, pending: "" | "invoice" | "refund-address" = "", exportsEnabled = false, settings: CheckoutSettings = {}) {
  const base = `/o/${token}`, name = `<b>${esc(v.handle)}</b>`, again = `/buy/${esc(v.handle)}`;
  // A late payment can qualify at a lower price. The name shows what the
  // order costs now; the amount first asked stays under Original invoice.
  const price = v.price_sats ?? v.quoted_price_sats;
  const sub = `${name}${price === null ? "" : ` · ${amount(price)} sats`}`;
  const cap = v.buyer_refund_fee_ceiling_sats === null ? null : `${amount(v.buyer_refund_fee_ceiling_sats)} sats`;
  const email = validOperatorEmail(settings.operatorEmail) ? esc(settings.operatorEmail) : null;
  const origin = settings.origin && /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(settings.origin) ? settings.origin : "";
  const contact = email ? `Email <a href="mailto:${email}">${email}</a>. Keep your order link out of email.` : "Contact the operator.";
  const stop = (text: string) => banner(`<b>${text}</b>`);
  // The store has already evaluated expiry and chain evidence. A public pilot
  // pay-first invoice has no hold; its payable window is its quote window.
  const payable = v.status === "quoted" && v.cancellation === null && v.address !== null && v.price_sats !== null && !v.address_pending &&
    v.payment_history === "none" && v.detected_sats === 0 && v.quote_expires_at !== null && v.payment_request_open;
  // A review or incident notice never withdraws an invoice the store still
  // calls open: there it is a banner, elsewhere it replaces the title.
  const review = v.recovery_incident?.open ? "Recovery incident. Keep this link." : v.reconciling.length ? "Order needs review. Keep your link." : "";
  const paid = ["converted", "issuing", "ready", "fulfilled"].includes(v.status);
  const sent = (v.status === "cancelled" || v.status === "refund_due") && v.refund_groups.some(broadcast);
  // The store's own clock decides the window. Without a hold, a payment seen
  // once the window has closed can only be a late payment.
  const held = v.hold_expires_at !== null;
  const ended = v.status === "unpaid" || (v.status === "quoted" && !held && !v.quote_window_open);
  const late = ended ? "It can still confirm as a late payment." :
    v.pay_first && !held && v.quote_expires_at !== null ? `It can still confirm. A confirmation at or after ${time(v.quote_expires_at)} counts as a late payment.` :
    "It can still confirm; after your hold ends, that counts as a late payment.";
  const partial = v.price_sats !== null && v.detected_sats < v.price_sats;
  // Only the amount with no confirmation yet is described as awaiting one.
  const waiting = v.detected_sats - v.confirmed_sats, of = partial ? ` of ${amount(v.price_sats!)}` : "";
  const seen = `${amount(v.detected_sats)}${of} sats detected${waiting === 0 ? "" : waiting === v.detected_sats ? ", awaiting confirmation" : `, ${amount(waiting)} awaiting confirmation`}. Don't pay again.`;
  const unpayable = stop(v.quoted_price_sats === null ? "No payment is requested." : "Don't pay this invoice.");
  // A notice that does not supply the title stays on the page.
  const unfinal = v.cancellation === "unconfirmed" ? para(`Cancellation not final yet. <a href="${base}">Refresh order</a>`) : "";
  const add = v.refund_address ? "" : " Add your refund address.";
  let title: string, lead = sub, content: string, warned = true;
  if (v.recipient_rejected) { title = "Can't issue to this key."; content = unpayable + (review ? banner(`<b>${review}</b>`, "review") : "") + para(contact) + unfinal; }
  else if (v.recovery_incident?.open && !payable) { title = "Recovery incident."; content = stop("Keep this link and any saved certificate.") + para(contact) + unfinal; warned = false; }
  else if (v.reconciling.length && !payable) { title = "Order needs review."; content = stop("Don't pay again.") + para("Keep your link.") + unfinal; }
  else if (v.cancellation === "unconfirmed") { title = "Cancellation pending."; content = unpayable + para(`Not final yet. <a href="${base}">Refresh order</a>`); }
  else if (v.address_pending || pending === "invoice") {
    title = "Invoice not ready.";
    content = `<form method="post" action="${base}/invoice"><button class="btn" type="submit">Try again</button></form>${note("No address until your invoice is recorded.", "address_pending")}`;
  } else if (v.status === "requested") {
    title = "Order created.";
    content = `<div class="card"><h2>Save this link</h2><a class="well" id="order_link" href="${esc(origin + base)}">${esc(origin + base)}</a><p class="note">Only way back. Anyone with this link can manage your order.</p></div><div class="field"><p class="caps">Recipient key</p><code id="recipient_script">${esc(v.recipient_script_pubkey)}</code><p class="note">Check the whole key against your Nacho request.</p></div><form method="post" action="${base}/invoice"><button class="btn" type="submit">Get invoice</button></form>${note("May hold the name for 15 minutes. If not, you're told before any address.")}`;
  } else if (payable) {
    const uri = `bitcoin:${encodeURIComponent(v.address!)}?amount=${btc(v.price_sats!)}`, limit = cap ? `max ${cap}` : "up to the limit recorded with your invoice";
    title = "Pay your invoice."; lead = `${name} · ${v.pay_first ? "open" : "held"} until ${clock(v.pay_first ? v.quote_expires_at! : v.hold_expires_at!)}`;
    // The race, the fee ceiling and the excess minimum precede the address.
    content = `${review ? banner(`<b>${review}</b>`, "review") : ""}${v.pay_first ? `${banner(`<b>This invoice does not hold the name.</b><br>If another buyer wins it, you're refunded to your refund address, minus the network fee, ${limit}.`, "pay_first_warning")}<p class="note">Same fee limit if you cancel or overpay. Overpaying by less than the estimated fee + 546 sats isn't refunded.</p>` :
      `<p class="note">If you cancel or overpay, the refund is minus the network fee, ${limit}. Overpaying by less than the estimated fee + 546 sats isn't refunded.</p>`
    }<div class="card" id="payment_request"><div class="field"><p class="caps">Send exactly</p><p class="send"><strong><span id="amount_btc">${btc(v.price_sats!)}</span> BTC</strong> <span><span id="price_sats">${amount(v.price_sats!)}</span> sats</span></p></div><div class="field"><p class="caps">To</p><code class="well" id="address">${esc(v.address)}</code></div><a class="btn" id="bip21" href="${esc(uri)}">Open in wallet</a></div>${note(`Pay once. <a href="${base}">Refresh</a> after sending.`)}`;
  } else if (v.status === "fulfilled" || v.status === "ready") {
    const delivered = v.status === "fulfilled";
    title = delivered ? "Your name is ready." : "Certificate ready."; warned = false;
    content = `<ul class="checks">${v.certificate_available ? `<li class="done"><i>${tick}</i>Store verified the certificate</li>` : ""}<li class="${delivered ? "done" : "now"}"><i>${delivered ? tick : ""}</i>${delivered ? "Store verified relay delivery" : "Relay delivery pending"}</li></ul>${delivered ?
      `<div class="card"><h2>Check in Nacho</h2><p>Open ${name} on your phone. Only Nacho can confirm verification on your device.</p><div class="mock"><p class="caps">Example after phone verification</p><h2>${esc(v.handle)}</h2><dl class="kv"><dt>Status</dt><dd>Sovereign</dd><dt>Certificate</dt><dd>Final</dd></dl></div></div><div class="banner small">${caution}<p>Not showing yet? Wait, and don't buy again.</p></div>` :
      note("You can leave. Your link brings you back.")}`;
  } else if (paid) { title = "Payment confirmed."; content = stop("Don't pay again.") + progress(base, 3); }
  else if (sent) { title = "Refund sent."; content = ""; warned = false; }
  else if (v.status === "cancelled") {
    title = "Order cancelled.";
    content = `${v.quoted_price_sats === null ? "" : stop("Don't pay this invoice.") + para(`Paid already? Add your refund address. After 6 confirmations, eligible funds are refundable.${cap ? ` If a refund fee applies, it's capped at ${cap}.` : ""}`)}<p class="body"><a href="${again}">Start a new order</a></p>`;
  } else if (v.status === "refund_due") {
    title = "Refund due.";
    content = stop("Don't pay this invoice.") + para(`${v.refund_address ? "Once" : "Add your refund address. Once we have it and"} the payment has 6 confirmations, we aim to send your refund within 24 hours.`);
  } else if (v.payment_history === "unknown") {
    title = "Payment status unknown.";
    content = stop("Don't pay this invoice.") + para(`After an outage, the store can't tell whether you paid. If you did, it${late.slice(2)} Keep this link.`) +
      para(ended ? `<a href="${again}">Never sent a payment? Start a new order</a>` : "Never sent a payment? Start a new order when this one ends.");
  } else if (v.detected_sats > 0 && (partial || ended || !held)) {
    // Short, unheld, or seen after the invoice ended: no progress is promised.
    title = partial ? "Partial payment." : "Payment detected."; lead = `${sub}${v.pay_first && !held ? " · not held" : ""}`;
    content = stop(seen) + para(ended ? `The invoice has ended. ${late}${add}` :
      held ? `If the hold ends short, this is refundable after 6 confirmations.${add}` :
      partial ? `This holds no name. For a refund, cancel this order${v.refund_address ? "" : " and add your refund address"}.` :
      "This holds no name yet. If it confirms first, the name is yours. If another buyer's does, you're refunded minus the network fee.");
  } else if (v.detected_sats > 0) { title = "Payment detected."; content = stop(seen) + progress(base, 2); }
  else if (v.payment_history === "detected") {
    title = "Payment not visible.";
    content = stop("Don't pay again.") + para(`Seen earlier, not visible now. It may have been dropped or replaced, or our node missed it. ${late}`);
  } else {
    // Closed inside its window: another order has the name, or the seller
    // has stopped selling it. That can change, so no new order is suggested.
    title = ended ? "Invoice expired." : "Invoice closed.";
    content = stop("Don't pay this invoice.") + para(`${ended ? "" : "It can't buy the name right now. "}Already sent? ${ended ? late : "It can still confirm."} Keep this link.`) +
      (ended ? `<p class="body"><a href="${again}">Never sent a payment? Start a new order</a></p>` : "");
  }
  const built = v.refund_groups.some(g => g.phase === "built");
  const full = v.price_sats !== null && v.confirmed_sats >= v.price_sats;
  const raw = `<a class="row" id="certificate" href="${base}/certificate"><span>${exportsEnabled ? "Raw message file" : "Certificate · raw message file"}</span>${go}</a>`;
  const primary = v.certificate_available && exportsEnabled
    ? `<a class="btn" id="native-exports" href="${base}/exports">Get certificate file or QR</a>` : "";
  const certificate = !v.certificate_available ? "" : !exportsEnabled ? raw :
    `<details id="advanced-certificate"><summary class="row"><span>Advanced</span>${chevron}</summary><div class="fold">${raw}</div></details>`;
  const options = `${primary}<div class="rows">${certificate}${
    // A built refund fixes its destination; the refund details show it.
    built ? "" : `<details><summary class="row"><span>Refund address</span><span class="act">${v.refund_address ? "Change" : "Add"} ${go}</span></summary><div class="fold">${v.refund_address ? `<code class="well" id="refund_address">${esc(v.refund_address)}</code>` : ""}<form method="post" action="${base}/refund-address"><label for="refund-address">A Bitcoin address you control, on the same network as your payment.</label><input id="refund-address" name="address" required maxlength="256" spellcheck="false" autocapitalize="off" autocomplete="off"><button class="btn quiet" type="submit">Save refund address</button></form></div></details>`}${
    ["issuing", "ready", "fulfilled", "cancelled", "refund_due"].includes(v.status) || v.cancellation ? "" : `<details><summary class="row"><span>Cancel order</span>${go}</summary><div class="fold"><p class="note">Possible until issuance starts.${v.quoted_price_sats === null ? "" : ` If you paid, the refund is minus the network fee${cap ? `, max ${cap}` : ""}.`} To buy later, start a new order.</p><form method="post" action="${base}/cancel"><button class="btn quiet" type="submit">Cancel order</button></form></div></details>`}${
    // Outside the payable state an invoice is history: the amount and address
    // that were asked, no link, and a plain statement not to pay.
    v.quoted_price_sats === null || v.address_pending || payable ? "" : `<details id="invoice_history"><summary class="row"><span>Original invoice${warned ? "" : " · Don't pay again"}</span>${chevron}</summary><div class="fold"><p class="note" id="invoice_note">${paid ? `${full ? "Paid in full. " : ""}Don't pay again.` : "Don't pay this invoice."}</p>${
      (v.status === "quoted" || v.status === "unpaid") && v.detected_sats > 0 ? `<p class="note" id="detected_note">${partial ? "Partial payment" : "Payment"} ${waiting === v.detected_sats ? `detected, awaiting confirmation: ${amount(v.detected_sats)}${of} sats.` : `detected: ${amount(v.detected_sats)}${of} sats.${waiting ? ` Awaiting confirmation: ${amount(waiting)} sats.` : ""}`}</p>` : ""}<dl class="kv"><dt>Asked</dt><dd><span id="invoice_price_sats">${amount(v.quoted_price_sats)}</span> sats</dd><dt>To</dt><dd>${v.address ? `<code id="invoice_address">${esc(v.address)}</code>` : "Withheld while payment history is uncertain"}</dd><dt>Detected</dt><dd><span id="detected_sats">${amount(v.detected_sats)}</span> sats</dd><dt>Awaiting confirmation</dt><dd><span id="waiting_sats">${amount(waiting)}</span> sats</dd><dt>Confirmed</dt><dd><span id="confirmed_sats">${amount(v.confirmed_sats)}</span> sats</dd><dt>6 confirmations</dt><dd><span id="settled_sats">${amount(v.settled_sats)}</span> sats</dd></dl></div></details>`}${
    // Attempts replace one another and a lost settlement moves its charge
    // back to reserved, so the order's totals are stated on their own.
    v.refund_groups.length || v.refunded_sats || v.reserved_refund_sats ? `<details id="refund_totals"><summary class="row"><span>Refund totals</span>${chevron}</summary><div class="fold"><dl class="kv"><dt>Refunded</dt><dd><span id="refunded_sats">${amount(v.refunded_sats)}</span> sats</dd><dt>Reserved for refunds</dt><dd><span id="reserved_refund_sats">${amount(v.reserved_refund_sats)}</span> sats</dd></dl><p class="note">Reserved becomes refunded at 6 confirmations.</p></div></details>` : ""}</div>`;
  return page(code, `Order for ${v.handle}`, `${header(v)}${hero(title, lead)}${pending === "refund-address" ? banner("<b>Refund address not recorded yet.</b><br>Refresh to check.", "note") : ""}${content}${refunds(v, title !== "Refund sent.")}${options}`);
}
function form(request: IncomingMessage, field?: string) {
  return Effect.tryPromise({ try: async () => {
    const raw = await body(request);
    if (!field && raw === "") return "";
    if (!field || !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "") || /%(?![0-9a-f]{2})/i.test(raw))
      fail("invalid checkout form", "invalid");
    // decodeURIComponent is fatal for malformed percent-encoded UTF-8.
    const pairs = raw.split("&").map(pair => pair.split("="));
    if (pairs.length !== 1 || pairs[0]!.length !== 2 || decodeURIComponent(pairs[0]![0]!.replace(/\+/g, " ")) !== field) fail("invalid checkout form", "invalid");
    return decodeURIComponent(pairs[0]![1]!.replace(/\+/g, " "));
  }, catch: () => new ApplicationError({ code: "invalid", message: "invalid checkout form" }) });
}
/** The browser transport shares every domain command with the JSON API. */
export function checkoutRoute(store: SalesStore, incoming: IncomingMessage, exportsEnabled = false, settings: CheckoutSettings = {}): Effect.Effect<CheckoutResponse> | undefined {
  const path = incoming.url ?? "", method = incoming.method;
  if (!(path === "/" || path.startsWith("/buy/") || path.startsWith("/o/"))) return undefined;
  // A refusal links back by a fixed relative reference. From an order action
  // `./` resolves to the order link with a trailing slash, which redirects.
  const area = path.startsWith("/o/") ? "order" : "request", back = /^\/o\/[^/]+\/[^/]+$/.test(path) ? "./" : "";
  return Effect.gen(function* () {
    if (path === "/" && method === "GET") return namesPage(yield* store.catalog());
    const buy = /^\/buy\/([^/?#]+)$/.exec(path);
    if (buy && canonicalHandle(buy[1])) {
      const handle = buy[1];
      if (method === "GET") return buyPage(yield* store.catalog(), handle);
      if (method === "POST") {
        const raw = yield* form(incoming, "request");
        const input = yield* checked(() => {
          const value = parseRequest(raw), input = recipientRequest(value);
          if (input.handle !== handle) fail("recipient request names another handle", "invalid");
          return value;
        });
        return redirect((yield* store.request(input)).token);
      }
    }
    const slash = /^\/o\/([A-Za-z0-9_-]{32})\/$/.exec(path);
    if (slash && method === "GET") {
      // Only a known order link redirects; any other token keeps the plain 404.
      yield* store.order(slash[1]!);
      return redirect(slash[1]!);
    }
    const order = /^\/o\/([A-Za-z0-9_-]{32})(\/(?:invoice|cancel|refund-address|certificate))?$/.exec(path);
    if (order) {
      const token = order[1]!, action = order[2];
      if (method === "GET" && !action) return orderPage(yield* store.order(token), token, 200, "", exportsEnabled, settings);
      if (method === "GET" && action === "/certificate") return { code: 200, data: yield* store.certificate(token) };
      if (method === "POST" && action && action !== "/certificate") {
        // Authenticate before parsing forms or performing a domain mutation.
        yield* store.order(token);
        const value = yield* form(incoming, action === "/refund-address" ? "address" : undefined);
        if (action === "/invoice") {
          const view = yield* store.quote(token);
          return view.acknowledged ? redirect(token) : orderPage(view, token, 503, "invoice", exportsEnabled, settings);
        }
        if (action === "/cancel") {
          const view = yield* store.cancel(token);
          return view.cancellation === "final" ? redirect(token) : orderPage(view, token, 202, "", exportsEnabled, settings);
        }
        const view = yield* store.setRefundDestination(token, value);
        return view.refund_address === value ? redirect(token) : orderPage(view, token, 202, "refund-address", exportsEnabled, settings);
      }
    }
    return notFound();
  }).pipe(Effect.match({ onSuccess: answer => answer, onFailure: error => refusalPage(error, area, back) }));
}
