import { KaiGoBiz } from '../widget/kaigobiz-widget';
import jsQR from 'jsqr';

type LoginMode = 'email' | 'phone';

interface TransactionItem {
  id: string;
  amount: number;
  description?: string;
  timestamp: string;
  status: 'COMPLETED' | 'PENDING' | 'FAILED';
}

interface AuthStatusResponse {
  connected: boolean;
  needs_relogin?: boolean;
  user?: {
    id: string;
    username: string;
    activeSessionId?: string | null;
  } | null;
  sessionCount?: number;
  health?: {
    needs_relogin?: boolean;
    rate_limited_until?: number | null;
    backoff_until?: number | null;
    consecutive_failures?: number;
    last_error?: string | null;
    expires_in_seconds?: number | null;
  };
  session?: {
    id?: string;
    label?: string;
    outlet_name?: string;
    owner_name?: string;
    phone_number?: string;
    email?: string;
    merchant_id?: string;
    outlet_address?: string;
    kyc_status?: string;
    features?: Array<{ product_name: string; product_type: string; status: string }>;
    expires_at?: string;
    updated_at?: string;
  };
}

interface MultiSessionItem {
  id: string;
  label?: string;
  isActive: boolean;
  connected?: boolean;
  needs_relogin?: boolean;
  createdAt?: string;
  updatedAt?: string;
  session?: {
    id?: string;
    outlet_name?: string;
    owner_name?: string;
    phone_number?: string;
    email?: string;
    merchant_id?: string;
    expires_at?: string;
  };
}

// State
let allTransactions: TransactionItem[] = [];
let isSessionConnected: boolean = false;
let currentFilter: string = 'ALL';
let searchQuery: string = '';
let currentOtpToken = '';
let currentPhone = '';
let currentQrisPayload = '';
let currentQrisDataUrl = '';
let activeCountdownInterval: any = null;
let activePollInterval: any = null;

function getStoredApiKey(): string {
  return (
    sessionStorage.getItem('kaigobiz_api_key')?.trim() ||
    localStorage.getItem('kaigobiz_api_key')?.trim() ||
    ''
  );
}

function setStoredApiKey(key: string) {
  const trimmed = key.trim();
  if (!trimmed) {
    sessionStorage.removeItem('kaigobiz_api_key');
    localStorage.removeItem('kaigobiz_api_key');
  } else {
    sessionStorage.setItem('kaigobiz_api_key', trimmed);
    localStorage.setItem('kaigobiz_api_key', trimmed);
  }
  syncApiKeyButtonState();
}

function escapeHtml(str: string): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

let apiKeyModalInFlight: Promise<string | null> | null = null;

function syncApiKeyButtonState() {
  const btn = document.getElementById('api-key-config-btn');
  const label = document.getElementById('api-key-btn-label');
  const hasKey = Boolean(getStoredApiKey());
  if (btn) {
    btn.classList.toggle('configured', hasKey);
  }
  if (label) {
    label.textContent = hasKey ? 'API Key: Aktif' : 'API Key';
  }
}

async function openApiKeyModal(options?: {
  reason?: string;
  statusText?: string;
  statusType?: 'info' | 'error' | 'success';
  verifyOnSave?: boolean;
}): Promise<string | null> {
  if (apiKeyModalInFlight) return await apiKeyModalInFlight;

  const modal = document.getElementById('api-key-modal');
  const form = document.getElementById('api-key-modal-form') as HTMLFormElement | null;
  const input = document.getElementById('api-key-modal-input') as HTMLInputElement | null;
  const subtitle = document.getElementById('api-key-modal-subtitle');
  const statusEl = document.getElementById('api-key-modal-status');
  const toggleVisBtn = document.getElementById('api-key-toggle-vis') as HTMLButtonElement | null;
  const clearBtn = document.getElementById('api-key-clear-btn') as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('api-key-cancel-btn') as HTMLButtonElement | null;
  const closeBtn = document.getElementById('api-key-modal-close') as HTMLButtonElement | null;
  const saveBtn = document.getElementById('api-key-save-btn') as HTMLButtonElement | null;

  if (!modal || !form || !input) return null;

  const prevFocused = document.activeElement as HTMLElement | null;

  const setInlineStatus = (text: string | null, type: 'info' | 'error' | 'success' = 'info') => {
    if (!statusEl) return;
    if (!text) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      statusEl.className = 'modal-inline-status';
      return;
    }
    statusEl.hidden = false;
    statusEl.textContent = text;
    statusEl.className = `modal-inline-status ${type}`;
  };

  if (subtitle) {
    subtitle.textContent =
      options?.reason || 'Masukkan API Key user (kgb_...) atau KAIGOBIZ_API_KEY server.';
  }
  input.value = getStoredApiKey();
  input.type = 'password';
  if (toggleVisBtn) toggleVisBtn.textContent = 'Lihat';
  if (clearBtn) clearBtn.style.display = input.value ? 'inline-flex' : 'none';
  setInlineStatus(options?.statusText || null, options?.statusType || 'info');

  modal.hidden = false;
  modal.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => input.focus());

  apiKeyModalInFlight = new Promise<string | null>((resolve) => {
    let settled = false;

    const closeModal = (result: string | null) => {
      if (settled) return;
      settled = true;
      modal.hidden = true;
      modal.setAttribute('aria-hidden', 'true');
      if (saveBtn) saveBtn.disabled = false;
      form.removeEventListener('submit', onSubmit);
      clearBtn?.removeEventListener('click', onClear);
      cancelBtn?.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      toggleVisBtn?.removeEventListener('click', onToggleVis);
      modal.removeEventListener('click', onBackdropClick);
      document.removeEventListener('keydown', onKeyDown);
      apiKeyModalInFlight = null;
      prevFocused?.focus?.();
      resolve(result);
    };

    const onCancel = () => closeModal(null);

    const onBackdropClick = (e: MouseEvent) => {
      if (e.target === modal) closeModal(null);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal(null);
      }
    };

    const onToggleVis = () => {
      const nextHidden = input.type !== 'password';
      input.type = nextHidden ? 'password' : 'text';
      if (toggleVisBtn) toggleVisBtn.textContent = nextHidden ? 'Lihat' : 'Sembunyikan';
      input.focus();
    };

    const onClear = async () => {
      setStoredApiKey('');
      input.value = '';
      if (clearBtn) clearBtn.style.display = 'none';
      setInlineStatus('API key dihapus dari sesi browser ini.', 'info');
      await refreshAllDashboardData();
    };

    const onSubmit = async (e: Event) => {
      e.preventDefault();
      const trimmed = input.value.trim();
      if (!trimmed) {
        setInlineStatus('Masukkan API key terlebih dahulu, atau klik Hapus Kunci.', 'error');
        input.focus();
        return;
      }

      if (options?.verifyOnSave) {
        if (saveBtn) saveBtn.disabled = true;
        setInlineStatus('Memeriksa kecocokan API key dengan server...', 'info');
        try {
          const checkRes = await fetch('/api/v1/auth/status', {
            headers: { 'X-API-Key': trimmed },
          });
          if (checkRes.status === 401) {
            if (saveBtn) saveBtn.disabled = false;
            setInlineStatus('API key ditolak server. Periksa kembali API key Anda.', 'error');
            input.focus();
            return;
          }
          setStoredApiKey(trimmed);
          setInlineStatus('API key valid dan tersimpan.', 'success');
          await refreshAllDashboardData();
          setTimeout(() => closeModal(trimmed), 600);
        } catch {
          if (saveBtn) saveBtn.disabled = false;
          setInlineStatus('Gagal menghubungi server untuk memverifikasi API key.', 'error');
        }
        return;
      }

      setStoredApiKey(trimmed);
      closeModal(trimmed);
    };

    form.addEventListener('submit', onSubmit);
    clearBtn?.addEventListener('click', onClear);
    cancelBtn?.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    toggleVisBtn?.addEventListener('click', onToggleVis);
    modal.addEventListener('click', onBackdropClick);
    document.addEventListener('keydown', onKeyDown);
  });

  return await apiKeyModalInFlight;
}

async function promptForApiKey(): Promise<string | null> {
  return await openApiKeyModal({
    reason: 'Server membutuhkan API Key (milik user Anda atau KAIGOBIZ_API_KEY) untuk melanjutkan.',
    statusText: getStoredApiKey()
      ? 'API key sebelumnya ditolak server. Masukkan kunci yang valid atau daftar/login akun user.'
      : undefined,
    statusType: 'error',
    verifyOnSave: false,
  });
}

async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const buildHeaders = () => {
    const headers = new Headers(init.headers || {});
    const storedKey = getStoredApiKey();
    if (storedKey) {
      headers.set('X-API-Key', storedKey);
    }
    return headers;
  };

  let res = await fetch(input, { ...init, headers: buildHeaders() });
  if (res.status === 401) {
    try {
      const errBody = await res.clone().json();
      if (errBody?.code === 'API_KEY_REQUIRED') {
        const entered = await promptForApiKey();
        if (entered) {
          res = await fetch(input, { ...init, headers: buildHeaders() });
        }
      }
    } catch {}
  }
  return res;
}

/* ==========================================================================
   Toast Notification System
   ========================================================================== */
function showToast(message: string, type: 'success' | 'error' | 'info' = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;

  container.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.add('show');
  });

  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => {
      if (toast.parentElement) {
        toast.parentElement.removeChild(toast);
      }
    }, 200);
  }, 3500);
}

/* ==========================================================================
   Auth Gate on Main Page (Register / Login before Dashboard)
   ========================================================================== */
function ensureAuthGateContainer(): HTMLElement | null {
  let gate = document.getElementById('gateway-auth-gate');
  if (gate) return gate;

  gate = document.createElement('section');
  gate.id = 'gateway-auth-gate';
  gate.style.minHeight = '100vh';
  gate.style.display = 'flex';
  gate.style.alignItems = 'center';
  gate.style.justifyContent = 'center';
  gate.style.padding = '32px 16px';
  gate.style.boxSizing = 'border-box';

  document.body.prepend(gate);
  return gate;
}

