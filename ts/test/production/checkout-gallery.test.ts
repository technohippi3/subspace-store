// Renders every buyer state of the production checkout from static views.
// These are render checks of the page builders, not flow evidence: the views
// are hand-written, and no store, journal or node is involved.
//
// To look at the pages, name an output directory:
//   CHECKOUT_GALLERY_DIR=/some/dir node --test test/production/checkout-gallery.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buyPage, checkoutHeaders, namesPage, notFound, orderPage, refusalPage,
  type Catalog, type CheckoutResponse, type OrderView } from "../../src/application/checkout.ts";
import { ApplicationError } from "../../src/application/records.ts";

type Group = OrderView["refund_groups"][number];
const token = "gallery-order-token".padEnd(32, "0"), settings = { operatorEmail: "support@store.example", origin: "https://store.example" };
const until = Date.UTC(2026, 11, 2, 14, 35) / 1000;
const base: OrderView = {
  handle: "buyer@example", recipient_script_pubkey: "5120" + "ab".repeat(32), status: "requested", certificate_available: false,
  recovery_incident: null, cancellation: null, price_sats: 25_000, quoted_price_sats: null, address: null, address_pending: false,
  recipient_rejected: false, acknowledged: false, pay_first: false, quote_window_open: false, payment_request_open: false, payment_warning: null,
  quote_expires_at: null, hold_expires_at: null, detected_sats: 0, confirmed_sats: 0, batchable_sats: 0, settled_sats: 0,
  payment_history: "none", refund_address: null, buyer_refund_fee_ceiling_sats: null,
  excess_minimum: "Estimated refund fee plus 546 sats; smaller excess is not refunded.", excess_assessment: null,
  refundable_sats: 0, refunded_sats: 0, reserved_refund_sats: 0, refund_exposure_sats: 0, refund_groups: [], refund_deadlines: [], reconciling: [],
};
const quoted: OrderView = { ...base, status: "quoted", quoted_price_sats: 25_000, address: "example-payment-address", acknowledged: true,
  quote_window_open: true, quote_expires_at: until, hold_expires_at: until, buyer_refund_fee_ceiling_sats: 1_500 };
// A pay-first invoice has no hold; an ended one is past its quote window too.
const unheld: OrderView = { ...quoted, pay_first: true, hold_expires_at: null };
const ended: OrderView = { ...quoted, status: "unpaid", hold_expires_at: null, quote_window_open: false };
const refundDue: OrderView = { ...quoted, status: "refund_due", payment_history: "detected", detected_sats: 25_000, confirmed_sats: 25_000 };
const open: OrderView = { ...quoted, payment_request_open: true };
const paid: OrderView = { ...quoted, status: "issuing", payment_history: "detected", detected_sats: 25_000, confirmed_sats: 25_000, batchable_sats: 25_000, settled_sats: 25_000 };
// Only the fields a page reads are filled in; the rest of a refund view is
// operator detail that the buyer pages never render.
const refund = (status: string, seen: string, confirmations: number, result: "accepted" | "uncertain" | null = "accepted") => ({ status, phase: "built", broadcast_result: result, refund_address: "example-refund-address",
  attempts: [{ ordinal: 0, to_buyer_sats: 24_200, fee_sats: 800, seen, confirmations, txid: "example-refund-transaction" }] }) as unknown as Group;

/** What a state must do about payment: ask once, say not to pay, or neither
 * because no payment was ever requested. */
