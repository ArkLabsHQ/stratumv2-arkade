import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ZERO = new Uint8Array(32);

export type AnyRecord = Record<string, any>;

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function sha256Bytes(data: string | Uint8Array): Uint8Array {
  return Uint8Array.from(createHash('sha256').update(data).digest());
}

export function hash256(data: string | Uint8Array): Uint8Array {
  const first = createHash('sha256').update(data).digest();
  return Uint8Array.from(createHash('sha256').update(first).digest());
}

export function display(digest: Uint8Array): string {
  return Buffer.from(digest).reverse().toString('hex');
}

export function bytesFromHex(value: string, size?: number): Uint8Array {
  check(typeof value === 'string', 'expected hexadecimal string');
  const raw = Uint8Array.from(Buffer.from(value, 'hex'));
  check(value.length === raw.length * 2 && (size === undefined || raw.length === size),
    'malformed hexadecimal field');
  return raw;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(Buffer.concat(parts.map(p => Buffer.from(p))));
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

export function uintLE(value: number, size = 4): Uint8Array {
  check(Number.isInteger(value), `expected integer U${8 * size}`);
  check(value >= 0 && value < 2 ** (8 * size), `value outside U${8 * size}`);
  const out = Buffer.alloc(size);
  if (size === 8) out.writeBigUInt64LE(BigInt(value));
  else out.writeUIntLE(value, 0, size);
  return Uint8Array.from(out);
}

export function uint32LE(value: number): Uint8Array {
  check(Number.isInteger(value) && value >= 0 && value < 2 ** 32, 'value outside U32');
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0);
  return Uint8Array.from(out);
}

export function uint64LE(value: number | bigint): Uint8Array {
  const n = BigInt(value);
  check(n >= 0n && n < (1n << 64n), 'value outside U64');
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(n);
  return Uint8Array.from(out);
}

export function fromLE(data: Uint8Array): bigint {
  let n = 0n;
  for (let i = data.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(data[i]!);
  return n;
}

export function compact(n: number): Uint8Array {
  check(Number.isInteger(n) && n >= 0, 'bad compact length');
  if (n < 253) return Uint8Array.of(n);
  check(n <= 0xffff, 'compact length too large');
  const out = Buffer.alloc(3);
  out[0] = 0xfd;
  out.writeUInt16LE(n, 1);
  return Uint8Array.from(out);
}

export function field(data: Uint8Array): Uint8Array {
  return concatBytes(compact(data.length), data);
}

export function output(amount: number | bigint, script: Uint8Array): Uint8Array {
  return concatBytes(uint64LE(amount), field(script));
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

export function randomSuffix(length = 8): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789_';
  const raw = randomBytes(length);
  let out = '';
  for (const byte of raw) out += alphabet[byte % alphabet.length];
  return out;
}

export function readJson<T = any>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function saveJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const body = JSON.stringify(data, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value, 2) + '\n';
  writeFileSync(path, body, { encoding: 'utf8', flag: 'wx' });
}

export function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value, 2) + '\n', 'utf8');
}

export function isFile(path: string): boolean {
  return existsSync(path);
}

export function isMain(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  const entry = fileURLToPath(metaUrl);
  const norm = (p: string) => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
  return norm(process.argv[1]) === norm(entry);
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
