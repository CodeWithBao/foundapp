import { jsonObject, success, failure, HttpError } from '../http.ts';
import { chatbotBodyLimit, chatReply, geminiModel, parseChat, type GeminiConfig } from '../services/chatbot.ts';
import type { PostgresDatabase } from '../repositories/postgres.ts';
import { searchPublicItems, itemSearchPlan, itemSearchReply } from '../services/chatbot-item-search.ts';
import { isGuarded } from '../services/chatbot.ts';

const quotaWindow = 60_000;
const quotaLimit = 20;
const testQuota = new Map<string, { count: number; reset: number }>();

async function takeQuota(db: PostgresDatabase | undefined, request: Request) {
  if (!db) {
    const key = request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
    const now = Date.now(); const previous = testQuota.get(key);
    if (!previous || previous.reset <= now) testQuota.set(key, { count: 1, reset: now + quotaWindow });
    else if (++previous.count > quotaLimit) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh.');
    return;
  }
  const key = request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
  const now = Date.now();
  const result = await db.query<{ hits: number }>(`INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, $2, 1)
    ON CONFLICT (key) DO UPDATE SET
      window_start = CASE WHEN rate_limits.window_start <= $2 - $3 THEN $2 ELSE rate_limits.window_start END,
      hits = CASE WHEN rate_limits.window_start <= $2 - $3 THEN 1 ELSE rate_limits.hits + 1 END
    RETURNING hits`, [`chatbot:${key}`, now, quotaWindow]);
  if (Number(result.rows[0]?.hits ?? quotaLimit + 1) > quotaLimit) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh.');
}

export async function handlePostgresChatbot(request: Request, path: string, config: GeminiConfig, db?: PostgresDatabase) {
  const status = path === '/api/v1/chatbot/status' && request.method === 'GET';
  const message = path === '/api/v1/chatbot/message' && request.method === 'POST';
  if (!status && !message) return undefined;
  if (status) return success({ configured: Boolean(config.GEMINI_API_KEY?.trim()), provider: 'gemini', model: geminiModel(config) }, 200, 'Chatbot status retrieved');
  try {
    await takeQuota(db, request);
    const input = parseChat(await jsonObject(request, chatbotBodyLimit));
    if (db && !isGuarded(input.message)) {
      const plan = itemSearchPlan(input.message, input.history.filter(turn => turn.role === 'user').flatMap(turn => turn.parts.map(part => part.text)));
      if (plan) {
        try {
          return success(itemSearchReply(plan, await searchPublicItems(db, plan)), 200, 'Thành công');
        } catch {
          throw new HttpError(503, 'ITEM_SEARCH_UNAVAILABLE', 'Chưa thể tra cứu vật phẩm. Vui lòng thử lại.');
        }
      }
    }
    return success(await chatReply(config, input, request.signal, async () => true), 200, 'Thành công');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