type Payment = "ask" | "stop" | "none";
const orders: [name: string, title: string, payment: Payment, view: OrderView, code?: number, pending?: "invoice" | "refund-address"][] = [
  ["order-created", "Order created.", "none", base],
  ["invoice-not-ready", "Invoice not ready.", "none", { ...base, status: "quoted", quoted_price_sats: 25_000, address_pending: true }, 503, "invoice"],
  ["invoice", "Pay your invoice.", "ask", open],
  ["invoice-pay-first", "Pay your invoice.", "ask", { ...unheld, payment_request_open: true }],
  ["payment-detected", "Payment detected.", "stop", { ...quoted, payment_history: "detected", detected_sats: 25_000 }],
  ["payment-detected-pay-first", "Payment detected.", "stop", { ...unheld, payment_history: "detected", detected_sats: 25_000 }],
  ["partial-payment", "Partial payment.", "stop", { ...quoted, payment_history: "detected", detected_sats: 10_000 }],
  ["partial-payment-part-confirmed", "Partial payment.", "stop", { ...quoted, payment_history: "detected", detected_sats: 15_000, confirmed_sats: 10_000 }],
  ["partial-payment-pay-first", "Partial payment.", "stop", { ...unheld, payment_history: "detected", detected_sats: 10_000 }],
  ["invoice-expired", "Invoice expired.", "stop", ended],
  ["invoice-expired-pay-first", "Invoice expired.", "stop", { ...unheld, quote_window_open: false }],
  ["late-payment-detected", "Payment detected.", "stop", { ...ended, payment_history: "detected", detected_sats: 25_000 }],
  ["late-payment-pay-first", "Payment detected.", "stop", { ...unheld, quote_window_open: false, payment_history: "detected", detected_sats: 25_000 }],
  ["late-partial-payment", "Partial payment.", "stop", { ...ended, payment_history: "detected", detected_sats: 10_000 }],
  // Inside its window, but another order has the name.
  ["invoice-closed", "Invoice closed.", "stop", unheld],
  ["payment-not-visible", "Payment not visible.", "stop", { ...quoted, payment_history: "detected" }],
  ["payment-not-visible-pay-first", "Payment not visible.", "stop", { ...unheld, payment_history: "detected" }],
  ["payment-unknown", "Payment status unknown.", "stop", { ...quoted, payment_history: "unknown", address: null }],
  ["payment-confirmed", "Payment confirmed.", "stop", paid],
  ["payment-confirmed-lower-price", "Payment confirmed.", "stop", { ...paid, status: "converted", price_sats: 20_000 }],
  ["certificate-ready", "Certificate ready.", "stop", { ...paid, status: "ready", certificate_available: true }],
  ["fulfilled", "Your name is ready.", "stop", { ...paid, status: "fulfilled", certificate_available: true }],
  ["cancellation-pending", "Cancellation pending.", "stop", { ...quoted, cancellation: "unconfirmed" }, 202],
  ["order-cancelled", "Order cancelled.", "stop", { ...quoted, status: "cancelled", cancellation: "final" }],
  ["order-cancelled-before-invoice", "Order cancelled.", "none", { ...base, status: "cancelled", cancellation: "final" }],
  ["refund-due", "Refund due.", "stop", refundDue],
  ["refund-address-pending", "Refund due.", "stop", refundDue, 202, "refund-address"],
  // A send intent alone: the wallet may never have been asked to broadcast.
  ["refund-broadcast-unconfirmed", "Refund due.", "stop", { ...refundDue, refund_address: "example-refund-address", reserved_refund_sats: 25_000, refund_groups: [refund("broadcast_unknown", "unobserved", 0, "uncertain")] }],
  ["refund-sent-not-seen", "Refund sent.", "stop", { ...refundDue, refund_address: "example-refund-address", reserved_refund_sats: 25_000, refund_groups: [refund("broadcast_unknown", "unobserved", 0)] }],
  ["refund-needs-rebuilding", "Refund due.", "stop", { ...refundDue, refund_address: "example-refund-address", reserved_refund_sats: 25_000, refund_groups: [refund("needs_rebuild", "unobserved", 0)] }],
  ["refund-sent", "Refund sent.", "stop", { ...quoted, status: "cancelled", cancellation: "final", payment_history: "detected", detected_sats: 25_000, confirmed_sats: 25_000,
    batchable_sats: 25_000, settled_sats: 25_000, refund_address: "example-refund-address", reserved_refund_sats: 25_000, refund_groups: [refund("confirming", "mined", 2)] }],
  ["order-under-review", "Order needs review.", "stop", { ...paid, reconciling: ["issuance"] }],
  ["payment-lost-under-review", "Order needs review.", "stop", { ...paid, status: "converted", detected_sats: 0, confirmed_sats: 0, batchable_sats: 0, settled_sats: 0, reconciling: ["issuance"] }],
  ["recovery-incident", "Recovery incident.", "stop", { ...paid, status: "fulfilled", certificate_available: true, recovery_incident: { open: true, reasons: [], resolution: null } }],
  ["recipient-rejected", "Can't issue to this key.", "none", { ...base, recipient_rejected: true }],
  ["recipient-rejected-cancellation-pending", "Can't issue to this key.", "stop", { ...quoted, address: null, recipient_rejected: true, cancellation: "unconfirmed", reconciling: ["refunds"] }, 202],
];
const catalog = (paused = false): Catalog => ({ paused, listings: [
  { handle: "buyer@example", price_sats: 25_000, available: true }, { handle: "reviewer@example", price_sats: 25_000, available: false },
  { handle: "operator@example", price_sats: 50_000, available: true }] });
