export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function success(data: unknown, status = 200, message?: string) {
  return Response.json({ success: true, data, ...(message ? { message } : {}) }, { status });
}

export function failure(error: HttpError) {
  return Response.json({ success: false, error: error.code, message: error.message }, { status: error.status });
}

export async function jsonObject(request: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Yêu cầu phải có định dạng JSON.');
  }
  if (Number(request.headers.get('content-length')) > maxBytes) throw tooLarge();
  if (!request.body) throw invalid();
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalid();
  } finally {
    reader.releaseLock();
  }
}

function tooLarge() {
  return new HttpError(413, 'REQUEST_TOO_LARGE', 'Yêu cầu vượt quá kích thước cho phép.');
}

function invalid() {
  return new HttpError(400, 'INVALID_REQUEST', 'Dữ liệu gửi lên không hợp lệ.');
}

export function field(value: unknown, max: number, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string') throw invalid();
  const text = value.trim();
  if ((!text && required) || [...text].length > max || /[\u0000-\u001f\u007f]/.test(text)) throw invalid();
  return text;
}

export function identifier(value: string) {
  if (!/^[1-9][0-9]{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid();
  return Number(value);
}
