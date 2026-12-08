import { Hono } from 'hono';
import { getSessionManager } from '../../core/session-manager';
import { GoBizClient, formatGoBizPhone } from '../../core/gobiz-client';
import { setInteractiveLoginActive } from '../../core/browser-refresh';
import { checkOtpRequestAllowed, recordOtpRequest } from '../../core/otp-guard';
import { getStorage } from '../../core/storage';
import { GatewayUser, SessionData } from '../../core/storage/storage.interface';
import {
  authenticateGatewayUser,
  registerGatewayUser,
  rotateUserApiKey,
} from '../../core/user-auth';
import { ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import os from 'os';

const auth = new Hono();
const storage = getStorage();
const client = new GoBizClient();

const WORKER_SCRIPT = path.join(process.cwd(), 'camoufox_gobiz_worker.py');
const REQUEST_OTP_TIMEOUT_MS = 60_000;
const VERIFY_OTP_TIMEOUT_MS = 45_000;

interface WorkerSlot {
  worker: ChildProcess | null;
  stateFile: string | null;
  commandFile: string | null;
  pendingDeviceId: string | null;
  busy: boolean;
}

const workerSlots = new Map<string, WorkerSlot>();

function getWorkerSlot(slotKey: string): WorkerSlot {
  let slot = workerSlots.get(slotKey);
  if (!slot) {
    slot = {
      worker: null,
      stateFile: null,
      commandFile: null,
      pendingDeviceId: null,
      busy: false,
    };
    workerSlots.set(slotKey, slot);
  }
  return slot;
}

function cleanupIpcFiles(slot: WorkerSlot) {
  for (const file of [slot.stateFile, slot.commandFile]) {
    if (file && fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
  }
  slot.stateFile = null;
  slot.commandFile = null;
}

function cleanupProfileLocks(profileDir: string) {
  if (!fs.existsSync(profileDir)) return;
  const lockNames = ['.parentlock', 'parent.lock', 'lock', 'SingletonLock', 'SingletonCookie', 'SingletonSocket'];
  for (const name of lockNames) {
    const target = path.join(profileDir, name);
    if (fs.existsSync(target)) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {}
    }
  }
}

function terminateActiveWorker(slotKey: string) {
  const slot = getWorkerSlot(slotKey);
  if (slot.worker) {
    const proc = slot.worker;
    slot.worker = null;
    try {
      proc.kill('SIGTERM');
    } catch {}
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGKILL');
      } catch {}
    }, 500).unref?.();
  }
  slot.busy = false;
  const anyBusy = Array.from(workerSlots.values()).some((s) => s.busy);
  setInteractiveLoginActive(anyBusy);
  cleanupIpcFiles(slot);
}

export function sanitizeSession(session: SessionData | null) {
  if (!session) return null;
  return {
    id: session.id,
    label: session.label,
    phone_number: session.phone_number,
    email: (session as any).email,
    outlet_name: session.outlet_name,
    owner_name: session.owner_name,
    merchant_id: session.merchant_id,
    outlet_address: session.outlet_address,
    kyc_status: session.kyc_status,
    features: session.features,
    expires_at: session.expires_at,
    updated_at: session.updated_at,
  };
}