function setDashboardMainVisible(visible: boolean) {
  const gate = document.getElementById('gateway-auth-gate');
  const toastContainer = document.getElementById('toast-container');
  const apiKeyModal = document.getElementById('api-key-modal');

  const mainEl = document.querySelector('main') as HTMLElement | null;
  if (mainEl) {
    mainEl.style.display = visible ? '' : 'none';
  }

  ['panel-qris', 'panel-transactions', 'panel-session'].forEach((id) => {
    const el = document.getElementById(id) as HTMLElement | null;
    if (el) el.style.display = visible ? '' : 'none';
  });

  // Sembunyikan semua child langsung di <body> kecuali auth gate, toast, dan modal
  Array.from(document.body.children).forEach((child) => {
    const el = child as HTMLElement;
    if (el === gate || el === toastContainer || el === apiKeyModal) return;
    el.style.display = visible ? '' : 'none';
  });
}

async function syncAuthGate(): Promise<boolean> {
  const gate = ensureAuthGateContainer();
  if (!gate) return true;

  let isAuthenticated = false;
  let currentUser: { id: string; username: string; apiKey?: string } | null = null;

  const storedKey = getStoredApiKey();
  if (storedKey) {
    try {
      const res = await fetch('/api/v1/auth/user/me', {
        headers: { 'X-API-Key': storedKey },
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.authenticatedUser && data?.user) {
          isAuthenticated = true;
          currentUser = data.user;
        }
      }
    } catch {}
  }

  if (isAuthenticated && currentUser) {
    gate.style.display = 'none';
    setDashboardMainVisible(true);
    return true;
  }

  setDashboardMainVisible(false);
  gate.style.display = 'block';

  const inputStyle =
    'width:100%;box-sizing:border-box;padding:11px 13px;border-radius:10px;border:1px solid rgba(148,163,184,0.2);background:rgba(10,16,30,0.82);color:#f1f5f9;font-size:13.5px;outline:none;transition:border-color .15s ease,box-shadow .15s ease;';

  gate.innerHTML = `
    <div class="card" style="padding:26px;border-radius:16px;border:1px solid rgba(148,163,184,0.18);box-shadow:0 20px 50px rgba(0,0,0,0.45);">
      <div style="margin-bottom:18px;">
        <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#38bdf8;margin-bottom:6px;">
          KaiGoBiz Access
        </div>
        <h2 style="margin:0;font-size:20px;font-weight:700;color:#f8fafc;">
          Masuk atau Daftar Akun
        </h2>
        <p style="margin:6px 0 0;font-size:13px;color:#94a3b8;line-height:1.5;">
          Silakan daftar akun baru atau login untuk mendapatkan API Key dan mengakses dashboard.
        </p>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;padding:4px;border-radius:10px;background:rgba(10,16,30,0.85);border:1px solid rgba(148,163,184,0.15);margin-bottom:18px;gap:4px;">
        <button type="button" id="gate-tab-register" style="padding:8px 12px;border-radius:7px;border:none;font-size:12.5px;font-weight:600;cursor:pointer;background:rgba(56,189,248,0.18);color:#38bdf8;">
          Daftar
        </button>
        <button type="button" id="gate-tab-login" style="padding:8px 12px;border-radius:7px;border:none;font-size:12.5px;font-weight:600;cursor:pointer;background:transparent;color:#94a3b8;">
          Login
        </button>
      </div>

      <form id="gate-auth-form" style="display:flex;flex-direction:column;gap:14px;">
        <div>
          <label for="gate-username" style="display:block;font-size:12px;font-weight:500;color:#cbd5e1;margin-bottom:6px;">
            Username
          </label>
          <input type="text" id="gate-username" style="${inputStyle}" placeholder="Masukkan username (min. 3 karakter)" required minlength="3" autocomplete="username" />
        </div>
        <div>
          <label for="gate-password" style="display:block;font-size:12px;font-weight:500;color:#cbd5e1;margin-bottom:6px;">
            Password
          </label>
          <input type="password" id="gate-password" style="${inputStyle}" placeholder="Masukkan password (min. 6 karakter)" required minlength="6" autocomplete="current-password" />
        </div>
        <div id="gate-auth-error" style="display:none;padding:10px 12px;border-radius:8px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);color:#fca5a5;font-size:12.5px;"></div>
        <button type="submit" class="btn primary" id="gate-submit-btn" style="width:100%;justify-content:center;padding:11px 16px;margin-top:2px;">
          Daftar &amp; Masuk
        </button>
      </form>

      <div style="margin-top:16px;padding-top:14px;border-top:1px solid rgba(148,163,184,0.12);display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span style="font-size:12px;color:#94a3b8;">Sudah punya API Key?</span>
        <button type="button" class="btn outline small" id="gate-use-apikey-btn">Gunakan API Key</button>
      </div>
    </div>
  `;

  gate.querySelectorAll<HTMLInputElement>('input').forEach((inp) => {
    inp.addEventListener('focus', () => {
      inp.style.borderColor = 'rgba(56,189,248,0.65)';
      inp.style.boxShadow = '0 0 0 3px rgba(56,189,248,0.14)';
    });
    inp.addEventListener('blur', () => {
      inp.style.borderColor = 'rgba(148,163,184,0.2)';
      inp.style.boxShadow = 'none';
    });
  });

  let mode: 'register' | 'login' = 'register';
  const regBtn = document.getElementById('gate-tab-register') as HTMLButtonElement | null;
  const loginBtn = document.getElementById('gate-tab-login') as HTMLButtonElement | null;
  const submitBtn = document.getElementById('gate-submit-btn') as HTMLButtonElement | null;
  const errBox = document.getElementById('gate-auth-error') as HTMLElement | null;

  const setMode = (nextMode: 'register' | 'login') => {
    mode = nextMode;
    if (regBtn) {
      regBtn.style.background = mode === 'register' ? 'rgba(56,189,248,0.18)' : 'transparent';
      regBtn.style.color = mode === 'register' ? '#38bdf8' : '#94a3b8';
    }
    if (loginBtn) {
      loginBtn.style.background = mode === 'login' ? 'rgba(56,189,248,0.18)' : 'transparent';
      loginBtn.style.color = mode === 'login' ? '#38bdf8' : '#94a3b8';
    }
    if (submitBtn) {
      submitBtn.textContent = mode === 'register' ? 'Daftar & Masuk' : 'Login';
    }
    if (errBox) {
      errBox.style.display = 'none';
      errBox.textContent = '';
    }
  };

  regBtn?.addEventListener('click', () => setMode('register'));
  loginBtn?.addEventListener('click', () => setMode('login'));

  document.getElementById('gate-use-apikey-btn')?.addEventListener('click', async () => {
    const key = await openApiKeyModal({
      reason: 'Masukkan API Key user (kgb_...) atau API Key gateway untuk masuk.',
      verifyOnSave: true,
    });
    if (key) {
      await refreshAllDashboardData();
    }
  });

  const form = document.getElementById('gate-auth-form') as HTMLFormElement | null;
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const uEl = document.getElementById('gate-username') as HTMLInputElement | null;
    const pEl = document.getElementById('gate-password') as HTMLInputElement | null;
    const username = uEl?.value.trim() || '';
    const password = pEl?.value || '';
    if (!username || !password) return;

    if (errBox) {
      errBox.style.display = 'none';
      errBox.textContent = '';
    }
    if (submitBtn) submitBtn.disabled = true;

    try {
      const endpoint =
        mode === 'register' ? '/api/v1/auth/user/register' : '/api/v1/auth/user/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();

      if (res.ok && data.success && data.apiKey) {
        setStoredApiKey(data.apiKey);
        showToast(data.message || 'Berhasil masuk', 'success');
        await refreshAllDashboardData();
      } else if (errBox) {
        errBox.textContent = data.error || 'Gagal autentikasi akun';
        errBox.style.display = 'block';
      }
    } catch {
      if (errBox) {
        errBox.textContent = 'Gagal menghubungi server autentikasi';
        errBox.style.display = 'block';
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  return false;
}

/* ==========================================================================
   Tab Navigation
   ========================================================================== */
function switchTab(tabId: string) {
  const tabButtons = document.querySelectorAll<HTMLButtonElement>('.nav-tab');
  const tabPanels = document.querySelectorAll<HTMLElement>('.tab-panel');

  tabButtons.forEach((btn) => {
    const isTarget = btn.getAttribute('data-tab') === tabId;
    btn.classList.toggle('active', isTarget);
    btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
  });

  tabPanels.forEach((panel) => {
    const isTarget = panel.id === `panel-${tabId}`;
    panel.classList.toggle('active', isTarget);
  });
}

function initTabs() {
  const tabButtons = document.querySelectorAll<HTMLButtonElement>('.nav-tab');

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tabId = btn.getAttribute('data-tab');
      if (tabId) {
        switchTab(tabId);
        window.location.hash = tabId;
      }
    });
  });

  const initialHash = window.location.hash.replace('#', '');
  if (['qris', 'transactions', 'session'].includes(initialHash)) {
    switchTab(initialHash);
  } else {
    switchTab('qris');
  }
}

/* ==========================================================================
   Gateway User Account & Multi-Session Panel (Injected in #panel-session)
   ========================================================================== */
function ensureAccountAndSessionsHost(): HTMLElement | null {
  const sessionPanel = document.getElementById('panel-session');
  if (!sessionPanel) return null;

  let host = document.getElementById('multi-user-session-manager');
  if (!host) {
    host = document.createElement('div');
    host.id = 'multi-user-session-manager';
    host.style.marginBottom = '20px';
    sessionPanel.insertBefore(host, sessionPanel.firstChild);
  }
  return host;
}