const refusal = (code: ApplicationError["code"]) => new ApplicationError({ code, message: "untrusted detail that no page may show" });
const others: [name: string, title: string, code: number, page: CheckoutResponse][] = [
  ["names", "@example", 200, namesPage(catalog())],
  ["names-paused", "@example", 200, namesPage(catalog(true))],
  ["request", "buyer@example", 200, buyPage(catalog(), "buyer@example")],
  ["request-name-taken", "reviewer@example", 200, buyPage(catalog(), "reviewer@example")],
  ["request-sales-paused", "buyer@example", 200, buyPage(catalog(true), "buyer@example")],
  ["request-refused", "Request refused.", 400, refusalPage(refusal("invalid"))],
  ["requests-throttled", "Not taking requests right now.", 429, refusalPage(refusal("throttled"))],
  ["change-refused", "Change refused.", 409, refusalPage(refusal("refused"), "order", "./")],
  ["store-unavailable", "Can't check this order right now.", 503, refusalPage(refusal("unavailable"), "order")],
  ["not-found", "Not found.", 404, notFound()],
];
const heading = (html: string) => /<h1>(.*?)<\/h1>/.exec(html)?.[1];
function document(name: string, answer: CheckoutResponse) {
  const html = String(answer.data);
  assert.match(html, /^<!doctype html><html lang="en">/, name); assert.match(html, /<\/main><\/body><\/html>$/, name);
  // Nothing a page loads may need more than the policy the server sends.
  assert.doesNotMatch(html, /<script[\s>]|<link[\s>]|<img[\s>]|url\(|@import|@font-face|\son[a-z]+=|javascript:/i, name);
  assert.doesNotMatch(html, /undefined|\bnull\b|NaN|\[object/, name);
  return html;
}

test("checkout gallery: every drawn buyer state renders its own title and payment stance", () => {
  const pages = new Map<string, string>();
  for (const [name, title, payment, view, code = 200, pending = ""] of orders) {
    const answer = orderPage(view, token, code, pending, true, settings), html = document(name, answer);
    assert.equal(answer.code, code, name); assert.equal(heading(html), title, name);
    assert.equal(/id="(?:bip21|payment_request|amount_btc|address)"/.test(html), payment === "ask", name);
    assert.equal(html.includes("bitcoin:"), payment === "ask", name);
    if (payment === "stop") assert.match(html, /Don't pay/, name);
    if (payment === "ask") assert.doesNotMatch(html, /Don't pay/, name);
    assert.match(html, new RegExp(`id="status" data-status="${view.status}"`), name);
    pages.set(name, html);
  }
  for (const [name, title, code, answer] of others) {
    const html = document(name, answer);
    assert.equal(answer.code, code, name); assert.equal(heading(html), title, name);
    assert.doesNotMatch(html, /untrusted detail|id="(?:bip21|address)"|bitcoin:/, name);
    pages.set(name, html);
  }
  assert.equal(pages.size, orders.length + others.length);
  // A payment seen only after the invoice ended is not shown as progress toward the name.
  for (const name of ["late-payment-detected", "late-payment-pay-first", "late-partial-payment"]) {
    assert.match(pages.get(name)!, /The invoice has ended\. It can still confirm as a late payment\./, name); assert.doesNotMatch(pages.get(name)!, /<h2>Progress<\/h2>/, name);
  }
  // Nor is an unheld pay-first payment: it has to confirm first to take the name.
  assert.match(pages.get("payment-detected-pay-first")!, /holds no name yet/); assert.doesNotMatch(pages.get("payment-detected-pay-first")!, /<h2>Progress<\/h2>/);
  assert.match(pages.get("payment-detected")!, /<h2>Progress<\/h2>/);
  // Only an unconfirmed amount is called awaiting confirmation.
  assert.match(pages.get("partial-payment")!, /10,000 of 25,000 sats detected, awaiting confirmation\./);
  assert.match(pages.get("partial-payment-part-confirmed")!, /15,000 of 25,000 sats detected, 5,000 awaiting confirmation\./);
  assert.match(pages.get("partial-payment-part-confirmed")!, /id="detected_note">Partial payment detected: 15,000 of 25,000 sats\. Awaiting confirmation: 5,000 sats\.</);
  assert.match(pages.get("partial-payment-part-confirmed")!, /id="waiting_sats">5,000</);
  // The name carries the current price; the first amount asked is history.
  assert.match(pages.get("payment-confirmed-lower-price")!, /<p class="sub"><b>buyer@example<\/b> · 20,000 sats<\/p>/);
  assert.match(pages.get("payment-confirmed-lower-price")!, /id="invoice_price_sats">25,000</);
  // "Paid in full" follows the confirmed funds, not the status alone.
  assert.match(pages.get("payment-confirmed")!, /id="invoice_note">Paid in full\. Don't pay again\.</);
  assert.match(pages.get("payment-lost-under-review")!, /id="invoice_note">Don't pay again\.</); assert.doesNotMatch(pages.get("payment-lost-under-review")!, /Paid in full/);
  // A send intent is not a broadcast, and a flagged refund is not yet being rebuilt.
  assert.match(pages.get("refund-broadcast-unconfirmed")!, /<dt>Status<\/dt><dd>Broadcast unconfirmed</); assert.doesNotMatch(pages.get("refund-broadcast-unconfirmed")!, /Refund sent|Sent, not seen/);
  assert.match(pages.get("refund-sent-not-seen")!, /<dt>Status<\/dt><dd>Sent, not seen yet</);
  assert.match(pages.get("refund-needs-rebuilding")!, /<dt>Status<\/dt><dd>Needs rebuilding</); assert.doesNotMatch(pages.get("refund-needs-rebuilding")!, /Refund sent|Being rebuilt/);
  for (const name of ["refund-sent", "refund-broadcast-unconfirmed"]) assert.match(pages.get(name)!, /id="refunded_sats">0<.*id="reserved_refund_sats">25,000</, name);
  // A notice that does not supply the title, and every permitted action, stays on the page.
  const both = pages.get("recipient-rejected-cancellation-pending")!;
  assert.match(both, /Cancellation not final yet\. <a href="\/o\/[^"]+">Refresh order<\/a>/); assert.match(both, /id="review"/);
  for (const name of ["order-created", "invoice-not-ready", "invoice", "payment-detected"]) {
    assert.match(pages.get(name)!, new RegExp(`action="/o/${token}/cancel"`), name); assert.match(pages.get(name)!, new RegExp(`action="/o/${token}/refund-address"`), name);
  }
  // Optional certificate exports stay secondary; the order link's own download is the raw message.
  const ready = pages.get("certificate-ready")!;
  assert(ready.indexOf('id="native-exports"') > 0 && ready.indexOf('id="native-exports"') < ready.indexOf('id="certificate"'));
  assert.match(ready, /class="btn quiet" id="native-exports" href="[^"]+\/exports">Certificate files and QR/);
  assert.match(ready, /<details id="advanced-certificate">.*Advanced.*id="certificate" href="[^"]+\/certificate"><span>Raw message file<\/span>.*<\/details>/);
  assert.match(ready, /Relay delivery pending/);
  assert.doesNotMatch(ready, /Sovereign/);
  const delivered = pages.get("fulfilled")!;
  assert.match(delivered, /Store verified relay delivery.*Example after phone verification.*Sovereign/);
  assert.doesNotMatch(delivered, /Nacho verified/);
  assert.match(String(orderPage(orders.find(o => o[0] === "fulfilled")![3], token).data), /id="certificate" href="[^"]+\/certificate"><span>Certificate · raw message file<\/span>/);
  const directory = process.env.CHECKOUT_GALLERY_DIR;
  if (directory) {
    mkdirSync(directory, { recursive: true });
    for (const [name, html] of pages) writeFileSync(join(directory, `${name}.html`), html);
    writeFileSync(join(directory, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><title>Checkout gallery</title><h1>Checkout gallery</h1><p>Static render checks. Not flow evidence.</p><ul>${
      [...pages.keys()].map(name => `<li><a href="${name}.html">${name}</a></li>`).join("")}</ul></html>`);
  }
});
test("checkout gallery: disclosures precede the address and every fee limit is the invoice's own", () => {
  for (const view of [open, { ...unheld, payment_request_open: true }]) {
    const html = String(orderPage({ ...view, buyer_refund_fee_ceiling_sats: 321 }, token).data), address = html.indexOf('id="address"');
    assert(address > 0); assert(html.indexOf("max 321 sats") > 0 && html.indexOf("max 321 sats") < address);
    assert(html.indexOf("546 sats") > 0 && html.indexOf("546 sats") < address);
    if (view.pay_first) assert(html.indexOf('id="pay_first_warning"') > 0 && html.indexOf('id="pay_first_warning"') < address);
    assert.doesNotMatch(html, /1,500/);
  }
  assert.match(String(orderPage({ ...quoted, status: "cancelled", cancellation: "final", buyer_refund_fee_ceiling_sats: 321 }, token).data), /capped at 321 sats/);
});
test("checkout gallery: operator contact is a bare mailto link, and absent or malformed settings are never rendered", () => {
  const rejected = { ...base, recipient_rejected: true };
  const html = String(orderPage(rejected, token, 200, "", false, settings).data);
  assert.match(html, /<a href="mailto:support@store\.example">support@store\.example<\/a>\. Keep your order link out of email\./);
  // Nothing is prefilled: no subject, no body and no order link.
  assert.doesNotMatch(html, /mailto:[^"]*[?&]/); assert.doesNotMatch(html, new RegExp(`mailto:[^"]*${token}`));
  for (const operatorEmail of [undefined, "", "a@b.example?subject=x", '"><b>@store.example', "two@store.example,other@store.example"]) {
    const plain = String(orderPage(rejected, token, 200, "", false, operatorEmail === undefined ? {} : { operatorEmail }).data);
    assert.doesNotMatch(plain, /mailto:|subject|<b>@/); assert.match(plain, /Contact the operator\./);
  }
  for (const origin of [undefined, "http://store.example", "https://store.example/path", 'https://store.example"><b>', "javascript:alert(1)"]) {
    const plain = String(orderPage(base, token, 200, "", false, origin === undefined ? {} : { origin }).data);
    assert.match(plain, new RegExp(`id="order_link" href="/o/${token}">/o/${token}<`));
  }
  assert.match(String(orderPage(base, token, 200, "", false, settings).data), new RegExp(`id="order_link" href="https://store\\.example/o/${token}">https://store\\.example/o/${token}<`));
});
test("checkout gallery: the response policy admits no script, font, image or external style", () => {
  assert.equal(checkoutHeaders["Content-Security-Policy"], "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
});
