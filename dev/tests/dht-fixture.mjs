import { createPublicKey, verify } from 'node:crypto';
const spki = (pk) =>
  createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pk]),
    format: 'der',
    type: 'spki',
  });
export function checkSignature(sig, message, pk) {
  try {
    return verify(null, message, spki(pk), sig);
  } catch {
    return false;
  }
}
