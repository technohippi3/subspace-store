/** Counted streaming response read. It does not trust or require Content-Length. */
export async function boundedResponseBody(response: Response, maximum: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw Error("invalid response byte bound");
  const declared = response.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > maximum) throw Error("response exceeds byte bound");
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = []; let total = 0;
  try {
    for await (const value of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += value.byteLength;
      if (total > maximum) throw Error("response exceeds byte bound");
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    try { await response.body.cancel(); } catch { /* The original bound or transport failure is authoritative. */ }
    throw error;
  }
  return Buffer.concat(chunks);
}