async function renderGatewayAccountAndSessions() {
  const host = ensureAccountAndSessionsHost();
  if (!host) return;

  let meData: any = { authenticatedUser: false };
  let sessionsData: { activeSessionId?: string | null; sessions: MultiSessionItem[]; multiSession?: boolean } = {
    sessions: [],
  };

  try {
    const [meRes, sessRes] = await Promise.all([
      apiFetch('/api/v1/auth/user/me'),
      apiFetch('/api/v1/auth/sessions'),
    ]);
    if (meRes.ok) meData = await meRes.json();
    if (sessRes.ok) sessionsData = await sessRes.json();
  } catch {}

  const isLoggedInUser = Boolean(meData?.authenticatedUser && meData?.user);
  const currentApiKey = getStoredApiKey();

  const fieldStyle =
    'width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,0.18);background:rgba(10,16,30,0.72);color:#e2e8f0;font-size:13px;outline:none;transition:border-color .15s ease,box-shadow .15s ease;';

  const sessionsListHtml =
    sessionsData.sessions && sessionsData.sessions.length > 0
      ? sessionsData.sessions
          .map((item) => {
            const title =
              item.label ||
              item.session?.outlet_name ||
              item.session?.email ||
              item.session?.phone_number ||
              item.id;
            const sub = [
              item.session?.merchant_id ? `MID: ${item.session.merchant_id}` : '',
              item.session?.email || item.session?.phone_number || '',
            ]
              .filter(Boolean)
              .join(' • ');

            return `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border-radius:10px;border:1px solid ${
                item.isActive ? 'rgba(56,189,248,0.45)' : 'rgba(148,163,184,0.14)'
              };background:${item.isActive ? 'rgba(56,189,248,0.07)' : 'rgba(10,16,30,0.52)'};">
                <div style="min-width:0;">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span style="font-size:13px;font-weight:600;color:#f1f5f9;">${escapeHtml(title)}</span>
                    ${
                      item.isActive
                        ? '<span style="font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(16,185,129,0.15);border:1px solid rgba(16,185,129,0.35);color:#34d399;font-weight:600;">Aktif</span>'
                        : ''
                    }
                  </div>
                  <div style="font-size:11px;color:#94a3b8;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(
                    sub || item.id
                  )}</div>
                </div>
                <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                  ${
                    !item.isActive
                      ? `<button type="button" class="btn outline small btn-switch-gobiz-session" data-session-id="${escapeHtml(
                          item.id
                        )}">Pakai</button>`
                      : ''
                  }
                  ${
                    isLoggedInUser
                      ? `<button type="button" class="btn danger-outline small btn-delete-gobiz-session" data-session-id="${escapeHtml(
                          item.id
                        )}">Hapus</button>`
                      : ''
                  }
                </div>
              </div>
            `;
          })
          .join('')
      : `
        <div style="padding:18px 14px;border-radius:10px;border:1px dashed rgba(148,163,184,0.18);background:rgba(10,16,30,0.35);text-align:center;">
          <div style="font-size:12.5px;color:#94a3b8;line-height:1.55;">
            Belum ada sesi GoBiz tersimpan. Login di form <strong>Masuk ke Akun GoBiz</strong> di bawah untuk menambahkan sesi.
          </div>
        </div>
      `;

  host.innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:18px;">
      <!-- Card 1: Akun Gateway & API Key -->
      <div class="card" style="padding:22px;border-radius:14px;">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:14px;">
          <div>
            <h3 style="margin:0;font-size:16px;font-weight:700;color:#f8fafc;letter-spacing:-0.01em;">Akun Gateway &amp; API Key</h3>
            <p style="margin:4px 0 0;font-size:12.5px;color:#94a3b8;line-height:1.45;">
              Kelola API Key pribadi, rotasi key, atau keluar dari akun user.
            </p>
          </div>
          ${
            isLoggedInUser
              ? `<span style="font-size:11.5px;padding:4px 10px;border-radius:999px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.32);color:#38bdf8;font-weight:600;white-space:nowrap;">@${escapeHtml(
                  meData.user.username
                )}</span>`
              : ''
          }
        </div>

        ${
          isLoggedInUser
            ? `
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div style="padding:12px 14px;border-radius:10px;background:rgba(10,16,30,0.72);border:1px solid rgba(148,163,184,0.16);">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;color:#94a3b8;margin-bottom:6px;">API Key Pribadi</div>
              <div style="display:flex;align-items:center;gap:8px;">
                <code id="user-own-api-key" style="font-size:12px;color:#38bdf8;word-break:break-all;flex:1;font-family:var(--font-mono);">${escapeHtml(
                  meData.user.apiKey || currentApiKey
                )}</code>
                <button type="button" class="btn outline small" id="btn-copy-user-apikey">Salin</button>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn outline small" id="btn-rotate-user-apikey">Buat Ulang Key</button>
              <button type="button" class="btn danger-outline small" id="btn-logout-gateway-user">Keluar User</button>
            </div>
          </div>
        `
            : `
          <div style="display:inline-flex;padding:3px;border-radius:10px;background:rgba(10,16,30,0.75);border:1px solid rgba(148,163,184,0.16);margin-bottom:14px;gap:4px;">
            <button type="button" id="tab-user-register-mode" style="padding:6px 12px;border-radius:7px;border:none;font-size:12px;font-weight:600;cursor:pointer;background:rgba(56,189,248,0.18);color:#38bdf8;transition:all .15s ease;">Daftar User Baru</button>
            <button type="button" id="tab-user-login-mode" style="padding:6px 12px;border-radius:7px;border:none;font-size:12px;font-weight:600;cursor:pointer;background:transparent;color:#94a3b8;transition:all .15s ease;">Login User</button>
          </div>

          <form id="gateway-user-auth-form" style="display:flex;flex-direction:column;gap:12px;">
            <div>
              <label for="gateway-username-input" style="display:block;font-size:12px;font-weight:500;color:#cbd5e1;margin-bottom:6px;">Username</label>
              <input type="text" id="gateway-username-input" style="${fieldStyle}" placeholder="minimal 3 karakter" required minlength="3" autocomplete="username" />
            </div>
            <div>
              <label for="gateway-password-input" style="display:block;font-size:12px;font-weight:500;color:#cbd5e1;margin-bottom:6px;">Password</label>
              <input type="password" id="gateway-password-input" style="${fieldStyle}" placeholder="minimal 6 karakter" required minlength="6" autocomplete="current-password" />
            </div>
            <button type="submit" class="btn primary" id="btn-submit-gateway-user" style="width:100%;justify-content:center;margin-top:2px;">
              Daftar &amp; Dapatkan API Key
            </button>
          </form>
        `
        }
      </div>

      <!-- Card 2: Multi-Session GoBiz -->
      <div class="card" style="padding:22px;border-radius:14px;display:flex;flex-direction:column;">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:14px;">
          <div>
            <h3 style="margin:0;font-size:16px;font-weight:700;color:#f8fafc;letter-spacing:-0.01em;">Multi-Session GoBiz</h3>
            <p style="margin:4px 0 0;font-size:12.5px;color:#94a3b8;line-height:1.45;">
              Kelola beberapa akun atau outlet GoBiz dan pilih sesi aktif untuk QRIS &amp; mutasi.
            </p>
          </div>
          <span style="font-size:11.5px;padding:4px 10px;border-radius:999px;background:rgba(148,163,184,0.12);border:1px solid rgba(148,163,184,0.2);color:#cbd5e1;font-weight:600;white-space:nowrap;">
            ${sessionsData.sessions?.length || 0} Sesi
          </span>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;max-height:230px;overflow-y:auto;flex:1;">
          ${sessionsListHtml}
        </div>
      </div>
    </div>
  `;

  host.querySelectorAll<HTMLInputElement>('input').forEach((inp) => {
    inp.addEventListener('focus', () => {
      inp.style.borderColor = 'rgba(56,189,248,0.65)';
      inp.style.boxShadow = '0 0 0 3px rgba(56,189,248,0.14)';
    });
    inp.addEventListener('blur', () => {
      inp.style.borderColor = 'rgba(148,163,184,0.18)';
      inp.style.boxShadow = 'none';
    });
  });

  document.getElementById('btn-copy-user-apikey')?.addEventListener('click', async () => {
    const keyVal = meData?.user?.apiKey || currentApiKey;
    if (!keyVal) return;
    const ok = await copyTextToClipboard(keyVal);
    showToast(ok ? 'API Key user berhasil disalin' : 'Gagal menyalin API Key', ok ? 'success' : 'error');
  });

  document.getElementById('btn-rotate-user-apikey')?.addEventListener('click', async () => {
    if (!confirm('Buat ulang API Key? API Key lama tidak akan bisa dipakai lagi.')) return;
    try {
      const r = await apiFetch('/api/v1/auth/user/rotate-key', { method: 'POST' });
      const d = await r.json();
      if (r.ok && d.apiKey) {
        setStoredApiKey(d.apiKey);
        showToast('API Key baru berhasil dibuat dan diterapkan', 'success');
        await refreshAllDashboardData();
      } else {
        showToast(d.error || 'Gagal membuat ulang API Key', 'error');
      }
    } catch {
      showToast('Gangguan jaringan saat membuat ulang API Key', 'error');
    }
  });

  document.getElementById('btn-logout-gateway-user')?.addEventListener('click', async () => {
    setStoredApiKey('');
    showToast('Keluar dari akun user gateway', 'info');
    await refreshAllDashboardData();
  });

  let userAuthMode: 'register' | 'login' = 'register';
  const regTab = document.getElementById('tab-user-register-mode') as HTMLButtonElement | null;
  const loginTab = document.getElementById('tab-user-login-mode') as HTMLButtonElement | null;
  const submitUserBtn = document.getElementById('btn-submit-gateway-user') as HTMLButtonElement | null;

  const syncUserModeTabs = () => {
    const isReg = userAuthMode === 'register';
    if (regTab) {
      regTab.style.background = isReg ? 'rgba(56,189,248,0.18)' : 'transparent';
      regTab.style.color = isReg ? '#38bdf8' : '#94a3b8';
    }
    if (loginTab) {
      loginTab.style.background = !isReg ? 'rgba(56,189,248,0.18)' : 'transparent';
      loginTab.style.color = !isReg ? '#38bdf8' : '#94a3b8';
    }
    if (submitUserBtn) {
      submitUserBtn.textContent = isReg ? 'Daftar & Dapatkan API Key' : 'Masuk Akun User';
    }
  };

  regTab?.addEventListener('click', () => {
    userAuthMode = 'register';
    syncUserModeTabs();
  });

  loginTab?.addEventListener('click', () => {
    userAuthMode = 'login';
    syncUserModeTabs();
  });

  const userForm = document.getElementById('gateway-user-auth-form') as HTMLFormElement | null;
  userForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const uInput = document.getElementById('gateway-username-input') as HTMLInputElement | null;
    const pInput = document.getElementById('gateway-password-input') as HTMLInputElement | null;
    const username = uInput?.value.trim() || '';
    const password = pInput?.value || '';
    if (!username || !password) return;

    if (submitUserBtn) submitUserBtn.disabled = true;
    try {
      const endpoint =
        userAuthMode === 'register' ? '/api/v1/auth/user/register' : '/api/v1/auth/user/login';
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const d = await r.json();
      if (r.ok && d.success && d.apiKey) {
        setStoredApiKey(d.apiKey);
        showToast(d.message || 'Berhasil masuk dan menyimpan API Key', 'success');
        await refreshAllDashboardData();
      } else {
        showToast(d.error || 'Gagal memproses akun user', 'error');
      }
    } catch {
      showToast('Gagal menghubungi server autentikasi user', 'error');
    } finally {
      if (submitUserBtn) submitUserBtn.disabled = false;
    }
  });

  host.querySelectorAll<HTMLButtonElement>('.btn-switch-gobiz-session').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-session-id');
      if (!targetId) return;
      btn.disabled = true;
      try {
        const r = await apiFetch('/api/v1/auth/sessions/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: targetId }),
        });
        const d = await r.json();
        if (r.ok && d.success) {
          showToast('Sesi GoBiz aktif berhasil diganti', 'success');
          await refreshAllDashboardData();
        } else {
          showToast(d.error || 'Gagal mengganti sesi', 'error');
        }
      } catch {
        showToast('Gangguan jaringan saat mengganti sesi', 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.btn-delete-gobiz-session').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-session-id');
      if (!targetId || !confirm('Hapus sesi GoBiz ini dari daftar?')) return;
      btn.disabled = true;
      try {
        const r = await apiFetch(`/api/v1/auth/sessions/${encodeURIComponent(targetId)}`, {
          method: 'DELETE',
        });
        const d = await r.json();
        if (r.ok && d.success) {
          showToast('Sesi GoBiz dihapus', 'info');
          await refreshAllDashboardData();
        } else {
          showToast(d.error || 'Gagal menghapus sesi', 'error');
        }
      } catch {
        showToast('Gangguan jaringan saat menghapus sesi', 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function refreshAllDashboardData() {
  const authed = await syncAuthGate();
  if (!authed) return;

  await checkStatus();
  await renderGatewayAccountAndSessions();
  await fetchTransactions();
}

/* ==========================================================================
   System Status & Session Info
   ========================================================================== */
async function checkStatus() {
  const badge = document.getElementById('system-status-badge');
  const badgeText = document.getElementById('system-status-text');
  const sessionStatStatus = document.getElementById('stat-session-status');
  const sessionStatOutlet = document.getElementById('stat-outlet-name');
  const sessionInfoContainer = document.getElementById('session-info-details');

  try {
    const startTime = performance.now();
    const res = await apiFetch('/api/v1/auth/status');
    const latency = Math.round(performance.now() - startTime);

    const latencyEl = document.getElementById('stat-gateway-latency');
    if (latencyEl) {
      latencyEl.textContent = `${latency} ms`;
    }

    const data: AuthStatusResponse = await res.json();
    isSessionConnected = Boolean(data.connected && data.session);

    if (isSessionConnected && data.session) {
      if (badge && badgeText) {
        badge.className = 'status-pill online';
        badgeText.textContent = data.user?.username
          ? `GoBiz Aktif (${data.user.username})`
          : 'GoBiz Aktif';
      }
      if (sessionStatStatus) sessionStatStatus.textContent = 'Aktif';
      if (sessionStatOutlet) {
        sessionStatOutlet.textContent =
          data.session.outlet_name || data.session.email || data.session.phone_number || 'Merchant GoBiz';
      }

      if (sessionInfoContainer) {
        const outlet = data.session.outlet_name || 'Merchant GoBiz';
        const owner = data.session.owner_name || '-';
        const phone = data.session.phone_number || '-';
        const email = data.session.email || '-';
        const merchantId = data.session.merchant_id || '-';
        const address = data.session.outlet_address || '-';
        const kyc = data.session.kyc_status ? `${data.session.kyc_status.toUpperCase()} (Terverifikasi)` : 'Terverifikasi';
        const featureList = (data.session.features || []).map((f: any) => f.product_type || f.product_name).join(', ') || 'GO-PAY STATIC QR';
        const expiresAt = data.session.expires_at
          ? new Date(data.session.expires_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })
          : '-';

        sessionInfoContainer.innerHTML = `
          <div class="session-stat-grid">
            <div class="stat-item">
              <span class="stat-label">Nama Toko / Outlet</span>
              <span class="stat-value" style="color: #38bdf8; font-weight: 700;">${escapeHtml(outlet)}</span>
            </div>
            <div class="stat-item">
              <span class="stat-label">Pemilik Akun</span>
              <span class="stat-value">${escapeHtml(owner)}</span>
            </div>
            <div class="stat-item">
              <span class="stat-label">Merchant ID</span>
              <span class="stat-value" style="font-family: var(--font-mono);">${escapeHtml(merchantId)}</span>
            </div>
            <div class="stat-item">
              <span class="stat-label">Email Terdaftar</span>
              <span class="stat-value">${escapeHtml(email)}</span>
            </div>
            <div class="stat-item">
              <span class="stat-label">Nomor Terdaftar</span>
              <span class="stat-value">${escapeHtml(phone)}</span>
            </div>
            <div class="stat-item">
              <span class="stat-label">Status KYC</span>
              <span class="stat-value" style="color: #34d399;">${escapeHtml(kyc)}</span>
            </div>
            <div class="stat-item full-width">
              <span class="stat-label">Layanan Pembayaran</span>
              <span class="stat-value">${escapeHtml(featureList)}</span>
            </div>
            <div class="stat-item full-width">
              <span class="stat-label">Alamat Outlet</span>
              <span class="stat-value" style="font-size: 12px; font-weight: normal; color: var(--text-muted); line-height: 1.4;">${escapeHtml(address)}</span>
            </div>
            <div class="stat-item full-width">
              <span class="stat-label">Kedaluwarsa Sesi</span>
              <span class="stat-value">${escapeHtml(expiresAt)}</span>
            </div>
          </div>

          <div class="session-actions-row">
            <button type="button" class="btn outline small" id="btn-refresh-session-token">
              <span>Perbarui Token</span>
            </button>

            <button type="button" class="btn outline small" id="btn-refresh-session-profile">
              <span>Segarkan Data GoBiz</span>
            </button>

            <button type="button" class="btn danger-outline small" id="btn-logout-session">
              <span>Putuskan Sesi</span>
            </button>
          </div>
          ${
            data.health?.rate_limited_until && data.health.rate_limited_until > Date.now()
              ? `<p style="margin-top: 10px; font-size: 12px; color: var(--warning, #fbbf24);">Jeda anti-ban GoBiz aktif sementara hingga ${escapeHtml(new Date(data.health.rate_limited_until).toLocaleTimeString('id-ID'))} untuk melindungi akun.</p>`
              : ''
          }
        `;

        const btnRefreshToken = document.getElementById('btn-refresh-session-token');
        btnRefreshToken?.addEventListener('click', async () => {
          btnRefreshToken.setAttribute('disabled', 'true');
          btnRefreshToken.textContent = 'Memperbarui...';
          try {
            const r = await apiFetch('/api/v1/auth/refresh', { method: 'POST' });
            const d = await r.json();
            if (r.ok && d.success) {
              showToast('Token sesi GoBiz berhasil diperbarui tanpa OTP', 'success');
              await refreshAllDashboardData();
            } else {
              showToast(d.error || 'Gagal memperbarui token sesi', 'error');
            }
          } catch {
            showToast('Gangguan jaringan saat memperbarui token', 'error');
          } finally {
            btnRefreshToken?.removeAttribute('disabled');
          }
        });

        const btnRefreshProfile = document.getElementById('btn-refresh-session-profile');
        btnRefreshProfile?.addEventListener('click', async () => {
          btnRefreshProfile.setAttribute('disabled', 'true');
          btnRefreshProfile.textContent = 'Menyinkronkan...';
          try {
            const r = await apiFetch('/api/v1/auth/refresh-profile', { method: 'POST' });
            const d = await r.json();
            if (r.ok && d.success) {
              showToast('Data merchant GoBiz berhasil diperbarui', 'success');
              await refreshAllDashboardData();
            } else {
              showToast(d.error || 'Gagal menyinkronkan profil', 'error');
            }
          } catch {
            showToast('Gangguan jaringan saat menyinkronkan', 'error');
          } finally {
            btnRefreshProfile?.removeAttribute('disabled');
          }
        });

        const btnLogout = document.getElementById('btn-logout-session');
        btnLogout?.addEventListener('click', async () => {
          if (!confirm('Apakah Anda yakin ingin memutuskan sesi GoBiz ini?')) return;
          try {
            const r = await apiFetch('/api/v1/auth/logout', { method: 'POST' });
            if (r.ok) {
              showToast('Sesi GoBiz berhasil diputuskan', 'info');
              await refreshAllDashboardData();
            }
          } catch {
            showToast('Gagal memutuskan sesi', 'error');
          }
        });
      }
    } else {
      const needsRelogin = Boolean((data as any).needs_relogin);

      if (badge && badgeText) {
        badge.className = needsRelogin ? 'status-pill warning' : 'status-pill offline';
        badgeText.textContent = needsRelogin ? 'Perlu Login Ulang' : 'Belum Terhubung';
      }
      if (sessionStatStatus) sessionStatStatus.textContent = needsRelogin ? 'Sesi Kedaluwarsa' : 'Offline';
      if (sessionStatOutlet) sessionStatOutlet.textContent = needsRelogin ? 'Perlu Login Ulang' : 'Belum Terhubung';

      if (sessionInfoContainer) {
        if (needsRelogin) {
          sessionInfoContainer.innerHTML = `
            <div class="template-banner warning" style="margin: 0 0 16px; border-radius: 8px;">
              <div class="template-banner-text">
                <strong>Sesi GoBiz Kedaluwarsa</strong><br>
                Token otentikasi sudah tidak valid dan tidak dapat diperbarui otomatis. Silakan login ulang menggunakan email &amp; password atau nomor GoBiz Anda di formulir di bawah ini.
              </div>
            </div>
            <div class="empty-state" style="padding: 8px 12px;">
              <button type="button" class="btn outline small" id="btn-recover-session-token" style="margin-top: 8px;">
                <span>Coba Pulihkan Tanpa OTP</span>
              </button>
            </div>
          `;

          const btnRecoverToken = document.getElementById('btn-recover-session-token');
          btnRecoverToken?.addEventListener('click', async () => {
            btnRecoverToken.setAttribute('disabled', 'true');
            btnRecoverToken.textContent = 'Memulihkan sesi...';
            try {
              const r = await apiFetch('/api/v1/auth/refresh', { method: 'POST' });
              const d = await r.json();
              if (r.ok && d.success) {
                showToast('Sesi GoBiz berhasil dipulihkan tanpa OTP', 'success');
                await refreshAllDashboardData();
              } else {
                showToast(d.error || 'Sesi tidak dapat dipulihkan otomatis, silakan login ulang', 'error');
              }
            } catch {
              showToast('Gangguan jaringan saat memulihkan sesi', 'error');
            } finally {
              btnRecoverToken?.removeAttribute('disabled');
            }
          });
        } else {
          sessionInfoContainer.innerHTML = `
            <div class="empty-state" style="padding: 24px 12px;">
              <p style="color: var(--text-muted); font-size: 13px;">
                Sesi merchant GoBiz belum terhubung. Masuk menggunakan Email &amp; Password atau Nomor Handphone di formulir sebelah untuk menghubungkan atau menambah sesi GoBiz Anda.
              </p>
            </div>
          `;
        }
      }
    }
  } catch {
    isSessionConnected = false;
    if (badge && badgeText) {
      badge.className = 'status-pill offline';
      badgeText.textContent = 'Server Offline';
    }
    if (sessionStatStatus) sessionStatStatus.textContent = 'Gangguan';
    if (sessionStatOutlet) sessionStatOutlet.textContent = 'Server Offline';

    if (sessionInfoContainer) {
      sessionInfoContainer.innerHTML = `
        <div class="empty-state" style="padding: 24px 12px;">
          <p style="color: var(--danger);">Tidak dapat terhubung ke server API KaiGoBiz.</p>
        </div>
      `;
    }
  }
}

/* ==========================================================================
   Metrics & Transactions
   ========================================================================== */
function updateMetrics() {
  const volumeEl = document.getElementById('stat-total-volume');
  const txCountEl = document.getElementById('stat-tx-count');
  const badgeCountEl = document.getElementById('tx-count-badge');
  const ratioEl = document.getElementById('stat-success-ratio');

  const completed = allTransactions.filter((tx) => tx.status === 'COMPLETED');
  const totalVolume = completed.reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0);

  if (volumeEl) volumeEl.textContent = `Rp ${totalVolume.toLocaleString('id-ID')}`;
  if (txCountEl) txCountEl.textContent = allTransactions.length.toString();
  if (badgeCountEl) badgeCountEl.textContent = allTransactions.length.toString();
  if (ratioEl) ratioEl.textContent = `${completed.length} Berhasil`;
}

function renderTransactions() {
  const container = document.getElementById('tx-table-container');
  if (!container) return;

  const filtered = allTransactions.filter((tx) => {
    const matchesFilter = currentFilter === 'ALL' || tx.status === currentFilter;
    const query = searchQuery.toLowerCase();
    const matchesSearch =
      !query ||
      tx.id.toLowerCase().includes(query) ||
      (tx.description && tx.description.toLowerCase().includes(query));
    return matchesFilter && matchesSearch;
  });

  if (filtered.length === 0) {
    const isSearching = searchQuery.trim().length > 0 || currentFilter !== 'ALL';

    if (isSearching) {
      container.innerHTML = `
        <div class="empty-state">
          <p>Tidak ditemukan mutasi yang cocok dengan kriteria pencarian.</p>
        </div>
      `;
      return;
    }

    if (!isSessionConnected) {
      container.innerHTML = `
        <div class="empty-state" style="padding: 40px 24px;">
          <p style="font-weight: 600; color: var(--text-main); font-size: 15px; margin-top: 4px;">Sesi GoBiz Belum Terhubung</p>
          <p style="max-width: 440px; font-size: 13px; color: var(--text-muted); line-height: 1.6;">
            Mutasi transaksi ditarik langsung secara riil dari akun GoBiz aktif. Masuk ke akun GoBiz Anda pada tab Sesi GoBiz untuk mulai menyinkronkan data mutasi riil.
          </p>
          <button type="button" class="btn primary small" id="btn-goto-session" style="margin-top: 10px;">
            <span>Hubungkan Sesi GoBiz</span>
          </button>
        </div>
      `;
      document.getElementById('btn-goto-session')?.addEventListener('click', () => {
        switchTab('session');
        window.location.hash = 'session';
      });
      return;
    }

    container.innerHTML = `
      <div class="empty-state">
        <p style="font-weight: 600; color: var(--text-main);">Belum Ada Riwayat Mutasi</p>
        <p style="max-width: 380px; font-size: 13px; color: var(--text-muted);">
          Sesi GoBiz aktif. Mutasi akan muncul secara otomatis saat pembayaran QRIS pelanggan berhasil diterima.
        </p>
      </div>
    `;
    return;
  }

  const rowsHtml = filtered
    .map((tx) => {
      const safeStatus = String(tx.status || 'PENDING').toUpperCase();
      const statusClass = ['completed', 'pending', 'failed'].includes(safeStatus.toLowerCase())
        ? safeStatus.toLowerCase()
        : 'pending';
      const formattedAmount = `Rp ${Number(tx.amount).toLocaleString('id-ID')}`;
      const dateStr = tx.timestamp ? new Date(tx.timestamp).toLocaleString('id-ID') : '-';

      return `
        <tr>
          <td><span class="tx-id">${escapeHtml(tx.id)}</span></td>
          <td><span class="tx-amount">${escapeHtml(formattedAmount)}</span></td>
          <td>${escapeHtml(tx.description || 'GoPay QRIS Payment')}</td>
          <td style="color: var(--text-dim);">${escapeHtml(dateStr)}</td>
          <td><span class="tx-status-badge ${statusClass}">${escapeHtml(safeStatus)}</span></td>
        </tr>
      `;
    })
    .join('');

  container.innerHTML = `
    <table class="tx-table">
      <thead>
        <tr>
          <th>ID Transaksi</th>
          <th>Nominal</th>
          <th>Deskripsi</th>
          <th>Waktu</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  `;
}

async function fetchTransactions() {
  const container = document.getElementById('tx-table-container');
  const refreshBtn = document.getElementById('refresh-tx-btn');
  const refreshIcon = refreshBtn?.querySelector('.icon-refresh');

  if (refreshBtn) refreshBtn.setAttribute('disabled', 'true');
  if (refreshIcon) refreshIcon.classList.add('spin');

  try {
    const res = await apiFetch('/api/v1/transactions');
    const data = await res.json();
    allTransactions = (data.transactions || []).filter((tx: TransactionItem) => !tx.id.startsWith('tx_reconcile'));
    updateMetrics();
    renderTransactions();
  } catch {
    if (container) {
      container.innerHTML = `
        <div class="empty-state">
          <p style="color: var(--danger);">Gagal memuat mutasi transaksi. Pastikan koneksi ke server API aktif.</p>
        </div>
      `;
    }
  } finally {
    if (refreshBtn) refreshBtn.removeAttribute('disabled');
    if (refreshIcon) refreshIcon.classList.remove('spin');
  }
}

function initTransactionListeners() {
  const searchInput = document.getElementById('tx-search-input') as HTMLInputElement;
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value.trim();
      renderTransactions();
    });
  }

  const filterBtns = document.querySelectorAll<HTMLButtonElement>('.filter-btn[data-filter]');
  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      filterBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentFilter = btn.getAttribute('data-filter') || 'ALL';
      renderTransactions();
    });
  });

  document.getElementById('refresh-tx-btn')?.addEventListener('click', () => {
    fetchTransactions();
  });
}

