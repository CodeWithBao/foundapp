import { prepareImageFile } from './selectedImages.js';

// D1 accepts 1,900,000 bytes in image_url. Leave headroom and budget for the
// base64 expansion and data URL prefix, not just the raw file size.
export const CHAT_IMAGE_MAX_BYTES = 1_800_000;
const RAW_BUDGET = Math.floor((CHAT_IMAGE_MAX_BYTES - 64) / 4) * 3;
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const INLINE_TYPES = /^image\/(?:jpeg|png|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/i;
const CONVERT_TYPES = /^image\/(?:heic|heif)$/i;
export const CHAT_IMAGE_ACCEPT = 'image/jpeg,image/png,image/gif,image/webp,image/avif,image/bmp,image/x-icon,image/vnd.microsoft.icon,image/heic,image/heif';

export function assertChatImageSize(image) {
  if (image && new TextEncoder().encode(image).length > CHAT_IMAGE_MAX_BYTES) {
    throw new Error('Ảnh đính kèm còn quá lớn. Vui lòng chọn ảnh nhỏ hơn.');
  }
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(new Error('Không thể đọc ảnh đã chọn.'));
    reader.readAsDataURL(file);
  });
}

export async function prepareChatImage(file, { compress = prepareImageFile, read = readDataUrl } = {}) {
  const inline = INLINE_TYPES.test(file?.type);
  if (!file || (!inline && !CONVERT_TYPES.test(file.type))) {
    throw new Error('Định dạng ảnh không hỗ trợ. Vui lòng chọn ảnh JPG, PNG, GIF hoặc WebP.');
  }
  if (!(file.size > 0)) throw new Error('Ảnh đã chọn bị rỗng.');
  if (file.size > MAX_SOURCE_BYTES) throw new Error('Kích thước ảnh tối đa 10 MB trước khi nén.');

  const output = inline && file.size <= RAW_BUDGET ? file
    : await compress({ file }, { uploadCap: RAW_BUDGET });
  if (!INLINE_TYPES.test(output.type) || !(output.size > 0) || output.size > RAW_BUDGET) {
    throw new Error('Không thể nén ảnh đính kèm. Vui lòng chọn ảnh nhỏ hơn.');
  }
  const url = await read(output);
  if (typeof url !== 'string' || !url.startsWith(`data:${output.type};base64,`)) {
    throw new Error('Không thể đọc ảnh đã chọn.');
  }
  assertChatImageSize(url);
  return url;
}