function extractApiKeyFromRequest(c: any): string {
  const headerKey = c.req.header('X-API-Key')?.trim();
  if (headerKey) return headerKey;
  const authHeader = c.req.header('Authorization')?.trim() || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

async function resolveRequestContext(c: any): Promise<{
  user: GatewayUser | null;
  sessionId?: string;
  slotKey: string;
}> {
  const ctxUser = c.get?.('currentUser') as GatewayUser | undefined;
  let user: GatewayUser | null = ctxUser || null;

  if (!user) {
    const apiKey = extractApiKeyFromRequest(c);
    if (apiKey && storage.getUserByApiKey) {
      user = await storage.getUserByApiKey(apiKey);
    }
  }

  const requestedSessionId =
    c.req.header('X-Session-Id')?.trim() ||
    c.req.query('sessionId')?.trim() ||
    undefined;

  const sessionId = requestedSessionId || user?.activeSessionId || undefined;
  const slotKey = user ? `user:${user.id}` : 'global';
  return { user, sessionId, slotKey };
}

function getScopedManager(user: GatewayUser | null, sessionId?: string) {
  return getSessionManager(storage, user ? { userId: user.id, sessionId } : undefined);
}

async function persistSessionForContext(
  user: GatewayUser | null,
  sessionData: SessionData,
  options?: { sessionId?: string; label?: string; setActive?: boolean }
): Promise<SessionData> {
  if (user && storage.saveUserSession) {
    const entry = await storage.saveUserSession(user.id, sessionData, {
      sessionId: options?.sessionId || sessionData.id,
      label: options?.label,
      setActive: options?.setActive ?? true,
    });
    if (entry) {
      const mgr = getScopedManager(user, entry.id);
      await mgr.saveSession(entry.session);
      return entry.session;
    }
  }
  const mgr = getScopedManager(null);
  await mgr.saveSession(sessionData);
  return sessionData;
}

/* ==========================================================================
   User Registration, Login & API Key Endpoints
   ========================================================================== */

auth.post('/user/register', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const username = String(body?.username || '').trim();
  const password = String(body?.password || '');

  const result = await registerGatewayUser(storage, username, password);
  if (!result.ok) {
    return c.json({ success: false, error: result.error }, 400);
  }

  return c.json({
    success: true,
    user: {
      id: result.user.id,
      username: result.user.username,
      activeSessionId: result.user.activeSessionId,
      createdAt: result.user.createdAt,
    },
    apiKey: result.user.apiKey,
    message: 'Akun berhasil dibuat. Simpan API Key Anda untuk akses dashboard dan integrasi API.',
  });
});

auth.post('/user/login', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const username = String(body?.username || '').trim();
  const password = String(body?.password || '');
  if (!username || !password) {
    return c.json({ success: false, error: 'Username dan password wajib diisi' }, 400);
  }

  const user = await authenticateGatewayUser(storage, username, password);
  if (!user) {
    return c.json({ success: false, error: 'Username atau password salah' }, 401);
  }

  return c.json({
    success: true,
    user: {
      id: user.id,
      username: user.username,
      activeSessionId: user.activeSessionId,
      createdAt: user.createdAt,
    },
    apiKey: user.apiKey,
    message: `Selamat datang kembali, ${user.username}!`,
  });
});

auth.get('/user/me', async (c) => {
  const { user } = await resolveRequestContext(c);
  if (!user) {
    return c.json({ authenticatedUser: false, mode: 'global' });
  }
  return c.json({
    authenticatedUser: true,
    mode: 'user',
    user: {
      id: user.id,
      username: user.username,
      activeSessionId: user.activeSessionId,
      apiKey: user.apiKey,
      createdAt: user.createdAt,
    },
  });
});

auth.post('/user/rotate-key', async (c) => {
  const { user } = await resolveRequestContext(c);
  if (!user) {
    return c.json({ error: 'Endpoint ini memerlukan login akun user.' }, 401);
  }
  const newKey = await rotateUserApiKey(storage, user.id);
  if (!newKey) {
    return c.json({ error: 'Gagal memperbarui API key user.' }, 500);
  }
  return c.json({
    success: true,
    apiKey: newKey,
    message: 'API Key baru berhasil dibuat. API Key lama sudah tidak berlaku.',
  });
});

/* ==========================================================================
   Multi-Session Management Endpoints
   ========================================================================== */

auth.get('/sessions', async (c) => {
  const { user } = await resolveRequestContext(c);
  if (!user || !storage.listUserSessions) {
    const single = await getScopedManager(null).getSession();
    return c.json({
      multiSession: false,
      activeSessionId: single?.id || 'default',
      sessions: single
        ? [
            {
              id: single.id || 'default',
              label: single.outlet_name || single.email || single.phone_number || 'Default Session',
              isActive: true,
              session: sanitizeSession(single),
            },
          ]
        : [],
    });
  }

  const entries = await storage.listUserSessions(user.id);
  const items = await Promise.all(
    entries.map(async (entry) => {
      const mgr = getScopedManager(user, entry.id);
      const isHardExpired = mgr.isHardExpired(entry.session);
      const connected = !isHardExpired && !mgr.needsRelogin;
      return {
        id: entry.id,
        label: entry.label,
        isActive: entry.isActive,
        connected,
        needs_relogin: mgr.needsRelogin,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        session: sanitizeSession(entry.session),
      };
    })
  );

  return c.json({
    multiSession: true,
    activeSessionId: user.activeSessionId || items[0]?.id || null,
    sessions: items,
  });
});