/* ==========================================================================
   TAB 1: Dynamic QRIS Studio
   ========================================================================== */
function initQrisStudio() {
  const orderInput = document.getElementById('order-id-input') as HTMLInputElement;
  const amountInput = document.getElementById('amount-input') as HTMLInputElement;
  const expirySelect = document.getElementById('expiry-select') as HTMLSelectElement;
  const btnRandomOrder = document.getElementById('btn-random-order');
  const btnGenerate = document.getElementById('btn-generate-qris') as HTMLButtonElement;
  const btnLaunchWidget = document.getElementById('btn-launch-widget');

  const previewOrderLabel = document.getElementById('preview-order-label');
  const previewAmountLabel = document.getElementById('preview-amount-label');
  const previewQrImage = document.getElementById('preview-qr-image') as HTMLImageElement;
  const previewPlaceholder = document.getElementById('preview-qr-placeholder');
  const previewRawString = document.getElementById('preview-raw-string');
  const btnCopyPayload = document.getElementById('btn-copy-payload') as HTMLButtonElement;
  const btnDownloadQr = document.getElementById('btn-download-qr') as HTMLButtonElement;
  const previewStatusTag = document.getElementById('preview-status-tag');
  const previewTimerBadge = document.getElementById('preview-timer-badge');
  const previewTimerText = document.getElementById('preview-timer-text');
  const btnOpenCheckout = document.getElementById('btn-open-checkout') as HTMLAnchorElement;

  const uniqueCodeToggle = document.getElementById('unique-code-toggle') as HTMLInputElement;
  const uniqueCodeConfig = document.getElementById('unique-code-config') as HTMLDivElement;
  const uniqueCodeTypeSelect = document.getElementById('unique-code-type') as HTMLSelectElement;
  const uniqueCodeMaxInput = document.getElementById('unique-code-max') as HTMLInputElement;
  const previewUniqueBadge = document.getElementById('preview-unique-badge') as HTMLDivElement;

  uniqueCodeToggle?.addEventListener('change', () => {
    if (uniqueCodeConfig) {
      uniqueCodeConfig.style.display = uniqueCodeToggle.checked ? 'block' : 'none';
    }
  });

  const templateBadge = document.getElementById('template-status-badge');
  const templateWarning = document.getElementById('template-warning-banner');
  const templateDetailsRow = document.getElementById('template-details-row');
  const tplMerchantName = document.getElementById('tpl-merchant-name');
  const tplMerchantNmid = document.getElementById('tpl-merchant-nmid');
  const tplMerchantCity = document.getElementById('tpl-merchant-city');
  const templateCollapsible = document.getElementById('template-form-collapsible');
  const btnToggleTemplate = document.getElementById('btn-toggle-template-edit');
  const templateStringInput = document.getElementById('template-string-input') as HTMLTextAreaElement;
  const qrisImageFile = document.getElementById('qris-image-file') as HTMLInputElement;
  const btnUploadQrImg = document.getElementById('btn-upload-qr-img');
  const btnSaveTemplate = document.getElementById('btn-save-template');

  async function loadTemplateInfo() {
    try {
      const res = await apiFetch('/api/v1/payment/template');
      const data = await res.json();
      if (!res.ok || !data.success) return;

      const isDefault = data.isDefault;
      const details = data.details || {};

      if (templateBadge) {
        if (isDefault) {
          templateBadge.className = 'template-badge dummy';
          templateBadge.textContent = 'Template Bawaan (Dummy)';
        } else {
          templateBadge.className = 'template-badge verified';
          templateBadge.textContent = 'QRIS Merchant Terverifikasi';
        }
      }

      if (templateWarning) {
        templateWarning.style.display = isDefault ? 'flex' : 'none';
      }

      if (templateDetailsRow) {
        if (!isDefault && details.merchantName) {
          templateDetailsRow.style.display = 'flex';
          if (tplMerchantName) tplMerchantName.textContent = `Merchant: ${details.merchantName}`;
          if (tplMerchantNmid) tplMerchantNmid.textContent = `NMID: ${details.nmid || '-'}`;
          if (tplMerchantCity) tplMerchantCity.textContent = `Kota: ${details.merchantCity || '-'}`;
        } else {
          templateDetailsRow.style.display = 'none';
        }
      }

      if (templateStringInput && !templateStringInput.value) {
        templateStringInput.value = data.template || '';
      }
    } catch {}
  }

  btnToggleTemplate?.addEventListener('click', () => {
    if (!templateCollapsible) return;
    const isHidden = templateCollapsible.style.display === 'none' || !templateCollapsible.style.display;
    templateCollapsible.style.display = isHidden ? 'block' : 'none';
    if (btnToggleTemplate) {
      btnToggleTemplate.textContent = isHidden ? 'Tutup Formulir' : 'Ganti / Perbarui';
    }
  });

  async function decodeImageWithCanvas(file: File): Promise<string | null> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onerror = () => resolve(null);
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve(null);
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) return resolve(null);

          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          try {
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(imageData.data, canvas.width, canvas.height, {
              inversionAttempts: 'attemptBoth',
            });
            if (code && code.data) {
              const raw = code.data.trim();
              const idx = raw.indexOf('000201');
              return resolve(idx !== -1 ? raw.substring(idx) : raw);
            }
          } catch {}

          const maxDim = Math.max(canvas.width, canvas.height);
          if (maxDim > 1200) {
            const scale = 1000 / maxDim;
            canvas.width = Math.floor((img.naturalWidth || img.width) * scale);
            canvas.height = Math.floor((img.naturalHeight || img.height) * scale);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            try {
              const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const code = jsQR(imageData.data, canvas.width, canvas.height, {
                inversionAttempts: 'attemptBoth',
              });
              if (code && code.data) {
                const raw = code.data.trim();
                const idx = raw.indexOf('000201');
                return resolve(idx !== -1 ? raw.substring(idx) : raw);
              }
            } catch {}
          }

          resolve(null);
        };
        img.src = reader.result as string;
      };
      reader.readAsDataURL(file);
    });
  }

  async function processQrFile(file: File) {
    const origBtnHtml = btnUploadQrImg?.innerHTML || '';
    if (btnUploadQrImg) {
      btnUploadQrImg.setAttribute('disabled', 'true');
      btnUploadQrImg.innerHTML = '<span class="loading-spinner-inline" aria-hidden="true"></span> Memindai QR...';
    }

    try {
      const clientQr = await decodeImageWithCanvas(file);
      if (clientQr && clientQr.length > 20) {
        if (templateStringInput) templateStringInput.value = clientQr;
        if (templateCollapsible) {
          templateCollapsible.style.display = 'block';
          if (btnToggleTemplate) btnToggleTemplate.textContent = 'Tutup Formulir';
        }
        showToast('QRIS berhasil dideteksi langsung di browser! Klik Simpan & Aktifkan.', 'success');
        if (btnUploadQrImg) {
          btnUploadQrImg.removeAttribute('disabled');
          btnUploadQrImg.innerHTML = origBtnHtml;
        }
        return;
      }

      const reader = new FileReader();
      reader.onload = async () => {
        const imageBase64 = reader.result as string;
        try {
          const res = await apiFetch('/api/v1/payment/decode-qr', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ imageBase64 }),
          });
          const result = await res.json();
          const decodedQr = result.qrString || result.qrisString;
          if (res.ok && result.success && decodedQr) {
            if (templateStringInput) templateStringInput.value = decodedQr;
            if (templateCollapsible) {
              templateCollapsible.style.display = 'block';
              if (btnToggleTemplate) btnToggleTemplate.textContent = 'Tutup Formulir';
            }
            const merchant = result.details?.merchantName ? ` (${result.details.merchantName})` : '';
            showToast(`QRIS berhasil dideteksi${merchant}! Klik Simpan & Aktifkan.`, 'success');
          } else {
            showToast(result.error || 'Gagal membaca kode QR dari gambar tersebut', 'error');
          }
        } catch {
          showToast('Terjadi kesalahan saat menghubungi server untuk memproses gambar QR', 'error');
        } finally {
          if (btnUploadQrImg) {
            btnUploadQrImg.removeAttribute('disabled');
            btnUploadQrImg.innerHTML = origBtnHtml;
          }
          if (qrisImageFile) qrisImageFile.value = '';
        }
      };
      reader.readAsDataURL(file);
    } catch {
      showToast('Gagal memproses file gambar QR', 'error');
      if (btnUploadQrImg) {
        btnUploadQrImg.removeAttribute('disabled');
        btnUploadQrImg.innerHTML = origBtnHtml;
      }
    }
  }

  btnUploadQrImg?.addEventListener('click', () => {
    qrisImageFile?.click();
  });

  qrisImageFile?.addEventListener('change', () => {
    const file = qrisImageFile.files?.[0];
    if (file) {
      processQrFile(file);
    }
  });

  btnSaveTemplate?.addEventListener('click', async () => {
    const templateVal = templateStringInput?.value.trim();
    if (!templateVal) {
      showToast('Masukkan string QRIS statis terlebih dahulu', 'error');
      return;
    }

    const origSaveText = btnSaveTemplate.textContent;
    btnSaveTemplate.setAttribute('disabled', 'true');
    btnSaveTemplate.textContent = 'Menyimpan...';

    try {
      const res = await apiFetch('/api/v1/payment/template', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template: templateVal }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(data.message || 'Template QRIS berhasil diaktifkan', 'success');
        if (templateCollapsible) templateCollapsible.style.display = 'none';
        if (btnToggleTemplate) btnToggleTemplate.textContent = 'Ganti / Perbarui';
        await loadTemplateInfo();
      } else {
        showToast(data.error || 'Gagal menyimpan template QRIS', 'error');
      }
    } catch {
      showToast('Gagal menghubungi server untuk menyimpan template', 'error');
    } finally {
      btnSaveTemplate.removeAttribute('disabled');
      btnSaveTemplate.textContent = origSaveText;
    }
  });

  loadTemplateInfo();

  function generateRandomOrderId() {
    const timestamp = Date.now().toString().slice(-6);
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `INV-${timestamp}-${rand}`;
  }

  if (orderInput && !orderInput.value) {
    orderInput.value = generateRandomOrderId();
  }

  btnRandomOrder?.addEventListener('click', () => {
    if (orderInput) orderInput.value = generateRandomOrderId();
  });

  document.querySelectorAll<HTMLButtonElement>('.btn-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const amount = btn.getAttribute('data-amount');
      if (amountInput && amount) {
        amountInput.value = amount;
      }
    });
  });

  function clearActivePaymentTimers() {
    if (activeCountdownInterval) {
      clearInterval(activeCountdownInterval);
      activeCountdownInterval = null;
    }
    if (activePollInterval) {
      clearInterval(activePollInterval);
      activePollInterval = null;
    }
  }

  function handlePaymentExpired() {
    clearActivePaymentTimers();
    localStorage.removeItem('kaigobiz_active_payment');

    if (previewStatusTag) {
      previewStatusTag.className = 'status-tag expired';
      previewStatusTag.textContent = 'Kedaluwarsa';
    }
    if (previewTimerBadge) previewTimerBadge.style.display = 'none';
    if (previewQrImage && previewPlaceholder) {
      previewQrImage.classList.remove('visible');
      previewPlaceholder.classList.remove('hidden');
      previewPlaceholder.innerHTML = `
        <span style="color: var(--danger); font-weight: 700;">Waktu Pembayaran Habis</span>
        <span style="font-size: 11px; color: var(--text-dim);">Kode QR telah kedaluwarsa otomatis</span>
      `;
    }
    if (btnDownloadQr) btnDownloadQr.setAttribute('disabled', 'true');
    if (btnCopyPayload) btnCopyPayload.setAttribute('disabled', 'true');
    if (btnOpenCheckout) btnOpenCheckout.style.display = 'none';
  }

  function handlePaymentPaid(data: any) {
    clearActivePaymentTimers();
    localStorage.removeItem('kaigobiz_active_payment');

    if (previewStatusTag) {
      previewStatusTag.className = 'status-tag paid';
      previewStatusTag.textContent = 'Berhasil Dibayar';
    }
    if (previewTimerBadge) previewTimerBadge.style.display = 'none';
    showToast(`Pembayaran Sukses: Order ${data.orderId || 'transaksi'} telah terverifikasi!`, 'success');
    fetchTransactions();
  }

  function startCountdown(expiresAtStr: string) {
    if (previewTimerBadge) previewTimerBadge.style.display = 'inline-flex';

    function tick() {
      const expiresTime = new Date(expiresAtStr).getTime();
      const diff = Math.max(0, Math.floor((expiresTime - Date.now()) / 1000));

      if (diff <= 0) {
        if (previewTimerText) previewTimerText.textContent = '00:00';
        handlePaymentExpired();
        return;
      }

      const mins = Math.floor(diff / 60).toString().padStart(2, '0');
      const secs = (diff % 60).toString().padStart(2, '0');
      if (previewTimerText) previewTimerText.textContent = `${mins}:${secs}`;

      if (diff <= 60) {
        previewTimerBadge?.classList.add('urgent');
      } else {
        previewTimerBadge?.classList.remove('urgent');
      }
    }

    tick();
    activeCountdownInterval = setInterval(tick, 1000);
  }

  function startStatusPolling(paymentId: string) {
    let pollInFlight = false;
    activePollInterval = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const res = await apiFetch(`/api/v1/payment/status/${encodeURIComponent(paymentId)}`);
        const data = await res.json();
        if (data.status === 'PAID') {
          handlePaymentPaid(data);
        } else if (data.status === 'EXPIRED') {
          handlePaymentExpired();
        }
      } catch {} finally {
        pollInFlight = false;
      }
    }, 2500);
  }

  function displayPaymentInPreview(payment: {
    paymentId: string;
    orderId: string;
    amount: number;
    rawAmount?: number;
    uniqueCode?: number;
    qrisString: string;
    qrisQrUrl: string;
    expiresAt: string;
    status?: string;
  }) {
    clearActivePaymentTimers();

    currentQrisPayload = payment.qrisString;
    currentQrisDataUrl = payment.qrisQrUrl;

    if (previewOrderLabel) previewOrderLabel.textContent = payment.orderId;
    if (previewAmountLabel) previewAmountLabel.textContent = `Rp ${Number(payment.amount).toLocaleString('id-ID')}`;

    if (previewUniqueBadge) {
      if (payment.uniqueCode && payment.uniqueCode > 0) {
        const raw = payment.rawAmount || payment.amount;
        const sign = payment.amount > raw ? '+' : '-';
        previewUniqueBadge.style.display = 'inline-block';
        previewUniqueBadge.textContent = `Termasuk kode unik ${sign}${payment.uniqueCode} (Nominal dasar: Rp ${Number(raw).toLocaleString('id-ID')})`;
      } else {
        previewUniqueBadge.style.display = 'none';
      }
    }

    if (previewStatusTag) {
      previewStatusTag.className = 'status-tag pending';
      previewStatusTag.textContent = 'Siap Dipindai';
    }

    if (previewQrImage && previewPlaceholder) {
      previewQrImage.src = payment.qrisQrUrl;
      previewQrImage.classList.add('visible');
      previewPlaceholder.classList.add('hidden');
    }

    if (previewRawString) {
      previewRawString.textContent = payment.qrisString;
    }

    if (btnCopyPayload) btnCopyPayload.removeAttribute('disabled');
    if (btnDownloadQr) btnDownloadQr.removeAttribute('disabled');

    if (btnOpenCheckout) {
      btnOpenCheckout.href = `/pay/${encodeURIComponent(payment.paymentId)}`;
      btnOpenCheckout.style.display = 'inline-flex';
    }

    localStorage.setItem(
      'kaigobiz_active_payment',
      JSON.stringify({
        paymentId: payment.paymentId,
        orderId: payment.orderId,
        amount: payment.amount,
        rawAmount: payment.rawAmount,
        uniqueCode: payment.uniqueCode,
        qrisString: payment.qrisString,
        qrisQrUrl: payment.qrisQrUrl,
        expiresAt: payment.expiresAt,
      })
    );

    startCountdown(payment.expiresAt);
    startStatusPolling(payment.paymentId);
  }

  async function restoreActivePaymentFromStorage() {
    try {
      const raw = localStorage.getItem('kaigobiz_active_payment');
      if (!raw) return;

      const saved = JSON.parse(raw);
      if (!saved || !saved.paymentId || !saved.expiresAt) return;

      const expiresTime = new Date(saved.expiresAt).getTime();
      if (expiresTime <= Date.now()) {
        localStorage.removeItem('kaigobiz_active_payment');
        return;
      }

      const res = await apiFetch(`/api/v1/payment/status/${encodeURIComponent(saved.paymentId)}`);
      const data = await res.json();

      if (data.status === 'PAID' || data.status === 'EXPIRED') {
        localStorage.removeItem('kaigobiz_active_payment');
        return;
      }

      displayPaymentInPreview({
        paymentId: saved.paymentId,
        orderId: data.orderId || saved.orderId,
        amount: data.amount || saved.amount,
        rawAmount: data.rawAmount || saved.rawAmount,
        uniqueCode: data.uniqueCode || saved.uniqueCode,
        qrisString: data.qrisString || saved.qrisString,
        qrisQrUrl: data.qrisQrUrl || saved.qrisQrUrl,
        expiresAt: data.expiresAt || saved.expiresAt,
      });
    } catch {}
  }

  const paymentForm = document.getElementById('create-payment-form') as HTMLFormElement;
  paymentForm?.addEventListener('submit', async (e) => {
    e.preventDefault();

    const orderId = orderInput?.value.trim() || generateRandomOrderId();
    const amount = Number(amountInput?.value);
    const expiry = Number(expirySelect?.value) || 5;
    const useUniqueCode = uniqueCodeToggle?.checked ?? false;
    const uniqueCodeType = (uniqueCodeTypeSelect?.value as 'ADD' | 'SUBTRACT') || 'ADD';
    const uniqueCodeMax = Number(uniqueCodeMaxInput?.value) || 250;

    if (!amount || amount <= 0) {
      showToast('Nominal harus lebih besar dari Rp 0', 'error');
      return;
    }

    if (btnGenerate) {
      btnGenerate.disabled = true;
      btnGenerate.innerHTML = '<span class="loading-spinner-inline" aria-hidden="true"></span> Menghasilkan QRIS...';
    }

    try {
      const res = await apiFetch('/api/v1/payment/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId,
          amount,
          expiryMinutes: expiry,
          useUniqueCode,
          uniqueCodeMax,
          uniqueCodeType,
        }),
      });

      const data = await res.json();

      if (res.ok && data.success) {
        displayPaymentInPreview({
          paymentId: data.paymentId,
          orderId: data.orderId,
          amount: data.amount,
          rawAmount: data.rawAmount,
          uniqueCode: data.uniqueCode,
          qrisString: data.qrisString,
          qrisQrUrl: data.qrisQrUrl,
          expiresAt: data.expiresAt,
        });

        const codeInfo = data.uniqueCode ? ` (Kode Unik: ${data.amount > data.rawAmount ? '+' : '-'}${data.uniqueCode})` : '';
        showToast(`QRIS dinamis berhasil dibuat untuk order ${data.orderId}${codeInfo}`, 'success');
      } else {
        showToast(data.error || 'Gagal menghasilkan QRIS', 'error');
      }
    } catch {
      showToast('Terjadi gangguan jaringan saat membuat QRIS', 'error');
    } finally {
      if (btnGenerate) {
        btnGenerate.disabled = false;
        btnGenerate.innerHTML = '<span>Generate &amp; Perbarui Preview</span>';
      }
    }
  });

  btnCopyPayload?.addEventListener('click', async () => {
    if (!currentQrisPayload) return;
    const ok = await copyTextToClipboard(currentQrisPayload);
    showToast(ok ? 'Payload string EMVCo berhasil disalin ke papan klip' : 'Gagal menyalin ke papan klip', ok ? 'success' : 'error');
  });

  btnDownloadQr?.addEventListener('click', () => {
    if (!currentQrisDataUrl) return;
    const link = document.createElement('a');
    link.download = `qris-${orderInput?.value.trim() || 'payment'}.png`;
    link.href = currentQrisDataUrl;
    link.click();
    showToast('Kode QRIS berhasil diunduh sebagai gambar PNG', 'success');
  });

  btnLaunchWidget?.addEventListener('click', () => {
    const orderId = orderInput?.value.trim() || generateRandomOrderId();
    const amount = Number(amountInput?.value);
    const expiry = Number(expirySelect?.value) || 5;
    const useUniqueCode = uniqueCodeToggle?.checked ?? false;
    const uniqueCodeType = (uniqueCodeTypeSelect?.value as 'ADD' | 'SUBTRACT') || 'ADD';
    const uniqueCodeMax = Number(uniqueCodeMaxInput?.value) || 250;

    if (!amount || amount <= 0) {
      showToast('Masukkan nominal pembayaran yang valid terlebih dahulu', 'error');
      return;
    }

    KaiGoBiz.checkout({
      endpoint: window.location.origin,
      orderId,
      amount,
      expiryMinutes: expiry,
      useUniqueCode,
      uniqueCodeMax,
      uniqueCodeType,
      onSuccess: (res) => {
        showToast(`Pembayaran Sukses: Order ${res.orderId || orderId}`, 'success');
        fetchTransactions();
      },
      onExpired: () => {
        showToast('Masa berlaku pembayaran telah berakhir', 'info');
      },
      onError: (err) => {
        showToast(`Gagal memproses widget: ${err.error || 'Terjadi kesalahan'}`, 'error');
      },
    });
  });

  restoreActivePaymentFromStorage();
}

