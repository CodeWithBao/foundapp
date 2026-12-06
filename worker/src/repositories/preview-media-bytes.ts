import { HttpError } from '../http.ts';

export const MAX_PREVIEW_IMAGE_BYTES = 1_500_000;
const validId = /^[0-9a-f]{32}$/;
const validChecksum = /^[0-9a-f]{64}$/;

export async function previewMediaChecksum(data: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function checkKey(id: string, sha256?: string) {
  if (!validId.test(id) || sha256 !== undefined && !validChecksum.test(sha256)) throw new Error('Invalid media storage key');
}

const collision = () => new HttpError(409, 'MEDIA_STORAGE_CONFLICT', 'Ảnh không còn khả dụng hoặc đã thay đổi.');

export function previewMediaBytes(db: D1Database) {
  const record = (id: string) => db.prepare('SELECT sha256, data IS NULL AS removed FROM preview_media_blobs WHERE id = ?')
    .bind(id).first<{ sha256: string; removed: number }>();
  return {
    async write(id: string, data: ArrayBuffer, checksum: string) {
      checkKey(id, checksum);
      if (!data.byteLength || data.byteLength > MAX_PREVIEW_IMAGE_BYTES) {
        throw new HttpError(413, 'IMAGE_TOO_LARGE', 'Ảnh phải có dung lượng không quá 1.500.000 byte.');
      }
      if (await previewMediaChecksum(data) !== checksum) throw collision();
      try {
        const result = await db.prepare(`INSERT INTO preview_media_blobs (id, sha256, data) VALUES (?, ?, ?)
          ON CONFLICT(id) DO NOTHING`).bind(id, checksum, data).run();
        if (result.meta.changes === 1) return;
      } catch (error) {
        if (error instanceof Error && error.message.includes('PREVIEW_MEDIA_QUOTA')) {
          throw new HttpError(409, 'MEDIA_QUOTA_EXCEEDED', 'Kho ảnh thử nghiệm đã đạt giới hạn 100 MB.');
        }
        throw error;
      }
      const existing = await record(id);
      if (!existing || existing.removed || existing.sha256 !== checksum) throw collision();
    },
    async read(id: string) {
      checkKey(id);
      const row = await db.prepare('SELECT sha256, data FROM preview_media_blobs WHERE id = ? AND data IS NOT NULL')
        .bind(id).first<{ sha256: string; data: number[] | ArrayBuffer }>();
      if (!row) return null;
      const data = row.data instanceof ArrayBuffer ? row.data : Uint8Array.from(row.data).buffer;
      if (!data.byteLength || data.byteLength > MAX_PREVIEW_IMAGE_BYTES || await previewMediaChecksum(data) !== row.sha256) {
        throw new HttpError(503, 'MEDIA_INTEGRITY_ERROR', 'Không thể đọc ảnh an toàn.');
      }
      return { data, checksum: row.sha256 };
    },
    async remove(id: string, checksum: string) {
      checkKey(id, checksum);
      const result = await db.prepare(`INSERT INTO preview_media_blobs (id, sha256, data) VALUES (?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET data = NULL
        WHERE preview_media_blobs.sha256 = excluded.sha256 AND preview_media_blobs.data IS NOT NULL`)
        .bind(id, checksum).run();
      if (result.meta.changes === 1) return;
      const existing = await record(id);
      if (!existing || !existing.removed || existing.sha256 !== checksum) throw collision();
    },
  };
}
