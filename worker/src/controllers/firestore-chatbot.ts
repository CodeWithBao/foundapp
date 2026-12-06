import { HttpError } from '../http.ts';
import type { FirestoreAccounts } from '../repositories/firestore-accounts.ts';
import type { createFirestore, FirestoreWrite } from '../repositories/firestore.ts';
import type { Identity } from '../security/firebase.ts';
import { requestRateKey } from '../security/rate-limit.ts';
import type { GeminiConfig } from '../services/chatbot.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { handleChatbotRequest } from './chatbot.ts';

const collection = 'chatbot_rate_limits';
type Bucket = { key: string; seconds: number; limit: number };

async function take(db: ReturnType<typeof createFirestore>, buckets: Bucket[]) {
  const now = Math.floor(Date.now() / 1000);
  return db.transact(async tx => {
    const writes: FirestoreWrite[] = [];
    for (const { key, seconds, limit } of buckets) {
      const row = await db.get(collection, key, tx);
      const window = now - now % seconds;
      const last = row?.fields?.window_start;
      const hits = row?.fields?.hits;
      if (row && (!row.updateTime || !last || !('integerValue' in last) || !/^\d+$/.test(last.integerValue) ||
        !hits || !('integerValue' in hits) || !/^\d+$/.test(hits.integerValue))) throw new Error('Invalid quota bucket');
      const start = last && 'integerValue' in last ? Number(last.integerValue) : 0;
      const count = start >= window && hits && 'integerValue' in hits ? Number(hits.integerValue) : 0;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count)) throw new Error('Invalid quota bucket');
      if (count >= limit) return { result: false, writes: [] };
      writes.push({ update: { name: db.name(collection, key), fields: {
        window_start: { integerValue: String(Math.max(window, start)) }, hits: { integerValue: String(count + 1) },
      } }, currentDocument: row?.updateTime ? { updateTime: row.updateTime } : { exists: false } });
    }
    return { result: true, writes };
  });
}

export async function handleFirestoreChatbot(request: Request, path: string, db: ReturnType<typeof createFirestore>,
  accounts: FirestoreAccounts, config: GeminiConfig, identify: () => Promise<Identity>) {
  const status = path === '/api/v1/chatbot/status' && request.method === 'GET';
  const message = path === '/api/v1/chatbot/message' && request.method === 'POST';
  if (!status && !message) return;
  return handleChatbotRequest(request, config, status, async () => request.headers.has('authorization')
    ? requireFirestoreAccount(accounts, await identify()) : null, async actor => {
    const network = await requestRateKey(request);
    const accepted = await take(db, [
      { key: `network_${network}`, seconds: 60, limit: 60 },
      actor ? { key: `account_${actor.id}`, seconds: 60, limit: 30 } : { key: `guest_${network}`, seconds: 60, limit: 10 },
    ]).catch(() => null);
    if (accepted === false) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh. Vui lòng thử lại sau.');
    return accepted === true;
  }, () => take(db, [
    { key: 'gemini_minute', seconds: 60, limit: 20 }, { key: 'gemini_day', seconds: 86_400, limit: 300 },
  ]).catch(() => false));
}