/* ==========================================================================
   TAB 3: GoBiz Session (Email+Password & OTP Authentication)
   ========================================================================== */
function initSessionTab() {
  const otpMessage = document.getElementById('otp-message');
  const otpRequestForm = document.getElementById('otp-request-form') as HTMLFormElement;
  const otpVerifyForm = document.getElementById('otp-verify-form') as HTMLFormElement;
  const emailModeBtn = document.getElementById('login-mode-email-btn') as HTMLButtonElement | null;
  const phoneModeBtn = document.getElementById('login-mode-phone-btn') as HTMLButtonElement | null;
  const emailFields = document.getElementById('email-login-fields') as HTMLElement | null;
  const phoneFields = document.getElementById('phone-login-fields') as HTMLElement | null;
  const emailInput = document.getElementById('email-input') as HTMLInputElement | null;
  const passwordInput = document.getElementById('password-input') as HTMLInputElement | null;
  const phoneInput = document.getElementById('phone-input') as HTMLInputElement;
  const otpInput = document.getElementById('otp-input') as HTMLInputElement;
  const btnRequestOtp = document.getElementById('btn-request-otp') as HTMLButtonElement;
  const btnRequestOtpLabel = document.getElementById('btn-request-otp-label') as HTMLElement | null;
  const btnVerifyOtp = document.getElementById('btn-verify-otp') as HTMLButtonElement;
  const btnCancelOtp = document.getElementById('btn-cancel-otp');

  let currentMode: LoginMode = 'email';

  function setSubmitIdleText() {
    if (btnRequestOtpLabel) {
      btnRequestOtpLabel.textContent = currentMode === 'email' ? 'Masuk / Tambah Sesi Email' : 'Minta Kode OTP';
    } else if (btnRequestOtp) {
      btnRequestOtp.innerHTML = `<span>${currentMode === 'email' ? 'Masuk / Tambah Sesi Email' : 'Minta Kode OTP'}</span>`;
    }
  }

  function setSubmitLoadingText() {
    const loadingLabel = currentMode === 'email' ? 'Sedang Masuk...' : 'Memproses pengiriman OTP...';
    if (btnRequestOtpLabel) {
      btnRequestOtpLabel.innerHTML = `<span class="loading-spinner-inline" aria-hidden="true"></span> ${loadingLabel}`;
    } else if (btnRequestOtp) {
      btnRequestOtp.innerHTML = `<span class="loading-spinner-inline" aria-hidden="true"></span> ${loadingLabel}`;
    }
  }

  function setLoginMode(mode: LoginMode) {
    currentMode = mode;
    const isEmail = mode === 'email';

    emailModeBtn?.classList.toggle('active', isEmail);
    phoneModeBtn?.classList.toggle('active', !isEmail);

    if (emailFields) emailFields.style.display = isEmail ? 'block' : 'none';
    if (phoneFields) phoneFields.style.display = isEmail ? 'none' : 'block';

    if (emailInput) emailInput.required = isEmail;
    if (passwordInput) passwordInput.required = isEmail;
    if (phoneInput) phoneInput.required = !isEmail;

    if (otpVerifyForm) otpVerifyForm.style.display = 'none';
    setSubmitIdleText();
    hideOtpMessage();
  }

  emailModeBtn?.addEventListener('click', () => setLoginMode('email'));
  phoneModeBtn?.addEventListener('click', () => setLoginMode('phone'));

  function showOtpMessage(text: string, type: 'info' | 'error' | 'success') {
    if (otpMessage) {
      otpMessage.className = `message-banner ${type}`;
      otpMessage.textContent = text;
      otpMessage.style.display = 'block';
    }
  }

  function hideOtpMessage() {
    if (otpMessage) {
      otpMessage.style.display = 'none';
    }
  }

  otpRequestForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideOtpMessage();

    const bodyPayload: Record<string, unknown> = { force: true, setActive: true };

    if (currentMode === 'email') {
      const email = emailInput?.value.trim() || '';
      const password = passwordInput?.value || '';
      if (!email || !password) {
        showOtpMessage('Email dan password wajib diisi', 'error');
        return;
      }
      bodyPayload.email = email;
      bodyPayload.password = password;
    } else {
      const phone = phoneInput?.value.trim() || '';
      if (!phone) {
        showOtpMessage('Nomor handphone wajib diisi', 'error');
        return;
      }
      bodyPayload.phone = phone;
      currentPhone = phone;
    }

    if (btnRequestOtp) {
      btnRequestOtp.disabled = true;
      setSubmitLoadingText();
    }

    try {
      const res = await apiFetch('/api/v1/auth/request-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });

      const data = await res.json();

      if (res.ok && data.success && (data.session || data.authenticated || data.alreadyAuthenticated)) {
        if (passwordInput) passwordInput.value = '';
        if (otpVerifyForm) otpVerifyForm.style.display = 'none';
        if (otpInput) otpInput.value = '';
        const successMsg = data.message || 'Sesi GoBiz berhasil terhubung';
        showToast(successMsg, 'success');
        showOtpMessage(successMsg, 'success');
        await refreshAllDashboardData();
      } else if (res.ok && data.success && data.otpToken) {
        currentOtpToken = data.otpToken;
        const phone = String(bodyPayload.phone || currentPhone);
        currentPhone = phone;
        const channelText = data.channel ? ` melalui ${data.channel}` : '';
        const lengthText = data.otpLength ? ` (${data.otpLength} digit)` : '';
        showOtpMessage(`Kode OTP telah dikirimkan${channelText} ke nomor ${phone}${lengthText}. Masukkan kode verifikasi pada kolom berikut.`, 'success');
        if (otpInput && data.otpLength) {
          otpInput.placeholder = data.otpLength === 4 ? '1911' : '123456';
          otpInput.minLength = data.otpLength;
          otpInput.maxLength = data.otpLength;
        }
        if (otpVerifyForm) otpVerifyForm.style.display = 'block';
        if (otpInput) otpInput.focus();
      } else {
        showOtpMessage(data.error || 'Gagal memproses login GoBiz', 'error');
      }
    } catch {
      showOtpMessage('Terjadi gangguan jaringan saat menghubungi server autentikasi', 'error');
    } finally {
      if (btnRequestOtp) {
        btnRequestOtp.disabled = false;
        setSubmitIdleText();
      }
    }
  });

  otpVerifyForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideOtpMessage();

    const otp = otpInput?.value.trim();
    if (!otp || otp.length < 4 || otp.length > 6) {
      showOtpMessage('Masukkan kode OTP yang valid (4-6 digit angka)', 'error');
      return;
    }

    if (btnVerifyOtp) {
      btnVerifyOtp.disabled = true;
      btnVerifyOtp.innerHTML = '<span class="loading-spinner-inline" aria-hidden="true"></span> Memverifikasi sesi...';
    }

    try {
      const res = await apiFetch('/api/v1/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: currentPhone,
          otp,
          otpToken: currentOtpToken,
          setActive: true,
        }),
      });

      const data = await res.json();

      if (res.ok && data.success) {
        showToast('Sesi merchant GoBiz berhasil terhubung dan tersimpan', 'success');
        showOtpMessage('Sesi GoBiz berhasil terverifikasi dan aktif.', 'success');
        if (otpVerifyForm) otpVerifyForm.style.display = 'none';
        if (otpInput) otpInput.value = '';
        await refreshAllDashboardData();
      } else {
        showOtpMessage(data.error || 'Verifikasi OTP tidak berhasil. Periksa kembali kode Anda.', 'error');
      }
    } catch {
      showOtpMessage('Terjadi gangguan jaringan saat memverifikasi kode OTP', 'error');
    } finally {
      if (btnVerifyOtp) {
        btnVerifyOtp.disabled = false;
        btnVerifyOtp.innerHTML = '<span>Verifikasi &amp; Simpan Sesi</span>';
      }
    }
  });

  btnCancelOtp?.addEventListener('click', () => {
    if (otpVerifyForm) otpVerifyForm.style.display = 'none';
    hideOtpMessage();
  });

  setLoginMode('email');
}

