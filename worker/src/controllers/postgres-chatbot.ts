import { jsonObject, success, failure, HttpError } from '../http.ts';
import { chatbotBodyLimit, chatReply, geminiModel, parseChat, type GeminiConfig } from '../services/chatbot.ts';

const quota = new Map<string, { count: number; reset: number }>();
const quotaWindow = 60_000;
const quotaLimit = 20;
const quotaMapLimit = 10_000;

function takeQuota(request: Request) {
  // Authorization is deliberately not used before token verification. Cloudflare's
  // connecting IP is the only request identity available to this public endpoint.
  const key = request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
  const now = Date.now();
  for (const [entryKey, entry] of quota) {
    if (entry.reset <= now) quota.delete(entryKey);
  }
  if (!quota.has(key) && quota.size >= quotaMapLimit) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh.');
  const entry = quota.get(key);
  if (!entry || entry.reset <= now) {
    quota.set(key, { count: 1, reset: now + quotaWindow });
    return;
  }
  if (entry.count >= quotaLimit) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh.');
  entry.count++;
}

export async function handlePostgresChatbot(request: Request, path: string, config: GeminiConfig) {
  const status = path === '/api/v1/chatbot/status' && request.method === 'GET';
  const message = path === '/api/v1/chatbot/message' && request.method === 'POST';
  if (!status && !message) return undefined;
  if (status) return success({ configured: Boolean(config.GEMINI_API_KEY?.trim()), provider: 'gemini', model: geminiModel(config) }, 200, 'Chatbot status retrieved');
  try {
    takeQuota(request);
    const input = parseChat(await jsonObject(request, chatbotBodyLimit));
    return success(await chatReply(config, input, request.signal, async () => true), 200, 'Thành công');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
