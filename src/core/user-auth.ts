import crypto from 'crypto';
import { GatewayUser, StorageAdapter } from './storage/storage.interface';

export function hashUserPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyUserPassword(password: string, storedHash: string): boolean {
  const [salt, key] = (storedHash || '').split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

export function generateUserApiKey(): string {
  return `kgb_${crypto.randomBytes(24).toString('hex')}`;
}

export async function registerGatewayUser(
  storage: StorageAdapter,
  username: string,
  password: string
): Promise<{ ok: true; user: GatewayUser } | { ok: false; error: string }> {
  const cleanUser = username.trim().toLowerCase();
  if (cleanUser.length < 3) {
    return { ok: false, error: 'Username minimal 3 karakter' };
  }
  if (!password || password.length < 6) {
    return { ok: false, error: 'Password minimal 6 karakter' };
  }
  if (!storage.getUserByUsername || !storage.createUser) {
    return { ok: false, error: 'Storage adapter tidak mendukung multi-user' };
  }

  const existing = await storage.getUserByUsername(cleanUser);
  if (existing) {
    return { ok: false, error: 'Username sudah terdaftar' };
  }

  const nowIso = new Date().toISOString();
  const user: GatewayUser = {
    id: `usr_${crypto.randomBytes(8).toString('hex')}`,
    username: cleanUser,
    passwordHash: hashUserPassword(password),
    apiKey: generateUserApiKey(),
    activeSessionId: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const created = await storage.createUser(user);
  if (!created) {
    return { ok: false, error: 'Gagal membuat akun user' };
  }
  return { ok: true, user };
}

export async function authenticateGatewayUser(
  storage: StorageAdapter,
  username: string,
  password: string
): Promise<GatewayUser | null> {
  if (!storage.getUserByUsername) return null;
  const user = await storage.getUserByUsername(username);
  if (!user) return null;
  if (!verifyUserPassword(password, user.passwordHash)) return null;
  return user;
}

export async function rotateUserApiKey(storage: StorageAdapter, userId: string): Promise<string | null> {
  if (!storage.updateUser) return null;
  const newKey = generateUserApiKey();
  const ok = await storage.updateUser(userId, {
    apiKey: newKey,
    updatedAt: new Date().toISOString(),
  });
  return ok ? newKey : null;
}

/**
 * Membungkus StorageAdapter agar getSession/saveSession/clearSession
 * otomatis terisolasi ke userId & sessionId yang sedang aktif.
 */
export function createUserScopedStorage(
  baseStorage: StorageAdapter,
  userId: string,
  sessionId?: string
): StorageAdapter {
  return new Proxy(baseStorage, {
    get(target, prop, receiver) {
      if (prop === 'getSession') {
        return async () => {
          if (target.getUserSession) {
            const entry = await target.getUserSession(userId, sessionId);
            return entry?.session || null;
          }
          return await target.getSession();
        };
      }
      if (prop === 'saveSession') {
        return async (session: any) => {
          if (target.saveUserSession) {
            const saved = await target.saveUserSession(userId, session, {
              sessionId: sessionId || session?.id,
            });
            return Boolean(saved);
          }
          return await target.saveSession(session);
        };
      }
      if (prop === 'clearSession') {
        return async () => {
          if (target.getUserSession && target.deleteUserSession) {
            const entry = await target.getUserSession(userId, sessionId);
            if (!entry) return true;
            return await target.deleteUserSession(userId, entry.id);
          }
          return target.clearSession ? await target.clearSession() : true;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}
