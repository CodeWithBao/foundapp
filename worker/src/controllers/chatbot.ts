import { jsonObject, success } from '../http.ts';
import { takeChatbotRequestQuota, takeGeminiQuota } from '../repositories/chatbot.ts';
import { chatbotBodyLimit, chatReply, geminiModel, parseChat, type GeminiConfig } from '../services/chatbot.ts';

export async function handleChatbot(
  request: Request,
  path: string,
  env: { DB: D1Database } & GeminiConfig,
  optionalActor: () => Promise<{ id: number } | null>,
): Promise<Response | undefined> {
  const status = path === '/api/v1/chatbot/status' && request.method === 'GET';
  const message = path === '/api/v1/chatbot/message' && request.method === 'POST';
  if (!status && !message) return;

  return handleChatbotRequest(request, env, status, optionalActor, actor => takeChatbotRequestQuota(env.DB, request, actor),
    () => takeGeminiQuota(env.DB));
}

export async function handleChatbotRequest(
  request: Request, config: GeminiConfig, status: boolean,
  optionalActor: () => Promise<{ id: number } | null>,
  requestQuota: (actor: { id: number } | null) => Promise<boolean>,
  geminiQuota: () => Promise<boolean>,
) {
  // The router's optional auth accepts missing credentials, not invalid credentials.
  const actor = await optionalActor();
  if (status) {
    return success({ configured: Boolean(config.GEMINI_API_KEY?.trim()), provider: 'gemini', model: geminiModel(config) },
      200, 'Chatbot status retrieved');
  }

  const hasRequestQuota = await requestQuota(actor);
  const input = parseChat(await jsonObject(request, chatbotBodyLimit));
  return success(await chatReply(config, input, request.signal, async () => hasRequestQuota && geminiQuota()),
    200, 'Thành công');
}
