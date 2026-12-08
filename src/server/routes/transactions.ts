import { Hono } from 'hono';
import { getStorage } from '../../core/storage';
import { getSessionManager } from '../../core/session-manager';
import { createUserScopedStorage } from '../../core/user-auth';
import { GatewayUser } from '../../core/storage/storage.interface';
import { GoBizClient } from '../../core/gobiz-client';
import { syncGoBizTransactions } from '../../core/gobiz-sync';

const transactions = new Hono();
const baseStorage = getStorage();
const client = new GoBizClient();

function resolveTransactionContext(c: any) {
  const user = c.get?.('currentUser') as GatewayUser | undefined;
  const sessionId =
    c.get?.('currentSessionId') ||
    c.req.header('x-session-id')?.trim() ||
    c.req.query('sessionId')?.trim() ||
    user?.activeSessionId ||
    undefined;

  if (user) {
    return {
      user,
      sessionId,
      txStorage: createUserScopedStorage(baseStorage, user.id, sessionId),
      txManager: getSessionManager(baseStorage, { userId: user.id, sessionId }),
    };
  }

  return {
    user: null,
    sessionId: undefined,
    txStorage: baseStorage,
    txManager: getSessionManager(baseStorage),
  };
}

transactions.get('/', async (c) => {
  const { user, sessionId, txStorage, txManager } = resolveTransactionContext(c);

  const session = (await txManager.refreshIfNeeded()) || (await txManager.getSession());
  if (!session || txManager.isHardExpired(session) || txManager.needsRelogin) {
    const saved = (await txStorage.getTransactions()).filter((tx) => !tx.id.startsWith('tx_reconcile'));
    return c.json({
      success: true,
      connected: false,
      user: user ? { id: user.id, username: user.username, activeSessionId: user.activeSessionId } : null,
      sessionId: sessionId || null,
      count: saved.length,
      transactions: saved,
      message: 'Sesi GoBiz belum terhubung.',
    });
  }

  try {
    await syncGoBizTransactions(txStorage, txManager, client, {
      hoursBack: 72,
      maxPages: 4,
    });
    const all = (await txStorage.getTransactions()).filter((tx) => !tx.id.startsWith('tx_reconcile'));
    return c.json({
      success: true,
      connected: true,
      user: user ? { id: user.id, username: user.username, activeSessionId: user.activeSessionId } : null,
      sessionId: session.id || sessionId || null,
      count: all.length,
      transactions: all,
    });
  } catch (err: any) {
    const saved = (await txStorage.getTransactions()).filter((tx) => !tx.id.startsWith('tx_reconcile'));
    return c.json({
      success: false,
      connected: !txManager.needsRelogin,
      fallback: true,
      user: user ? { id: user.id, username: user.username, activeSessionId: user.activeSessionId } : null,
      sessionId: session.id || sessionId || null,
      count: saved.length,
      transactions: saved,
      error: 'Gagal mengambil mutasi langsung dari GoBiz: ' + (err.message || 'Jaringan bermasalah'),
    });
  }
});

export default transactions;
