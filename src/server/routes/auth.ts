import { Hono } from 'hono';
import { getSessionManager } from '../../core/session-manager';
import { GoBizClient, formatGoBizPhone } from '../../core/gobiz-client';
import { setInteractiveLoginActive } from '../../core/browser-refresh';
import { checkOtpRequestAllowed, recordOtpRequest } from '../../core/otp-guard';
import { getStorage } from '../../core/storage';
import { SessionData } from '../../core/storage/storage.interface';
import { ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import os from 'os';

const auth = new Hono();
const storage = getStorage();
const manager = getSessionManager(storage);
const client = new GoBizClient();

const WORKER_SCRIPT = path.join(process.cwd(), 'camoufox_gobiz_worker.py');
const REQUEST_OTP_TIMEOUT_MS = 60_000;
const VERIFY_OTP_TIMEOUT_MS = 45_000;

let activeWorker: ChildProcess | null = null;
let activeStateFile: string | null = null;
let activeCommandFile: string | null = null;
let pendingDeviceId: string | null = null;
let workerBusy = false;

function cleanupIpcFiles() {
  for (const file of [activeStateFile, activeCommandFile]) {
    if (file && fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
  }
  activeStateFile = null;
  activeCommandFile = null;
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

function terminateActiveWorker() {
  if (activeWorker) {
    const proc = activeWorker;
    activeWorker = null;
    try {
      proc.kill('SIGTERM');
    } catch {}
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGKILL');
      } catch {}
    }, 500).unref?.();
  }
  workerBusy = false;
  setInteractiveLoginActive(false);
  cleanupIpcFiles();
}

export function sanitizeSession(session: SessionData | null) {
  if (!session) return null;
  return {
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

auth.get('/status', async (c) => {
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
          await storage.saveSession(session);
        }
      } catch {}
    }
  }

  const health = await manager.getAuthHealth();

  return c.json({
    connected,
    needs_relogin: manager.needsRelogin,
    session: sanitizeSession(session),
    health,
  });
});

auth.post('/refresh', async (c) => {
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
    await storage.saveSession(session);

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
  terminateActiveWorker();
  pendingDeviceId = null;
  await manager.clearSession();
  const legacySessionFile = path.join(process.cwd(), '.kaigobiz-session.json');
  if (fs.existsSync(legacySessionFile)) {
    try {
      fs.unlinkSync(legacySessionFile);
    } catch {}
  }
  return c.json({
    success: true,
    message: 'Sesi GoBiz berhasil diputuskan.',
  });
});

let verifyFailCount = 0;
let verifyWindowStart = 0;

