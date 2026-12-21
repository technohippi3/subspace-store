import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import type { CertificateExports } from "./certificate-export.ts";
import { ExportError, headers, profiles, exportRoute } from "./certificate-export.ts";
import { checkoutHeaders, checkoutPage, esc } from "./checkout.ts";
import { body } from "./http.ts";

const time = (seconds: number) => esc(new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC"));
function sendPage(response: ServerResponse, code: number, title: string, content: string) {
  const answer = checkoutPage(code, title, content);
  const html = String(answer.data);
  response.writeHead(answer.code, {
    ...checkoutHeaders,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
  });
  response.end(html);
}

export async function exportBrowserRoute(service: CertificateExports, request: IncomingMessage, response: ServerResponse) {
  const order = /^\/o\/([A-Za-z0-9_-]{32})\/exports$/.exec(request.url ?? "");
  const view = /^\/c\/([A-Za-z0-9_-]{43})\/view$/.exec(request.url ?? "");
  if (!order && !view) {
    if ((request.url ?? "").startsWith("/c/")) {
      await exportRoute(service, request, response);
      return true;
    }
    return false;
  }
  try {
    if (view && request.method === "GET") {
      const manifest = await service.manifest(view[1]!);
      const svg = await service.qr(view[1]!);
      sendPage(
        response,
        200,
        "Certificate export",
        `<div class="nav"><span class="brand">Subspace</span><span class="step">Certificate only</span></div>` +
        `<div class="hero"><h1>Certificate export</h1><p class="sub">Certificate-only link. It does not open or manage an order.</p></div>` +
        `<div class="card">` +
        `<div class="qr" id="certificate-qr" aria-label="Certificate download URL QR code">${svg}</div>` +
        `<a class="btn" id="native-download" href="${esc(manifest.url)}">Download ${esc(manifest.filename)}</a>` +
        `<dl class="kv"><dt>Profile</dt><dd><code>${esc(manifest.profile)}</code></dd><dt>Format</dt><dd>Native Spaces (libveritas 0.4.4)</dd><dt>Expires</dt><dd>${time(manifest.expires)}</dd></dl>` +
        `</div>` +
        `<p class="note">The QR code contains only the certificate download URL. No Nacho app manual-import compatibility is claimed; use a client that supports this native format, or wait for relay discovery.</p>` +
        `<p class="note center"><a href="${esc(service.url(view[1]!, "manifest.json"))}">Native format manifest</a></p>`,
      );
      return true;
    }
    if (!order) throw new ExportError(404, "not found");
    // Full order authority is checked before any new capability is issued.
    await Effect.runPromise(service.store.certificateExportContext(order[1]!));
    if (request.method === "GET") {
      const forms = Object.entries(profiles).map(([profile, p]) =>
        `<form method="post" action="/o/${order[1]!}/exports"><input type="hidden" name="profile" value="${profile}"><button class="btn" type="submit">Create link for ${esc(p.file)}</button></form>`,
      ).join("");
      sendPage(
        response,
        200,
        "Certificate files",
        `<div class="nav"><a href="/o/${order[1]!}">‹ Back to order</a><span class="step">Subspace</span></div>` +
        `<div class="hero"><h1>Certificate files</h1><p class="sub">Create a temporary download link or QR code for your verified certificate.</p></div>` +
        `<div class="banner small"><p>These are native Spaces (libveritas 0.4.4) files. No Nacho app manual-import compatibility is claimed; check whether your client imports <code>.spacecert</code> or <code>.spacemsg</code> files, or fetches certificates from relays automatically.</p></div>` +
        `<div class="card"><h2>Create a certificate-only link</h2>${forms}<p class="note">Each new link replaces your previous link for that format, expires automatically, and does not grant access to your order.</p></div>` +
        `<div class="card"><h2>Manage existing links</h2><form method="post" action="/o/${order[1]!}/exports"><input type="hidden" name="action" value="revoke"><button class="btn quiet" type="submit">Revoke all certificate-only links</button></form></div>`,
      );
      return true;
    }
    if (request.method !== "POST") throw new ExportError(404, "not found");
    if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) {
      throw new ExportError(400, "invalid form");
    }
    const raw = await body(request);
    if (raw === "action=revoke") {
      await service.revokeAll(order[1]!);
      response.writeHead(303, { ...headers, Location: "/o/" + order[1]! + "/exports", "Content-Length": 0 });
      response.end();
      return true;
    }
    const match = /^profile=(spacecert-v1|spacemsg-0\.4\.4)$/.exec(raw);
    if (!match) throw new ExportError(400, "invalid form");
    const cap = await service.issue(order[1]!, match[1]!);
    response.writeHead(303, { ...headers, Location: "/c/" + cap.token + "/view", "Content-Length": 0 });
    response.end();
    return true;
  } catch (error) {
    const code = error instanceof ExportError ? error.code :
      error && typeof error === "object" && "code" in error && error.code === "not_found" ? 404 :
      error && typeof error === "object" && "code" in error && error.code === "invalid" ? 400 : 503;
    const heading = code === 404 ? "Not found" : "Certificate export unavailable";
    sendPage(
      response,
      code,
      heading,
      `<div class="nav"><span class="brand">Subspace</span></div>` +
      `<div class="hero"><h1>${esc(heading)}</h1><p class="sub">The requested certificate export is unavailable. No payment is requested.</p></div>`,
    );
    return true;
  }
}
