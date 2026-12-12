import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Adapter, AdapterPayload } from 'oidc-provider';
import { errors } from 'oidc-provider';

export type Credentials = { origin: string; userId: string; token: string };
export type Connection = Credentials & { allowWrite: boolean };
export type VerifiedCredentials = Credentials & { name: string; email: string };

type Pending = VerifiedCredentials & { binding: string };
const now = () => Math.floor(Date.now() / 1000);
const digest = (value: string | undefined) => value === undefined ? null : createHash('sha256').update(value).digest('hex');

export class Storage {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly key: Buffer) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 3000 });
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS authorization (
        model TEXT NOT NULL, id TEXT NOT NULL, payload BLOB NOT NULL,
        expires INTEGER, grant_id TEXT, uid TEXT, user_code TEXT, consumed INTEGER,
        PRIMARY KEY (model, id)
      );
      CREATE INDEX IF NOT EXISTS authorization_grant ON authorization(model, grant_id);
      CREATE INDEX IF NOT EXISTS authorization_uid ON authorization(model, uid);
      CREATE INDEX IF NOT EXISTS authorization_user_code ON authorization(model, user_code);
      CREATE INDEX IF NOT EXISTS authorization_expires ON authorization(expires);
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY, origin TEXT NOT NULL, user_id TEXT NOT NULL,
        token BLOB NOT NULL, allow_write INTEGER NOT NULL, grant_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS connections_account ON connections(origin, user_id);
      CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, payload BLOB NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS completed_interactions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (id TEXT PRIMARY KEY, payload BLOB NOT NULL);
    `);
  }

  private seal(value: unknown, label: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(label));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  }

  private open<T>(value: Uint8Array, label: string): T {
    const decipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
    decipher.setAAD(Buffer.from(label));
    decipher.setAuthTag(value.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8')) as T;
  }

  async getSigningKeys<T>(generate: () => Promise<T>): Promise<T> {
    const read = this.db.prepare("SELECT payload FROM secrets WHERE id = 'oidc-keys'");
    const saved = read.get();
    if (saved) return this.open<T>(saved.payload as Uint8Array, 'oidc-keys');
    const keys = await generate();
    this.db.prepare("INSERT OR IGNORE INTO secrets VALUES ('oidc-keys', ?)").run(this.seal(keys, 'oidc-keys'));
    return this.open<T>(read.get()!.payload as Uint8Array, 'oidc-keys');
  }

  adapter(model: string): Adapter {
    const read = (column: 'id' | 'uid' | 'user_code', value: string): AdapterPayload | undefined => {
      const row = this.db.prepare(`SELECT id, payload, consumed FROM authorization
        WHERE model = ? AND ${column} = ? AND (expires IS NULL OR expires > ?)`).get(model, digest(value), now());
      if (!row) return undefined;
      const payload = this.open<AdapterPayload>(row.payload as Uint8Array, `${model}:${row.id}`);
      if (row.consumed !== null) payload.consumed = row.consumed;
      return payload;
    };
    return {
      upsert: async (id, payload, expiresIn) => {
        const key = digest(id)!;
        this.db.prepare(`INSERT INTO authorization(model, id, payload, expires, grant_id, uid, user_code)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(model, id) DO UPDATE SET payload = excluded.payload, expires = excluded.expires,
          grant_id = excluded.grant_id, uid = excluded.uid, user_code = excluded.user_code`)
          .run(model, key, this.seal(payload, `${model}:${key}`), expiresIn === undefined ? null : now() + expiresIn,
            digest(payload.grantId), digest(payload.uid), digest(payload.userCode));
      },
      find: async id => read('id', id),
      findByUid: async uid => read('uid', uid),
      findByUserCode: async code => read('user_code', code),
      consume: async id => {
        const { changes } = this.db.prepare('UPDATE authorization SET consumed = ? WHERE model = ? AND id = ? AND consumed IS NULL')
          .run(now(), model, digest(id));
        if (changes !== 1) throw new errors.InvalidGrant('The credential was already consumed');
      },
      destroy: async id => { this.db.prepare('DELETE FROM authorization WHERE model = ? AND id = ?').run(model, digest(id)); },
      revokeByGrantId: async id => { this.db.prepare('DELETE FROM authorization WHERE model = ? AND grant_id = ?').run(model, digest(id)); },
    };
  }

  savePending(credential: VerifiedCredentials, binding: string): string {
    const ticket = randomBytes(32).toString('hex');
    const id = digest(ticket)!;
    this.db.prepare('INSERT INTO pending VALUES (?, ?, ?)').run(id, this.seal({ ...credential, binding }, `pending:${id}`), now() + 300);
    return ticket;
  }

  takePending(ticket: string, binding: string): Pending | undefined {
    const id = digest(ticket)!;
    const row = this.db.prepare('SELECT payload FROM pending WHERE id = ? AND expires > ?').get(id, now());
    if (!row) return undefined;
    const pending = this.open<Pending>(row.payload as Uint8Array, `pending:${id}`);
    if (pending.binding !== binding) return undefined;
    const result = this.db.prepare('DELETE FROM pending WHERE id = ?').run(id);
    return result.changes === 1 ? pending : undefined;
  }

  createConnection(id: string, credentials: Credentials, allowWrite: boolean, grantId: string): void {
    this.db.prepare('INSERT INTO connections VALUES (?, ?, ?, ?, ?, ?)').run(id, credentials.origin, credentials.userId,
      this.seal(credentials.token, `connection:${id}:${credentials.origin}:${credentials.userId}`), Number(allowWrite), digest(grantId));
  }

  claimInteraction(uid: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO completed_interactions VALUES (?, ?)')
      .run(digest(uid), now() + 600).changes === 1;
  }

  getConnection(id: string): Connection | undefined {
    const row = this.db.prepare(`SELECT origin, user_id, token, allow_write FROM connections
      WHERE id = ? AND EXISTS (SELECT 1 FROM authorization
        WHERE model = 'Grant' AND authorization.id = connections.grant_id AND expires > ?)`).get(id, now());
    if (!row) return undefined;
    const origin = row.origin as string;
    const userId = row.user_id as string;
    return { origin, userId, token: this.open<string>(row.token as Uint8Array, `connection:${id}:${origin}:${userId}`), allowWrite: row.allow_write === 1 };
  }

  newConnectionId(): string {
    return randomUUID();
  }

  changeConnections(credentials: Credentials, action: 'replace' | 'disconnect'): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare('SELECT id, grant_id FROM connections WHERE origin = ? AND user_id = ?').all(credentials.origin, credentials.userId);
      if (action === 'replace') {
        const update = this.db.prepare('UPDATE connections SET token = ? WHERE id = ?');
        for (const row of rows) {
          update.run(this.seal(credentials.token, `connection:${row.id}:${credentials.origin}:${credentials.userId}`), row.id!);
        }
      } else {
        const revoke = this.db.prepare('DELETE FROM authorization WHERE grant_id = ? OR (model = \'Grant\' AND id = ?)');
        for (const row of rows) revoke.run(row.grant_id!, row.grant_id!);
        this.db.prepare('DELETE FROM connections WHERE origin = ? AND user_id = ?').run(credentials.origin, credentials.userId);
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  forgetGrant(grantId: string): void {
    this.db.prepare('DELETE FROM connections WHERE grant_id = ?').run(digest(grantId));
  }

  prune(): void {
    this.db.prepare('DELETE FROM pending WHERE expires <= ?').run(now());
    this.db.prepare('DELETE FROM completed_interactions WHERE expires <= ?').run(now());
    this.db.prepare('DELETE FROM authorization WHERE expires <= ?').run(now());
    this.db.exec("DELETE FROM connections WHERE NOT EXISTS (SELECT 1 FROM authorization WHERE model = 'Grant' AND id = connections.grant_id)");
  }

  close(): void {
    this.db.close();
  }
}
