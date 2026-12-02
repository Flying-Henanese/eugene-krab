import { Database } from 'bun:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { NotionError } from './types.js';

/** Private archive state, separate from the memory index. One file per deployment. */
export class NotionStore {
  private readonly db: Database;
  private readonly key: Buffer;

  constructor(path: string, encryptionKey: string) {
    this.key = Buffer.from(encryptionKey, 'base64');
    if (this.key.length !== 32) throw new NotionError('invalid_encryption_key');
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS notion_state (
        namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(namespace, key)
      );
      CREATE TABLE IF NOT EXISTS notion_leases (
        key TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL
      );`);
  }

  get<T>(namespace: string, key: string): T | undefined {
    const row = this.db.query<{ value: string }, [string, string]>(
      'SELECT value FROM notion_state WHERE namespace=? AND key=?',
    ).get(namespace, key);
    return row ? JSON.parse(row.value) as T : undefined;
  }

  put(namespace: string, key: string, value: unknown): void {
    this.db.query('INSERT INTO notion_state VALUES (?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value')
      .run(namespace, key, JSON.stringify(value));
  }

  remove(namespace: string, key: string): void {
    this.db.query('DELETE FROM notion_state WHERE namespace=? AND key=?').run(namespace, key);
  }

  all<T>(namespace: string): T[] {
    return this.db.query<{ value: string }, [string]>(
      'SELECT value FROM notion_state WHERE namespace=? ORDER BY key',
    ).all(namespace).map((r) => JSON.parse(r.value) as T);
  }

  transaction<T>(action: () => T): T { return this.db.transaction(action).immediate(); }

  putSecret(key: string, value: unknown): void {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(key));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    this.put('secrets', key, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64'));
  }

  getSecret<T>(key: string): T | undefined {
    const encoded = this.get<string>('secrets', key);
    if (!encoded) return undefined;
    try {
      const data = Buffer.from(encoded, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(key));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString()) as T;
    } catch { throw new NotionError('credential_decryption_failed'); }
  }

  /** A crashed worker's writes remain uncertain; a new worker only reconciles them. */
  async exclusive<T>(key: string, action: (checkLease: () => void) => Promise<T>, now = Date.now): Promise<T> {
    const token = randomUUID();
    const duration = 300_000;
    const claimed = this.db.query(`INSERT INTO notion_leases VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET token=excluded.token, expires=excluded.expires
      WHERE notion_leases.expires < ?`).run(key, token, now() + duration, now());
    if (claimed.changes !== 1) throw new NotionError('busy', true);
    const check = () => {
      const renewed = this.db.query('UPDATE notion_leases SET expires=? WHERE key=? AND token=? AND expires>=?')
        .run(now() + duration, key, token, now());
      if (renewed.changes !== 1) throw new NotionError('lease_lost');
    };
    try { return await action(check); }
    finally { this.db.query('DELETE FROM notion_leases WHERE key=? AND token=?').run(key, token); }
  }

  close(): void { this.db.close(); }
}