auth.post('/request-otp', async (c) => {
  if (workerBusy) {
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

  const { phone, email, password, force } = body || {};
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  const rawPassword = typeof password === 'string' ? password : '';
  const isEmailLogin = !!cleanEmail;

  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!isEmailLogin) {
    if (!cleanPhone || cleanPhone.length < 8 || cleanPhone.length > 15) {
      return c.json({ error: 'Invalid phone number format' }, 400);
    }
  } else if (!rawPassword) {
    return c.json({ error: 'Password is required for email login' }, 400);
  }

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
          pendingDeviceId = result.deviceId;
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

  workerBusy = true;
  let lastExitCode: number | null = null;

  try {
    terminateActiveWorker();
    workerBusy = true;
    setInteractiveLoginActive(true);

    const profileDir = path.join(process.cwd(), '.camoufox-profile');
    cleanupProfileLocks(profileDir);

    const nonce = crypto.randomUUID();
    const stateFile = path.join(os.tmpdir(), `kaigobiz_worker_state_${nonce}.json`);
    const commandFile = path.join(os.tmpdir(), `kaigobiz_worker_cmd_${nonce}.json`);
    activeStateFile = stateFile;
    activeCommandFile = commandFile;

    const workerArgs = isEmailLogin
      ? [WORKER_SCRIPT, '--email', cleanEmail, '--state-file', stateFile, '--command-file', commandFile]
      : [WORKER_SCRIPT, cleanPhone, '--state-file', stateFile, '--command-file', commandFile];

    const worker = spawn('python3', workerArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(isEmailLogin ? { KAIGOBIZ_LOGIN_PASSWORD: rawPassword } : {}),
      },
    });
    activeWorker = worker;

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
      if (activeWorker === worker) {
        activeWorker = null;
        workerBusy = false;
        setInteractiveLoginActive(false);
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
              updated_at: new Date().toISOString(),
            };
            await manager.saveSession(restored);
            terminateActiveWorker();
            return c.json({
              success: true,
              alreadyAuthenticated: true,
              session: sanitizeSession(restored),
              message: 'Sesi GoBiz berhasil dipulihkan dari profil browser.',
            });
          }

          if (state.status === 'success' && state.session?.access_token) {
            const sessionData: SessionData = {
              ...(isSameAccount && existingSession ? existingSession : {}),
              ...state.session,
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
            await manager.saveSession(sessionData);
            terminateActiveWorker();
            return c.json({
              success: true,
              authenticated: true,
              session: sanitizeSession(sessionData),
              message: 'Login GoBiz berhasil.',
            });
          }

          if (state.status === 'otp_sent') {
            await recordOtpRequest(storage, cleanPhone);
            workerBusy = false;
            return c.json({
              success: true,
              otpToken: 'camoufox_worker_' + nonce,
              message: 'Kode OTP telah dikirimkan ke nomor ' + cleanPhone,
            });
          }

          if (state.status === 'error') {
            terminateActiveWorker();
            return c.json({ error: state.message || 'Gagal melakukan login' }, 400);
          }
        } catch {}
      }
      if (!activeWorker) {
        break;
      }
    }

    terminateActiveWorker();
    const detail = lastExitCode !== null && lastExitCode !== 0 ? ` (worker keluar dengan kode ${lastExitCode})` : '';
    return c.json({ error: `Batas waktu proses login terlampaui${detail}` }, 504);
  } catch (err: any) {
    terminateActiveWorker();
    return c.json({ error: 'Gagal menjalankan worker login: ' + (err.message || 'Error') }, 500);
  }
});

auth.post('/verify-otp', async (c) => {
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

  const { phone, otp, otpToken } = body || {};
  if (!phone || !otp) return c.json({ error: 'Missing parameters' }, 400);

  const cleanPhone = String(phone).replace(/\D/g, '');
  const cleanOtp = String(otp).replace(/\D/g, '');
  if (!cleanPhone || !cleanOtp || cleanOtp.length < 4 || cleanOtp.length > 6) {
    return c.json({ error: 'Invalid phone or OTP format' }, 400);
  }

  if (otpToken && !String(otpToken).startsWith('camoufox_')) {
    try {
      const session = await client.verifyOTP(cleanPhone, cleanOtp, String(otpToken), pendingDeviceId || undefined);
      if (session) {
        verifyFailCount = 0;
        pendingDeviceId = null;
        await manager.saveSession(session);
        return c.json({ success: true, session: sanitizeSession(session) });
      }
    } catch (err: any) {
      verifyFailCount++;
      return c.json({ error: err.message || 'Verifikasi OTP gagal' }, 400);
    }
  }

  if (!activeWorker || !activeStateFile || !activeCommandFile) {
    verifyFailCount++;
    return c.json({ error: 'Sesi permintaan OTP tidak ditemukan atau sudah kedaluwarsa. Silakan minta ulang OTP.' }, 400);
  }

  const stateFile = activeStateFile;
  const commandFile = activeCommandFile;
  workerBusy = true;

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
              await manager.saveSession(state.session);
              const safeSession = sanitizeSession(state.session);
              terminateActiveWorker();
              return c.json({ success: true, session: safeSession });
            }

            const session = await manager.getSession();
            terminateActiveWorker();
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
            terminateActiveWorker();
            return c.json({ error: msg }, 400);
          }
        } catch {}
      }
      if (!activeWorker) {
        break;
      }
    }

    terminateActiveWorker();
    return c.json({ error: 'Batas waktu verifikasi OTP terlampaui' }, 504);
  } catch (err: any) {
    verifyFailCount++;
    terminateActiveWorker();
    return c.json({ error: 'Gagal memverifikasi OTP: ' + (err.message || 'Error') }, 500);
  }
});

export default auth;
