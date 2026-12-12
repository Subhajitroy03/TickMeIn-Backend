import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { env } from '../config/env';

// bcryptjs is a pure-JS implementation of bcrypt (identical hash format), chosen so serverless
// builds never need a native addon.
export const hashPassword = (plain: string) => bcrypt.hash(plain, env.BCRYPT_ROUNDS);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);

/** Compared against when a login id does not exist, so response time does not reveal valid ids. */
export const DUMMY_HASH = bcrypt.hashSync('checkmein-dummy-password', 10);

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export function generatePassword(length = 16): string {
  let out = '';
  const bytes = crypto.randomBytes(length * 2);
  for (let i = 0; out.length < length && i < bytes.length; i++) {
    if (bytes[i] < 256 - (256 % ALPHABET.length)) out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
}
