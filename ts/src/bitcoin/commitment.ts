type Instruction = { opcode: number; data?: string; next: number } | null;
function instruction(script: string, offset: number): Instruction {
  if (offset + 2 > script.length) return null;
  const opcode = Number.parseInt(script.slice(offset, offset + 2), 16); offset += 2;
  let length: number | null = null, lengthBytes = 0;
  if (opcode === 0) length = 0;
  else if (opcode <= 75) length = opcode;
  else if (opcode === 0x4c) lengthBytes = 1;
  else if (opcode === 0x4d) lengthBytes = 2;
  else if (opcode === 0x4e) lengthBytes = 4;
  if (lengthBytes) {
    if (offset + lengthBytes * 2 > script.length) return null;
    length = 0;
    for (let index = lengthBytes - 1; index >= 0; index--) length = length * 256 + Number.parseInt(script.slice(offset + index * 2, offset + index * 2 + 2), 16);
    offset += lengthBytes * 2;
  }
  if (length === null) return { opcode, next: offset };
  if (!Number.isSafeInteger(length) || offset + length * 2 > script.length) return null;
  return { opcode, data: script.slice(offset, offset + length * 2), next: offset + length * 2 };
}
function commitmentPayload(script: string): string | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(script)) return null;
  const skipped = instruction(script, 0);
  if (!skipped) return null;
  const version = instruction(script, skipped.next);
  if (!version || version.opcode !== 0x52 || version.data !== undefined) return null;
  const pushed = instruction(script, version.next);
  if (!pushed || pushed.data === undefined || pushed.data.length % 64 !== 0) return null;
  return pushed.data;
}
export function carriesCommitmentRoot(transaction: unknown, root: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(root)) return false;
  if (!transaction || typeof transaction !== "object" || Array.isArray(transaction)) return false;
  const vout = (transaction as { vout?: unknown }).vout;
  if (!Array.isArray(vout)) return false;
  for (const value of vout) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const script = (value as { scriptPubKey?: unknown }).scriptPubKey;
    if (!script || typeof script !== "object" || Array.isArray(script)) continue;
    const hex = (script as { hex?: unknown }).hex, data = typeof hex === "string" ? commitmentPayload(hex) : null;
    if (data !== null) return data === root;
  }
  return false;
}