/* ==========================================================================
   Header Utilities
   ========================================================================== */
async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }

  try {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-999999px';
    textArea.style.top = '-999999px';
    textArea.setAttribute('readonly', '');
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    const successful = document.execCommand('copy');
    document.body.removeChild(textArea);
    if (successful) return true;
  } catch {}

  return false;
}

function initHeaderControls() {
  const copyBtn = document.getElementById('copy-widget-url-btn');
  copyBtn?.addEventListener('click', async () => {
    const scriptTag = `<script src="${window.location.origin}/kaigobiz.js"></script>`;
    const ok = await copyTextToClipboard(scriptTag);
    showToast(ok ? 'Tag script widget <script> berhasil disalin' : 'Gagal menyalin tag script: ' + scriptTag, ok ? 'success' : 'error');
  });

  syncApiKeyButtonState();
  const apiKeyBtn = document.getElementById('api-key-config-btn');
  apiKeyBtn?.addEventListener('click', async () => {
    await openApiKeyModal({ verifyOnSave: true });
  });
}

/* ==========================================================================
   Initialization
   ========================================================================== */
document.addEventListener('DOMContentLoaded', async () => {
  initTabs();
  initHeaderControls();
  initTransactionListeners();
  initQrisStudio();
  initSessionTab();

  await refreshAllDashboardData();
});
