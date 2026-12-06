import { HttpError } from '../http.ts';
import { requestRateKey, takeRateLimit } from '../security/rate-limit.ts';

export async function takeChatbotRequestQuota(db: D1Database, request: Request, actor: { id: number } | null) {
  try {
    const network = await requestRateKey(request);
    // The network ceiling applies even when alternating between accounts or guest requests.
    await takeRateLimit(db, `chatbot:network:${network}`, 60, 60);
    if (actor) await takeRateLimit(db, `chatbot:account:${actor.id}`, 30, 60);
    else await takeRateLimit(db, `chatbot:guest:${network}`, 10, 60);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) throw error;
    // Local FAQs remain available, but quota storage outages must never unlock Gemini.
    return false;
  }
}

export async function takeGeminiQuota(db: D1Database) {
  try {
    await takeRateLimit(db, 'chatbot:gemini:minute', 20, 60);
    await takeRateLimit(db, 'chatbot:gemini:day', 300, 86_400);
    return true;
  } catch {
    // An exhausted upstream budget and unavailable quota storage both use local fallback.
    return false;
  }
}
