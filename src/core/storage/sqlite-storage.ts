import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  StorageAdapter,
  SessionData,
  TransactionData,
  PaymentOrder,
  GatewayUser,
  UserSessionEntry,
} from './storage.interface';

const nodeSqlite: any = (() => {
  try {
    const req = typeof require !== 'undefined' ? require : (globalThis as any).require;
    return req('node' + ':sqlite');
  } catch {
    return null;
  }
})();

export const DatabaseSync = nodeSqlite ? nodeSqlite.DatabaseSync : class MockDb {};

export interface SqliteStorageConfig {
  dbPath?: string;
  enableWal?: boolean;
  busyTimeout?: number;
  autoMigrateJson?: boolean;
  jsonBaseDir?: string;
}

export class SqliteStorageAdapter implements StorageAdapter {
  private db: any;
  private dbPath: string;

  constructor(config?: SqliteStorageConfig) {
    const baseDir = config?.jsonBaseDir || process.cwd();
    this.dbPath = config?.dbPath || path.join(baseDir, '.kaigobiz.db');

    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {}
    }
    this.initPragmas(config);
    this.initSchema();

    if (config?.autoMigrateJson !== false && this.dbPath !== ':memory:') {
      this.migrateJsonFiles(baseDir);
    }
  }

  private initPragmas(config?: SqliteStorageConfig) {
    const rawTimeout = Number(config?.busyTimeout ?? 5000);
    const busyTimeout = Number.isInteger(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 5000;
    this.db.exec(`PRAGMA busy_timeout = ${busyTimeout};`);

    if (this.dbPath !== ':memory:' && config?.enableWal !== false) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      } catch {}
    }
  }

  private initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL UNIQUE,
        active_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_users_api_key ON users(api_key);

      CREATE TABLE IF NOT EXISTS user_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        label TEXT,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);

      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_orders (
        payment_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        amount REAL NOT NULL,
        raw_amount REAL,
        unique_code INTEGER,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        paid_at TEXT,
        transaction_id TEXT,
        callback_url TEXT,
        return_url TEXT,
        callback_status TEXT,
        callback_retries INTEGER DEFAULT 0,
        last_callback_attempt TEXT,
        qris_string TEXT,
        qris_qr_url TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_order_amount
        ON payment_orders(amount) WHERE status = 'PENDING' AND unique_code IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_orders_status_expires
        ON payment_orders(status, expires_at);

      CREATE INDEX IF NOT EXISTS idx_orders_order_id_status
        ON payment_orders(order_id, status);

      CREATE INDEX IF NOT EXISTS idx_orders_created_at
        ON payment_orders(created_at);

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        amount REAL NOT NULL,
        description TEXT,
        timestamp TEXT NOT NULL,
        status TEXT NOT NULL,
        raw TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tx_timestamp
        ON transactions(timestamp);

      CREATE INDEX IF NOT EXISTS idx_tx_amount
        ON transactions(amount);
    `);

    try {
      this.db.exec('ALTER TABLE payment_orders ADD COLUMN return_url TEXT;');
    } catch {}

    try {
      this.db.exec(`
        DROP INDEX IF EXISTS idx_orders_paid_tx;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_paid_tx_unique
          ON payment_orders(transaction_id) WHERE status = 'PAID' AND transaction_id IS NOT NULL;
      `);
    } catch {}

    try {
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_order_id_unique
          ON payment_orders(order_id) WHERE status = 'PENDING';
      `);
    } catch {}
  }

  private migrateJsonFiles(baseDir: string) {
    try {
      const nowIso = new Date().toISOString();

      const sessionMigRow = this.db
        .prepare("SELECT value FROM app_config WHERE key = 'json_session_migrated'")
        .get() as { value: string } | undefined;
      if (!sessionMigRow) {
        const sessionFile = path.join(baseDir, '.kaigobiz-session.json');
        if (fs.existsSync(sessionFile)) {
          const count = this.db.prepare('SELECT COUNT(*) as count FROM session').get() as { count: number };
          if (count.count === 0) {
            const raw = fs.readFileSync(sessionFile, 'utf-8');
            const data = JSON.parse(raw);
            if (data && data.access_token) {
              this.db.prepare('INSERT OR REPLACE INTO session (id, data, updated_at) VALUES (1, ?, ?)').run(
                raw,
                data.updated_at || nowIso
              );
            }
          }
        }
        this.db
          .prepare("INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('json_session_migrated', '1', ?)")
          .run(nowIso);
      }

      const configMigRow = this.db
        .prepare("SELECT value FROM app_config WHERE key = 'json_config_migrated'")
        .get() as { value: string } | undefined;
      if (!configMigRow) {
        const configFile = path.join(baseDir, '.kaigobiz-config.json');
        if (fs.existsSync(configFile)) {
          try {
            const cfg = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
            if (cfg && typeof cfg === 'object') {
              const stmt = this.db.prepare('INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)');
              for (const k of ['staticQrisTemplate', 'webhookUrl', 'webhookSecret']) {
                if (cfg[k] !== undefined && cfg[k] !== null && String(cfg[k]).trim()) {
                  stmt.run(k, String(cfg[k]).trim(), nowIso);
                }
              }
            }
          } catch {}
        }
        this.db
          .prepare("INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('json_config_migrated', '1', ?)")
          .run(nowIso);
      }

      const ordersFile = path.join(baseDir, '.kaigobiz-orders.json');
      if (fs.existsSync(ordersFile)) {
        const count = this.db.prepare('SELECT COUNT(*) as count FROM payment_orders').get() as { count: number };
        if (count.count === 0) {
          const raw = fs.readFileSync(ordersFile, 'utf-8');
          const orders = JSON.parse(raw);
          if (Array.isArray(orders)) {
            for (const o of orders) {
              try {
                this.savePaymentOrderSync(o);
              } catch {}
            }
          }
        }
      }

      const txFile = path.join(baseDir, '.kaigobiz-tx.json');
      if (fs.existsSync(txFile)) {
        const count = this.db.prepare('SELECT COUNT(*) as count FROM transactions').get() as { count: number };
        if (count.count === 0) {
          const raw = fs.readFileSync(txFile, 'utf-8');
          const txs = JSON.parse(raw);
          if (Array.isArray(txs)) {
            for (const t of txs) {
              try {
                this.saveTransactionSync(t);
              } catch {}
            }
          }
        }
      }
    } catch {}
  }

  /* ======================== Legacy Single Session ======================== */

  async getSession(): Promise<SessionData | null> {
    try {
      const row = this.db.prepare('SELECT data FROM session WHERE id = 1').get() as { data: string } | undefined;
      if (!row || !row.data) return null;
      return JSON.parse(row.data);
    } catch {
      return null;
    }
  }

  async saveSession(session: SessionData): Promise<boolean> {
    try {
      const json = JSON.stringify(session);
      const updatedAt = session.updated_at || new Date().toISOString();
      this.db.prepare('INSERT OR REPLACE INTO session (id, data, updated_at) VALUES (1, ?, ?)').run(json, updatedAt);
      return true;
    } catch {
      return false;
    }
  }

  async clearSession(): Promise<boolean> {
    try {
      this.db.prepare('DELETE FROM session WHERE id = 1').run();
      this.db
        .prepare("INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('json_session_migrated', '1', ?)")
        .run(new Date().toISOString());
      return true;
    } catch {
      return false;
    }
  }

  /* ======================== Multi-User & Multi-Session ======================== */

  private rowToUser(r: any): GatewayUser {
    return {
      id: r.id,
      username: r.username,
      passwordHash: r.password_hash,
      apiKey: r.api_key,
      activeSessionId: r.active_session_id || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async createUser(user: GatewayUser): Promise<boolean> {
    try {
      this.db
        .prepare(
          `INSERT INTO users (id, username, password_hash, api_key, active_session_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          user.id,
          user.username.trim().toLowerCase(),
          user.passwordHash,
          user.apiKey,
          user.activeSessionId ?? null,
          user.createdAt,
          user.updatedAt
        );
      return true;
    } catch {
      return false;
    }
  }

  async getUserById(id: string): Promise<GatewayUser | null> {
    try {
      const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      return row ? this.rowToUser(row) : null;
    } catch {
      return null;
    }
  }

  async getUserByUsername(username: string): Promise<GatewayUser | null> {
    try {
      const row = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim().toLowerCase());
      return row ? this.rowToUser(row) : null;
    } catch {
      return null;
    }
  }

  async getUserByApiKey(apiKey: string): Promise<GatewayUser | null> {
    try {
      if (!apiKey || !apiKey.trim()) return null;
      const row = this.db.prepare('SELECT * FROM users WHERE api_key = ?').get(apiKey.trim());
      return row ? this.rowToUser(row) : null;
    } catch {
      return null;
    }
  }

  async listUsers(): Promise<GatewayUser[]> {
    try {
      const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
      return rows.map((r: any) => this.rowToUser(r));
    } catch {
      return [];
    }
  }

  async updateUser(
    id: string,
    patch: Partial<Pick<GatewayUser, 'passwordHash' | 'apiKey' | 'activeSessionId' | 'updatedAt'>>
  ): Promise<boolean> {
    try {
      const existing = await this.getUserById(id);
      if (!existing) return false;
      const nextPasswordHash = patch.passwordHash ?? existing.passwordHash;
      const nextApiKey = patch.apiKey ?? existing.apiKey;
      const nextActiveSessionId =
        patch.activeSessionId !== undefined ? patch.activeSessionId : existing.activeSessionId ?? null;
      const updatedAt = patch.updatedAt || new Date().toISOString();

      const res = this.db
        .prepare(
          'UPDATE users SET password_hash = ?, api_key = ?, active_session_id = ?, updated_at = ? WHERE id = ?'
        )
        .run(nextPasswordHash, nextApiKey, nextActiveSessionId, updatedAt, id);
      return Number(res?.changes || 0) >= 1;
    } catch {
      return false;
    }
  }

  async listUserSessions(userId: string): Promise<UserSessionEntry[]> {
    try {
      const user = await this.getUserById(userId);
      const activeId = user?.activeSessionId || null;
      const rows = this.db
        .prepare('SELECT * FROM user_sessions WHERE user_id = ? ORDER BY updated_at DESC')
        .all(userId) as any[];

      return rows.map((r) => {
        const parsed: SessionData = JSON.parse(r.data);
        return {
          id: r.id,
          userId: r.user_id,
          label: r.label || parsed.outlet_name || parsed.email || parsed.phone_number || r.id,
          isActive: r.id === activeId,
          session: { ...parsed, id: r.id, label: r.label || parsed.label || null },
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        };
      });
    } catch {
      return [];
    }
  }

  async getUserSession(userId: string, sessionId?: string): Promise<UserSessionEntry | null> {
    try {
      const user = await this.getUserById(userId);
      const targetId = sessionId || user?.activeSessionId || null;
      let row: any;
      if (targetId) {
        row = this.db
          .prepare('SELECT * FROM user_sessions WHERE user_id = ? AND id = ?')
          .get(userId, targetId);
      }
      if (!row && !sessionId) {
        row = this.db
          .prepare('SELECT * FROM user_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(userId);
      }
      if (!row) return null;

      const parsed: SessionData = JSON.parse(row.data);
      return {
        id: row.id,
        userId: row.user_id,
        label: row.label || parsed.outlet_name || parsed.email || parsed.phone_number || row.id,
        isActive: row.id === (user?.activeSessionId || row.id),
        session: { ...parsed, id: row.id, label: row.label || parsed.label || null },
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    } catch {
      return null;
    }
  }

  async saveUserSession(
    userId: string,
    session: SessionData,
    options?: { sessionId?: string; label?: string; setActive?: boolean }
  ): Promise<UserSessionEntry | null> {
    try {
      const nowIso = session.updated_at || new Date().toISOString();
      const existingList = await this.listUserSessions(userId);

      // Reuse matching merchant_id / email / phone if sessionId not explicitly provided
      const matchedExisting = !options?.sessionId
        ? existingList.find(
            (item) =>
              (session.merchant_id && item.session.merchant_id === session.merchant_id) ||
              (session.email && item.session.email === session.email) ||
              (session.phone_number && item.session.phone_number === session.phone_number)
          )
        : undefined;

      const id =
        options?.sessionId ||
        session.id ||
        matchedExisting?.id ||
        `ses_${crypto.randomBytes(8).toString('hex')}`;

      const label =
        options?.label ||
        session.label ||
        session.outlet_name ||
        session.email ||
        session.phone_number ||
        matchedExisting?.label ||
        id;

      const storedSession: SessionData = {
        ...session,
        id,
        label,
        updated_at: nowIso,
      };

      const createdAt = matchedExisting?.createdAt || nowIso;

      this.db
        .prepare(
          `INSERT INTO user_sessions (id, user_id, label, data, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             label = excluded.label,
             data = excluded.data,
             updated_at = excluded.updated_at`
        )
        .run(id, userId, label, JSON.stringify(storedSession), createdAt, nowIso);

      const user = await this.getUserById(userId);
      const shouldSetActive = options?.setActive !== false || !user?.activeSessionId;
      if (user && shouldSetActive) {
        await this.updateUser(userId, { activeSessionId: id, updatedAt: nowIso });
      }

      return {
        id,
        userId,
        label,
        isActive: shouldSetActive || user?.activeSessionId === id,
        session: storedSession,
        createdAt,
        updatedAt: nowIso,
      };
    } catch {
      return null;
    }
  }

  async setActiveUserSession(userId: string, sessionId: string): Promise<boolean> {
    try {
      const target = await this.getUserSession(userId, sessionId);
      if (!target) return false;
      return await this.updateUser(userId, {
        activeSessionId: sessionId,
        updatedAt: new Date().toISOString(),
      });
    } catch {
      return false;
    }
  }

  async deleteUserSession(userId: string, sessionId: string): Promise<boolean> {
    try {
      const res = this.db
        .prepare('DELETE FROM user_sessions WHERE user_id = ? AND id = ?')
        .run(userId, sessionId);
      if (Number(res?.changes || 0) === 0) return false;

      const user = await this.getUserById(userId);
      if (user && user.activeSessionId === sessionId) {
        const remaining = await this.listUserSessions(userId);
        const nextActiveId = remaining.length > 0 ? remaining[0].id : null;
        await this.updateUser(userId, {
          activeSessionId: nextActiveId,
          updatedAt: new Date().toISOString(),
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  /* ======================== Transactions & Orders ======================== */

  private saveTransactionSync(tx: TransactionData): boolean {
    const rawStr = tx.raw ? JSON.stringify(tx.raw) : null;
    this.db.prepare(`
      INSERT OR REPLACE INTO transactions (id, amount, description, timestamp, status, raw)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(tx.id, tx.amount, tx.description || null, tx.timestamp, tx.status, rawStr);
    return true;
  }

  async saveTransaction(tx: TransactionData): Promise<boolean> {
    try {
      return this.saveTransactionSync(tx);
    } catch {
      return false;
    }
  }

  async saveTransactions(txs: TransactionData[]): Promise<boolean> {
    if (!txs || txs.length === 0) return true;
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO transactions (id, amount, description, timestamp, status, raw)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const tx of txs) {
        const rawStr = tx.raw ? JSON.stringify(tx.raw) : null;
        stmt.run(tx.id, tx.amount, tx.description || null, tx.timestamp, tx.status, rawStr);
      }
      this.db.exec('COMMIT;');
      return true;
    } catch {
      try { this.db.exec('ROLLBACK;'); } catch {}
      return false;
    }
  }

  async getTransactions(): Promise<TransactionData[]> {
    try {
      const rows = this.db.prepare(`
        SELECT id, amount, description, timestamp, status, raw
        FROM transactions
        ORDER BY timestamp DESC
      `).all() as any[];

      return rows.map((r) => ({
        id: r.id,
        amount: Number(r.amount),
        description: r.description || undefined,
        timestamp: r.timestamp,
        status: r.status,
        raw: r.raw ? JSON.parse(r.raw) : undefined,
      }));
    } catch {
      return [];
    }
  }

  private rowToPaymentOrder(r: any): PaymentOrder {
    return {
      paymentId: r.payment_id,
      orderId: r.order_id,
      amount: Number(r.amount),
      rawAmount: r.raw_amount !== null && r.raw_amount !== undefined ? Number(r.raw_amount) : undefined,
      uniqueCode: r.unique_code !== null && r.unique_code !== undefined ? Number(r.unique_code) : undefined,
      status: r.status,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      paidAt: r.paid_at || undefined,
      transactionId: r.transaction_id || undefined,
      callbackUrl: r.callback_url || undefined,
      returnUrl: r.return_url || undefined,
      callbackStatus: r.callback_status || undefined,
      callbackRetries: r.callback_retries !== null && r.callback_retries !== undefined ? Number(r.callback_retries) : 0,
      lastCallbackAttempt: r.last_callback_attempt || undefined,
      qrisString: r.qris_string || '',
      qrisQrUrl: r.qris_qr_url || undefined,
    };
  }

  private savePaymentOrderSync(order: PaymentOrder): boolean {
    this.db.prepare(`
      INSERT INTO payment_orders (
        payment_id, order_id, amount, raw_amount, unique_code, status,
        created_at, expires_at, paid_at, transaction_id, callback_url, return_url,
        callback_status, callback_retries, last_callback_attempt, qris_string, qris_qr_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(payment_id) DO UPDATE SET
        order_id = excluded.order_id,
        amount = excluded.amount,
        raw_amount = excluded.raw_amount,
        unique_code = excluded.unique_code,
        status = excluded.status,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at,
        paid_at = excluded.paid_at,
        transaction_id = excluded.transaction_id,
        callback_url = excluded.callback_url,
        return_url = excluded.return_url,
        callback_status = excluded.callback_status,
        callback_retries = excluded.callback_retries,
        last_callback_attempt = excluded.last_callback_attempt,
        qris_string = excluded.qris_string,
        qris_qr_url = excluded.qris_qr_url
    `).run(
      order.paymentId,
      order.orderId,
      order.amount,
      order.rawAmount ?? null,
      order.uniqueCode ?? null,
      order.status,
      order.createdAt,
      order.expiresAt,
      order.paidAt ?? null,
      order.transactionId ?? null,
      order.callbackUrl ?? null,
      order.returnUrl ?? null,
      order.callbackStatus ?? null,
      order.callbackRetries ?? 0,
      order.lastCallbackAttempt ?? null,
      order.qrisString ?? null,
      order.qrisQrUrl ?? null
    );
    return true;
  }

  async savePaymentOrder(order: PaymentOrder): Promise<boolean> {
    try {
      return this.savePaymentOrderSync(order);
    } catch (err: any) {
      if (err.message && err.message.includes('UNIQUE constraint failed')) {
        throw err;
      }
      return false;
    }
  }

  async getPaymentOrder(paymentId: string): Promise<PaymentOrder | null> {
    try {
      const row = this.db.prepare('SELECT * FROM payment_orders WHERE payment_id = ?').get(paymentId);
      if (!row) return null;
      return this.rowToPaymentOrder(row);
    } catch {
      return null;
    }
  }

  async getAllPaymentOrders(): Promise<PaymentOrder[]> {
    try {
      const rows = this.db.prepare('SELECT * FROM payment_orders ORDER BY created_at DESC').all();
      return rows.map((r: any) => this.rowToPaymentOrder(r));
    } catch {
      return [];
    }
  }

  async getActivePendingOrder(orderId: string): Promise<PaymentOrder | null> {
    try {
      const row = this.db
        .prepare(
          "SELECT * FROM payment_orders WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY created_at DESC LIMIT 1"
        )
        .get(orderId, new Date().toISOString());
      if (!row) return null;
      return this.rowToPaymentOrder(row);
    } catch {
      return null;
    }
  }

  async getActivePendingAmounts(): Promise<Set<number>> {
    try {
      const rows = this.db
        .prepare("SELECT amount FROM payment_orders WHERE status = 'PENDING' AND expires_at > ?")
        .all(new Date().toISOString()) as Array<{ amount: number }>;
      const set = new Set<number>();
      for (const r of rows) {
        set.add(Number(r.amount));
      }
      return set;
    } catch {
      return new Set<number>();
    }
  }

  async getUsedTransactionIds(): Promise<Set<string>> {
    try {
      const rows = this.db
        .prepare("SELECT transaction_id FROM payment_orders WHERE status = 'PAID' AND transaction_id IS NOT NULL")
        .all() as Array<{ transaction_id: string }>;
      const set = new Set<string>();
      for (const r of rows) {
        if (r.transaction_id) {
          set.add(r.transaction_id);
        }
      }
      return set;
    } catch {
      return new Set<string>();
    }
  }

  async getPendingOrders(): Promise<PaymentOrder[]> {
    try {
      const rows = this.db
        .prepare("SELECT * FROM payment_orders WHERE status = 'PENDING' ORDER BY created_at ASC")
        .all();
      return rows.map((r: any) => this.rowToPaymentOrder(r));
    } catch {
      return [];
    }
  }

  async getFailedCallbackOrders(maxRetries: number = 5, retryCooldownMs: number = 30000): Promise<PaymentOrder[]> {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM payment_orders WHERE status = 'PAID' AND callback_status = 'FAILED' AND (callback_retries IS NULL OR callback_retries < ?)"
        )
        .all(maxRetries);
      const now = Date.now();
      return rows
        .map((r: any) => this.rowToPaymentOrder(r))
        .filter(
          (o: PaymentOrder) =>
            !o.lastCallbackAttempt || now - new Date(o.lastCallbackAttempt).getTime() >= retryCooldownMs
        );
    } catch {
      return [];
    }
  }

  async markOrderPaidIfPending(paymentId: string, transactionId: string, paidAt: string): Promise<boolean> {
    try {
      const res = this.db
        .prepare(
          "UPDATE payment_orders SET status = 'PAID', paid_at = ?, transaction_id = ?, callback_retries = 0, last_callback_attempt = ? WHERE payment_id = ? AND status = 'PENDING'"
        )
        .run(paidAt, transactionId, paidAt, paymentId);
      return Number(res?.changes || 0) === 1;
    } catch {
      return false;
    }
  }

  async updateOrderCallbackStatus(
    paymentId: string,
    status: 'SUCCESS' | 'FAILED',
    lastAttempt: string,
    incrementRetries: boolean = false
  ): Promise<boolean> {
    try {
      const sql = incrementRetries
        ? "UPDATE payment_orders SET callback_status = ?, last_callback_attempt = ?, callback_retries = COALESCE(callback_retries, 0) + 1 WHERE payment_id = ? AND (callback_status IS NULL OR callback_status != 'SUCCESS')"
        : "UPDATE payment_orders SET callback_status = ?, last_callback_attempt = ? WHERE payment_id = ? AND (callback_status IS NULL OR callback_status != 'SUCCESS')";
      const res = this.db.prepare(sql).run(status, lastAttempt, paymentId);
      return Number(res?.changes || 0) >= 1;
    } catch {
      return false;
    }
  }

  async expireStalePendingOrders(nowIso?: string): Promise<number> {
    try {
      const cutoff = nowIso || new Date().toISOString();
      const res = this.db
        .prepare("UPDATE payment_orders SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= ?")
        .run(cutoff);
      return Number(res?.changes || 0);
    } catch {
      return 0;
    }
  }

  async getRecentTransactions(sinceIso: string, limit: number = 500): Promise<TransactionData[]> {
    try {
      const safeLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
      const rows = this.db
        .prepare(
          'SELECT id, amount, description, timestamp, status, raw FROM transactions WHERE timestamp >= ? ORDER BY timestamp DESC LIMIT ?'
        )
        .all(sinceIso, safeLimit) as any[];
      return rows.map((r) => ({
        id: r.id,
        amount: Number(r.amount),
        description: r.description || undefined,
        timestamp: r.timestamp,
        status: r.status,
        raw: r.raw ? JSON.parse(r.raw) : undefined,
      }));
    } catch {
      return [];
    }
  }

  async getConfig(): Promise<Record<string, any>> {
    try {
      const rows = this.db
        .prepare('SELECT key, value FROM app_config')
        .all() as Array<{ key: string; value: string | null }>;
      const cfg: Record<string, any> = {};
      for (const r of rows) {
        if (r.value !== null && r.value !== undefined) {
          cfg[r.key] = r.value;
        }
      }
      return cfg;
    } catch {
      return {};
    }
  }

  async setConfig(patch: Record<string, any>): Promise<boolean> {
    try {
      const nowIso = new Date().toISOString();
      this.db.exec('BEGIN IMMEDIATE;');
      const upsertStmt = this.db.prepare('INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)');
      const delStmt = this.db.prepare('DELETE FROM app_config WHERE key = ?');
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || String(v).trim() === '') {
          delStmt.run(k);
        } else {
          upsertStmt.run(k, String(v).trim(), nowIso);
        }
      }
      this.db.exec('COMMIT;');
      return true;
    } catch {
      try { this.db.exec('ROLLBACK;'); } catch {}
      return false;
    }
  }

  async backup(targetPath: string): Promise<boolean> {
    try {
      const dir = path.dirname(targetPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      this.db.prepare('VACUUM INTO ?').run(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    this.db.close();
  }
}
