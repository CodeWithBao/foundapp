import { jsonObject, success, failure, HttpError } from '../http.ts';
import { chatbotBodyLimit, chatReply, geminiModel, parseChat, type GeminiConfig } from '../services/chatbot.ts';

const quota = new Map<string, { count: number; reset: number }>();

export async function handlePostgresChatbot(request: Request, path: string, config: GeminiConfig) {
  const status = path === '/api/v1/chatbot/status' && request.method === 'GET';
  const message = path === '/api/v1/chatbot/message' && request.method === 'POST';
  if (!status && !message) return undefined;
  if (status) return success({ configured: Boolean(config.GEMINI_API_KEY?.trim()), provider: 'gemini', model: geminiModel(config) }, 200, 'Chatbot status retrieved');
  try {
    const key = request.headers.get('authorization') ?? request.headers.get('cf-connecting-ip') ?? 'anonymous';
    const now = Date.now();
    const entry = quota.get(key);
    if (!entry || entry.reset <= now) quota.set(key, { count: 1, reset: now + 60_000 });
    else if (entry.count >= 20) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh.');
    else entry.count++;
    const input = parseChat(await jsonObject(request, chatbotBodyLimit));
    return success(await chatReply(config, input, request.signal, async () => true), 200, 'Thành công');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