auth.post('/sessions/switch', async (c) => {
  const { user } = await resolveRequestContext(c);
  if (!user || !storage.setActiveUserSession) {
    return c.json({ error: 'Multi-session memerlukan akun user yang login.' }, 400);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const sessionId = String(body?.sessionId || '').trim();
  if (!sessionId) {
    return c.json({ error: 'sessionId wajib diisi' }, 400);
  }

  const ok = await storage.setActiveUserSession(user.id, sessionId);
  if (!ok) {
    return c.json({ error: 'Sesi tidak ditemukan' }, 404);
  }

  return c.json({
    success: true,
    activeSessionId: sessionId,
    message: 'Sesi aktif berhasil diganti.',
  });
});

auth.delete('/sessions/:sessionId', async (c) => {
  const { user } = await resolveRequestContext(c);
  const sessionId = c.req.param('sessionId');
  if (!user || !storage.deleteUserSession) {
    return c.json({ error: 'Multi-session memerlukan akun user yang login.' }, 400);
  }

  const mgr = getScopedManager(user, sessionId);
  await mgr.clearSession();
  const ok = await storage.deleteUserSession(user.id, sessionId);
  if (!ok) {
    return c.json({ error: 'Sesi tidak ditemukan' }, 404);
  }

  return c.json({
    success: true,
    message: 'Sesi berhasil dihapus.',
  });
});

/* ==========================================================================
   Active GoBiz Session Status, Refresh, Profile & Logout
   ========================================================================== */

auth.get('/status', async (c) => {
  const { user, sessionId } = await resolveRequestContext(c);
  const manager = getScopedManager(user, sessionId);

  let session = await manager.refreshIfNeeded();
  if (!session) {
    session = await manager.getSession();
  }
  const isHardExpired = manager.isHardExpired(session);
  const connected = !!session && !isHardExpired && !manager.needsRelogin;

  if (connected && session) {
    if (!session.merchant_id || !session.outlet_name || !session.owner_name) {
      try {
        const profile = await client.fetchUserProfile(session);
        if (profile) {
          session.merchant_id = profile.merchant_id || session.merchant_id;
          session.outlet_name = profile.outlet_name || session.outlet_name;
          session.owner_name = profile.owner_name || session.owner_name;
          session.phone_number = profile.phone_number || session.phone_number;
          session.outlet_address = profile.outlet_address || session.outlet_address;
          session.kyc_status = profile.kyc_status || session.kyc_status;
          session.features = profile.features || session.features;
          session.updated_at = new Date().toISOString();
          await persistSessionForContext(user, session, { sessionId: session.id || sessionId });
        }
      } catch {}
    }
  }

  const health = await manager.getAuthHealth();
  const sessions = user && storage.listUserSessions ? await storage.listUserSessions(user.id) : [];

  return c.json({
    connected,
    needs_relogin: manager.needsRelogin,
    user: user ? { id: user.id, username: user.username, activeSessionId: user.activeSessionId } : null,
    sessionCount: sessions.length,
    session: sanitizeSession(session),
    health,
  });
});

auth.post('/refresh', async (c) => {
  const { user, sessionId } = await resolveRequestContext(c);
  const manager = getScopedManager(user, sessionId);

  const existing = await manager.getSession();
  if (!existing) {
    return c.json({ error: 'Belum ada sesi GoBiz tersimpan. Silakan login terlebih dahulu.' }, 404);
  }

  const refreshed = await manager.refreshIfNeeded(true);
  const health = await manager.getAuthHealth();

  if (manager.needsRelogin) {
    return c.json(
      {
        error: 'Token sesi sudah tidak valid atau dicabut oleh GoBiz. Silakan login ulang.',
        code: 'RELOGIN_REQUIRED',
        health,
      },
      401
    );
  }

  const now = Date.now();
  if (health.rate_limited_until && health.rate_limited_until > now && !refreshed) {
    const retryAfterSeconds = Math.max(1, Math.ceil((health.rate_limited_until - now) / 1000));
    return c.json(
      {
        error: `Pembaruan token sedang dalam jeda anti-ban (${retryAfterSeconds} detik lagi).`,
        code: 'RATE_LIMITED',
        retryAfterSeconds,
        health,
      },
      429
    );
  }

  if (health.backoff_until && health.backoff_until > now && (!refreshed || manager.isHardExpired(refreshed))) {
    const retryAfterSeconds = Math.max(1, Math.ceil((health.backoff_until - now) / 1000));
    return c.json(
      {
        error: `Pembaruan token tertunda sementara, coba lagi dalam ${retryAfterSeconds} detik.`,
        code: 'BACKOFF_ACTIVE',
        retryAfterSeconds,
        health,
      },
      503
    );
  }

  const activeSession = refreshed || existing;
  return c.json({
    success: true,
    session: sanitizeSession(activeSession),
    health,
  });
});

auth.post('/refresh-profile', async (c) => {
  const { user, sessionId } = await resolveRequestContext(c);
  const manager = getScopedManager(user, sessionId);

  const session = (await manager.refreshIfNeeded()) || (await manager.getSession());
  if (!session || manager.isHardExpired(session) || manager.needsRelogin) {
    return c.json({ error: 'Sesi GoBiz tidak aktif' }, 401);
  }

  try {
    const profile = await client.fetchUserProfile(session);
    if (!profile) {
      return c.json({ error: 'Gagal mengambil data profil dari server GoBiz' }, 502);
    }

    session.merchant_id = profile.merchant_id || session.merchant_id;
    session.outlet_name = profile.outlet_name || session.outlet_name;
    session.owner_name = profile.owner_name || session.owner_name;
    session.phone_number = profile.phone_number || session.phone_number;
    session.outlet_address = profile.outlet_address || session.outlet_address;
    session.kyc_status = profile.kyc_status || session.kyc_status;
    session.features = profile.features || session.features;
    session.updated_at = new Date().toISOString();
    await persistSessionForContext(user, session, { sessionId: session.id || sessionId });

    return c.json({
      success: true,
      message: 'Profil merchant berhasil disinkronkan langsung dari GoBiz',
      session: sanitizeSession(session),
    });
  } catch (err: any) {
    return c.json({ error: 'Gagal menyinkronkan profil: ' + (err.message || 'Error') }, 500);
  }
});

auth.post('/logout', async (c) => {
  const { user, sessionId, slotKey } = await resolveRequestContext(c);
  const slot = getWorkerSlot(slotKey);
  terminateActiveWorker(slotKey);
  slot.pendingDeviceId = null;

  const manager = getScopedManager(user, sessionId);
  await manager.clearSession();

  if (!user) {
    const legacySessionFile = path.join(process.cwd(), '.kaigobiz-session.json');
    if (fs.existsSync(legacySessionFile)) {
      try {
        fs.unlinkSync(legacySessionFile);
      } catch {}
    }
  }

  return c.json({
    success: true,
    message: 'Sesi GoBiz berhasil diputuskan.',
  });
});

/* ==========================================================================
   GoBiz Login (Email+Password & Phone OTP) -> Adds/Updates Session
   ========================================================================== */

let verifyFailCount = 0;
let verifyWindowStart = 0;

auth.post('/request-otp', async (c) => {
  const { user, sessionId, slotKey } = await resolveRequestContext(c);
  const slot = getWorkerSlot(slotKey);

  if (slot.busy) {
    return c.json(
      { error: 'Proses login sedang berjalan. Tunggu hingga selesai atau panggil logout terlebih dahulu.' },
      409
    );
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const { phone, email, password, force, label, setActive } = body || {};
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  const rawPassword = typeof password === 'string' ? password : '';
  const cleanLabel = typeof label === 'string' && label.trim() ? label.trim() : undefined;
  const isEmailLogin = !!cleanEmail;

  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!isEmailLogin) {
    if (!cleanPhone || cleanPhone.length < 8 || cleanPhone.length > 15) {
      return c.json({ error: 'Invalid phone number format' }, 400);
    }
  } else if (!rawPassword) {
    return c.json({ error: 'Password is required for email login' }, 400);
  }

  const manager = getScopedManager(user, sessionId);
  const cleanNormalized = !isEmailLogin ? formatGoBizPhone(cleanPhone) : '';
  const existingSession = await manager.getSession();
  const existingNormalized = formatGoBizPhone(existingSession?.phone_number || '');

  const isSameAccount = isEmailLogin
    ? !!(existingSession as any)?.email &&
      String((existingSession as any).email).toLowerCase() === cleanEmail.toLowerCase()
    : !!(existingNormalized && cleanNormalized && existingNormalized === cleanNormalized);

  if (
    existingSession &&
    isSameAccount &&
    !manager.isHardExpired(existingSession) &&
    !manager.needsRelogin &&
    !force
  ) {
    return c.json(
      {
        error:
          'Sesi GoBiz untuk akun ini masih aktif. Gunakan tombol Perbarui Token untuk memperpanjang sesi tanpa login ulang, atau kirim force: true jika ingin login ulang.',
        code: 'SESSION_ALREADY_ACTIVE',
      },
      409
    );
  }

  if (!isEmailLogin) {
    const otpCheck = await checkOtpRequestAllowed(storage, cleanPhone);
    if (!otpCheck.allowed) {
      return c.json(
        {
          error: otpCheck.reason,
          code: 'OTP_RATE_LIMITED',
          retryAfterSeconds: otpCheck.retryAfterSeconds,
          scope: otpCheck.scope,
        },
        429
      );
    }

    const deviceId =
      existingNormalized === cleanNormalized && existingSession?.device_id
        ? existingSession.device_id
        : crypto.randomUUID();

    if (process.env.KAIGOBIZ_LOGIN_MODE !== 'browser') {
      try {
        const result = await client.requestOTP(cleanPhone, deviceId);
        if (result && result.otpToken) {
          await recordOtpRequest(storage, cleanPhone);
          slot.pendingDeviceId = result.deviceId;
          return c.json({ success: true, ...result });
        }
      } catch (err: any) {
        if (err?.isRateLimited || err?.status === 429) {
          await recordOtpRequest(storage, cleanPhone);
          await manager.recordApiRateLimit(err);
          const retryAfterSeconds = err.retryAfterMs ? Math.ceil(err.retryAfterMs / 1000) : 300;
          return c.json(
            {
              error:
                'GoBiz membatasi permintaan OTP sementara (HTTP 429). Tunggu beberapa saat agar nomor tidak terblokir.',
              code: 'GOBIZ_OTP_RATE_LIMITED',
              retryAfterSeconds,
            },
            429
          );
        }

        if (err?.status === 400 || err?.status === 422) {
          const msg =
            err?.response?.data?.errors?.[0]?.message ||
            err?.response?.data?.message ||
            'Permintaan OTP ditolak oleh GoBiz';
          return c.json({ error: msg }, 400);
        }
      }
    }
  }

  slot.busy = true;
  let lastExitCode: number | null = null;

  try {
    terminateActiveWorker(slotKey);
    slot.busy = true;
    setInteractiveLoginActive(true);

    // Separate profile dir per account/user so sessions don't overwrite browser cookies
    const accountSlug = (cleanEmail || cleanPhone || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
    const profileDir = user
      ? path.join(process.cwd(), '.camoufox-profiles', user.id, accountSlug)
      : path.join(process.cwd(), '.camoufox-profile');
    cleanupProfileLocks(profileDir);

    const nonce = crypto.randomUUID();
    const stateFile = path.join(os.tmpdir(), `kaigobiz_worker_state_${nonce}.json`);
    const commandFile = path.join(os.tmpdir(), `kaigobiz_worker_cmd_${nonce}.json`);
    slot.stateFile = stateFile;
    slot.commandFile = commandFile;

    const workerArgs = isEmailLogin
      ? [
          WORKER_SCRIPT,
          '--email',
          cleanEmail,
          '--profile-dir',
          profileDir,
          '--state-file',
          stateFile,
          '--command-file',
          commandFile,
        ]
      : [
          WORKER_SCRIPT,
          cleanPhone,
          '--profile-dir',
          profileDir,
          '--state-file',
          stateFile,
          '--command-file',
          commandFile,
        ];

    const worker = spawn('python3', workerArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(isEmailLogin ? { KAIGOBIZ_LOGIN_PASSWORD: rawPassword } : {}),
      },
    });
    slot.worker = worker;

    worker.stdout?.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.log('[Camoufox Worker]', text);
    });
    worker.stderr?.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.error('[Camoufox Worker ERR]', text);
    });

    worker.on('exit', (code) => {
      lastExitCode = code;
      if (slot.worker === worker) {
        slot.worker = null;
        slot.busy = false;
        const anyBusy = Array.from(workerSlots.values()).some((s) => s.busy);
        setInteractiveLoginActive(anyBusy);
      }
    });

    const startTime = Date.now();
    while (Date.now() - startTime < REQUEST_OTP_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 600));
      if (fs.existsSync(stateFile)) {
        try {
          const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));

          if (state.status === 'already_authenticated' && state.session?.access_token) {
            const restored: SessionData = {
              ...(isSameAccount && existingSession ? existingSession : {}),
              ...state.session,
              label: cleanLabel || state.session.label,
              updated_at: new Date().toISOString(),
            };
            const saved = await persistSessionForContext(user, restored, {
              label: cleanLabel,
              setActive: setActive !== false,
            });
            terminateActiveWorker(slotKey);
            return c.json({
              success: true,
              alreadyAuthenticated: true,
              session: sanitizeSession(saved),
              message: 'Sesi GoBiz berhasil dipulihkan dari profil browser.',
            });
          }

          if (state.status === 'success' && state.session?.access_token) {
            const sessionData: SessionData = {
              ...(isSameAccount && existingSession ? existingSession : {}),
              ...state.session,
              label: cleanLabel || state.session.label,
              updated_at: new Date().toISOString(),
            };
            try {
              const profile = await client.fetchUserProfile(sessionData);
              if (profile) {
                sessionData.merchant_id = profile.merchant_id || sessionData.merchant_id;
                sessionData.outlet_name = profile.outlet_name || sessionData.outlet_name;
                sessionData.owner_name = profile.owner_name || sessionData.owner_name;
                sessionData.phone_number = profile.phone_number || sessionData.phone_number;
                sessionData.outlet_address = profile.outlet_address || sessionData.outlet_address;
                sessionData.kyc_status = profile.kyc_status || sessionData.kyc_status;
                sessionData.features = profile.features || sessionData.features;
              }
            } catch {}
            const saved = await persistSessionForContext(user, sessionData, {
              label: cleanLabel,
              setActive: setActive !== false,
            });
            terminateActiveWorker(slotKey);
            return c.json({
              success: true,
              authenticated: true,
              session: sanitizeSession(saved),
              message: 'Login GoBiz berhasil.',
            });
          }

          if (state.status === 'otp_sent') {
            await recordOtpRequest(storage, cleanPhone);
            slot.busy = false;
            return c.json({
              success: true,
              otpToken: 'camoufox_worker_' + nonce,
              message: 'Kode OTP telah dikirimkan ke nomor ' + cleanPhone,
            });
          }

          if (state.status === 'error') {
            terminateActiveWorker(slotKey);
            return c.json({ error: state.message || 'Gagal melakukan login' }, 400);
          }
        } catch {}
      }
      if (!slot.worker) {
        break;
      }
    }

    terminateActiveWorker(slotKey);
    const detail = lastExitCode !== null && lastExitCode !== 0 ? ` (worker keluar dengan kode ${lastExitCode})` : '';
    return c.json({ error: `Batas waktu proses login terlampaui${detail}` }, 504);
  } catch (err: any) {
    terminateActiveWorker(slotKey);
    return c.json({ error: 'Gagal menjalankan worker login: ' + (err.message || 'Error') }, 500);
  }
});

