import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Row = Record<string, any>;

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(10).toString('hex')}`;
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1]!, 'hex');
    const expected = Buffer.from(parts[2]!, 'hex');
    const actual = scryptSync(password, salt, expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function normalizeFilename(name: string): string {
  return name.replaceAll('\\', '/').split('/').filter((part) => part && part !== '.' && part !== '..').pop() ?? 'file';
}

const SECRET_FILENAME_PATTERNS: Array<[RegExp, string]> = [
  [/(^|\/)\.env(\.|$)/i, '.env file'],
  [/(^|_)id_(rsa|ed25519|ecdsa|dsa)(\.|$)/i, 'SSH private key'],
  [/\.(pem|key|p12|pfx)$/i, 'private key/certificate file'],
  [/(^|\/)credentials(\.|$)/i, 'credentials file'],
  [/(^|\/)secrets?\.(json|ya?ml|txt)$/i, 'secrets file']
];

const SECRET_CONTENT_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, 'private key block'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key'],
  [/sk-[A-Za-z0-9_-]{20,}/, 'sk-style API token'],
  [/ghp_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/AIza[0-9A-Za-z_-]{30,}/, 'Google API key']
];

export function secretFilenameReason(name: string): string | null {
  const normalized = name.replaceAll('\\', '/');
  for (const [pattern, reason] of SECRET_FILENAME_PATTERNS) {
    if (pattern.test(normalized)) return reason;
  }
  return null;
}

export function secretContentReason(content: string | Buffer): string | null {
  const text = typeof content === 'string' ? content : content.toString('utf8');
  for (const [pattern, reason] of SECRET_CONTENT_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return null;
}

export function writeTextFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function fileExists(filePath: string): boolean {
  return existsSync(filePath);
}

export function clampLimit(value: unknown, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

export function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
