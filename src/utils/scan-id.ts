import { randomBytes } from 'node:crypto';

const SCAN_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateScanId(): string {
  const bytes = randomBytes(10);
  return Array.from(bytes, (byte) => SCAN_ID_ALPHABET[byte & 31]).join('');
}