auth.post('/verify-otp', async (c) => {
  const { user, slotKey } = await resolveRequestContext(c);
  const slot = getWorkerSlot(slotKey);

  const now = Date.now();
  if (now - verifyWindowStart > 60_000) {
    verifyWindowStart = now;
    verifyFailCount = 0;
  }
  if (verifyFailCount >= 5) {
    return c.json({ error: 'Terlalu banyak percobaan verifikasi OTP. Tunggu 1 menit sebelum mencoba kembali.' }, 429);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const { phone, otp, otpToken, label, setActive } = body || {};
  if (!phone || !otp) return c.json({ error: 'Missing parameters' }, 400);

  const cleanPhone = String(phone).replace(/\D/g, '');
  const cleanOtp = String(otp).replace(/\D/g, '');
  const cleanLabel = typeof label === 'string' && label.trim() ? label.trim() : undefined;
  if (!cleanPhone || !cleanOtp || cleanOtp.length < 4 || cleanOtp.length > 6) {
    return c.json({ error: 'Invalid phone or OTP format' }, 400);
  }

  if (otpToken && !String(otpToken).startsWith('camoufox_')) {
    try {
      const session = await client.verifyOTP(cleanPhone, cleanOtp, String(otpToken), slot.pendingDeviceId || undefined);
      if (session) {
        verifyFailCount = 0;
        slot.pendingDeviceId = null;
        const saved = await persistSessionForContext(user, session, {
          label: cleanLabel,
          setActive: setActive !== false,
        });
        return c.json({ success: true, session: sanitizeSession(saved) });
      }
    } catch (err: any) {
      verifyFailCount++;
      return c.json({ error: err.message || 'Verifikasi OTP gagal' }, 400);
    }
  }

  if (!slot.worker || !slot.stateFile || !slot.commandFile) {
    verifyFailCount++;
    return c.json({ error: 'Sesi permintaan OTP tidak ditemukan atau sudah kedaluwarsa. Silakan minta ulang OTP.' }, 400);
  }

  const stateFile = slot.stateFile;
  const commandFile = slot.commandFile;
  slot.busy = true;

  try {
    const tmpCmd = `${commandFile}.tmp`;
    fs.writeFileSync(tmpCmd, JSON.stringify({ otp: cleanOtp }), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpCmd, commandFile);

    const startTime = Date.now();
    while (Date.now() - startTime < VERIFY_OTP_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 600));
      if (fs.existsSync(stateFile)) {
        try {
          const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
          if (state.status === 'success') {
            if (state.session) {
              verifyFailCount = 0;
              try {
                const profile = await client.fetchUserProfile(state.session);
                if (profile) {
                  state.session.merchant_id = profile.merchant_id || state.session.merchant_id;
                  state.session.outlet_name = profile.outlet_name || state.session.outlet_name;
                  state.session.owner_name = profile.owner_name || state.session.owner_name;
                  state.session.phone_number = profile.phone_number || state.session.phone_number;
                  state.session.outlet_address = profile.outlet_address || state.session.outlet_address;
                  state.session.kyc_status = profile.kyc_status || state.session.kyc_status;
                  state.session.features = profile.features || state.session.features;
                }
              } catch {}
              const saved = await persistSessionForContext(user, state.session, {
                label: cleanLabel,
                setActive: setActive !== false,
              });
              const safeSession = sanitizeSession(saved);
              terminateActiveWorker(slotKey);
              return c.json({ success: true, session: safeSession });
            }

            const session = await getScopedManager(user).getSession();
            terminateActiveWorker(slotKey);
            if (session) {
              verifyFailCount = 0;
              return c.json({ success: true, session: sanitizeSession(session) });
            }
            verifyFailCount++;
            return c.json({ error: 'Login berhasil namun data sesi tidak ditemukan.' }, 500);
          }

          if (state.status === 'error') {
            verifyFailCount++;
            const msg = state.message || 'Verifikasi OTP gagal';
            terminateActiveWorker(slotKey);
            return c.json({ error: msg }, 400);
          }
        } catch {}
      }
      if (!slot.worker) {
        break;
      }
    }

    terminateActiveWorker(slotKey);
    return c.json({ error: 'Batas waktu verifikasi OTP terlampaui' }, 504);
  } catch (err: any) {
    verifyFailCount++;
    terminateActiveWorker(slotKey);
    return c.json({ error: 'Gagal memverifikasi OTP: ' + (err.message || 'Error') }, 500);
  }
});

export default auth;
