import { STORAGE_KEYS } from '../constants';
import { withPendingOperation, operationDigest } from './pendingOperation';
import storageService from './storageService';
import apiClient, { getAuthSessionKey, withFallback } from './apiClient';
import { sessionChanged } from './firebaseSession';
import { createImageFingerprint } from '../utils/imageFingerprint';
import { MAX_IMAGES, normalizeImageOrder, prepareImageFile } from '../utils/selectedImages';
import { resolveLocationMapKey } from '../data/locations';

const delay = (ms = 300) => new Promise(r => setTimeout(r, ms));
const uploadBatches = new WeakMap();
const uploadOwners = new WeakMap();
const timeRanges = { '24h': 1, '7d': 7, '30d': 30 };

function captureItemSession(session = getAuthSessionKey()) {
  return () => {
    if (session !== getAuthSessionKey()) throw sessionChanged();
  };
}

async function fingerprintFile(file) {
  if (!file) return '';
  let source;
  try {
    source = URL.createObjectURL(file);
    return await createImageFingerprint(source);
  } catch {
    return '';
  } finally {
    if (source) URL.revokeObjectURL(source);
  }
}

function readItems(filters, options) {
  const params = new URLSearchParams();
  for (const key of ['status', 'type', 'category', 'location', 'category_id', 'location_id', 'search', 'page', 'limit', 'sort', 'date_from']) {
    if (filters[key] && (key === 'search' || filters[key] !== 'all')) params.set(key, filters[key]);
  }
  return apiClient.get(`/items${params.size ? `?${params}` : ''}`, options);
}

async function mockItems(filters) {
  await delay();
  let items = (storageService.get(STORAGE_KEYS.ITEMS) || []).map(normalizeItem);
  for (const key of ['status', 'type', 'category', 'location', 'category_id', 'location_id']) {
    if (filters[key] && filters[key] !== 'all') {
      items = items.filter(item => String(item[key]) === String(filters[key]));
    }
  }
  if (filters.search) {
    const search = filters.search.toLowerCase();
    items = items.filter(item => [item.title, item.description, item.brand, item.color, item.feature, item.category, item.location]
      .some(value => value?.toLowerCase().includes(search)));
  }
  if (filters.dateFrom) items = items.filter(item => item.date >= filters.dateFrom);
  if (filters.dateTo) items = items.filter(item => item.date <= filters.dateTo);
  if (filters.date_from) {
    const cutoff = Date.parse(filters.date_from);
    items = items.filter(item => Date.parse(item.date || item.createdAt) >= cutoff);
  }
  if (filters.excludeReturned) items = items.filter(item => item.status !== 'RETURNED');

  const newest = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (filters.sort === 'oldest') items.sort((a, b) => newest(b, a));
  else if (filters.sort === 'views') items.sort((a, b) => (b.views || 0) - (a.views || 0) || newest(a, b));
  else items.sort(newest);
  return items;
}

export function normalizeItem(item) {
  if (!item || typeof item !== 'object') return item;
  const locationName = typeof item.location === 'object' && item.location !== null
    ? item.location.name
    : (item.locationName || item.location || '');
  const categoryName = typeof item.category === 'object' && item.category !== null
    ? item.category.name
    : (item.categoryName || item.category || '');
  
  let images = [];
  if (Array.isArray(item.images)) {
    images = item.images.map(img => typeof img === 'object' && img !== null ? (img.image_url || img.imageUrl || '') : img).filter(Boolean);
  } else if (typeof item.images === 'string' && item.images.trim()) {
    try {
      const parsed = JSON.parse(item.images);
      images = Array.isArray(parsed) ? parsed : [item.images];
    } catch {
      images = [item.images];
    }
  }

  const feature = item.distinct_features ?? item.distinctFeatures ?? item.feature;
  const custody = item.custody_status ?? item.custodyStatus;
  const storage = item.current_storage_location ?? item.currentStorageLocation;
  return {
    ...item,
    ...(feature !== undefined && { feature, distinctFeatures: feature }),
    ...(custody !== undefined && { holdingStatus: custody, custodyStatus: custody }),
    ...(storage !== undefined && { currentStorageLocation: storage }),
    // ItemDetail treats storageLocation as verified office custody, not a finder declaration.
    ...(storage !== undefined && custody === 'handed_over' && { storageLocation: storage }),
    userId: item.userId ?? item.user_id ?? item.user?.id,
    location: locationName,
    locationName: locationName,
    category: categoryName,
    categoryName: categoryName,
    images: images,
    createdAt: item.createdAt || item.created_at,
    updatedAt: item.updatedAt || item.updated_at,
    imageFingerprint: item.imageFingerprint || item.image_fingerprint || '',
  };
}

const itemService = {
	async uploadSelectedImages(images, onUpdate) {
		const session = getAuthSessionKey();
		const assertCurrent = captureItemSession(session);
		const ordered = normalizeImageOrder(images || []);
		if (ordered.length > MAX_IMAGES) throw new Error(`Chỉ được tải tối đa ${MAX_IMAGES} ảnh.`);
		const results = new Array(ordered.length).fill(null);
		let cursor = 0;
		let fingerprint = '';

		const updateImage = (id, patch) => {
			assertCurrent();
			onUpdate?.(id, patch);
		};
		const worker = async () => {
			while (cursor < ordered.length) {
				assertCurrent();
				const index = cursor++;
				const image = ordered[index];
				if (image.status === 'success' && image.uploadedUrl) {
					uploadOwners.get(image.file)?.();
					if (index === 0) fingerprint = await fingerprintFile(image.file);
					assertCurrent();
					results[index] = image.uploadedUrl;
					continue;
				}
				try {
					updateImage(image.id, { status: 'compressing', progress: 0, error: undefined });
					const file = await prepareImageFile(image);
					assertCurrent();
					if (index === 0) fingerprint = await fingerprintFile(file);
					updateImage(image.id, { file, compressed: true, status: 'uploading', progress: 0 });
					const body = new FormData();
					body.append('image', file, file.name);
					const bytes = await file.arrayBuffer();
					assertCurrent();
					const digest = await operationDigest(bytes);
					assertCurrent();
					const uploaded = await withPendingOperation('upload', { digest, mime: file.type }, key => {
						assertCurrent();
						body.set('client_request_id', key);
						return apiClient.upload('/uploads', body, {
							onProgress: progress => {
								if (getAuthSessionKey() === session) updateImage(image.id, { status: 'uploading', progress });
							},
						});
					});
					assertCurrent();
					results[index] = uploaded.url;
					uploadOwners.set(file, assertCurrent);
					updateImage(image.id, {
						file,
						compressed: true,
						status: 'success',
						progress: 100,
						uploadedUrl: uploaded.url,
						error: undefined,
					});
				} catch (error) {
					assertCurrent();
					updateImage(image.id, {
						status: error.isUncertain ? 'uncertain' : 'error',
						progress: 0,
						error: error.isUncertain
							? 'Chưa xác minh được ảnh đã lưu hay chưa. Không tự tải lại để tránh tạo bản trùng.'
							: error.message,
					});
				}
			}
		};

		await Promise.all(Array.from({ length: Math.min(3, ordered.length) }, () => worker()));
		assertCurrent();
		if (results.some(url => !url)) {
			throw new Error('Có ảnh tải lên chưa thành công. Các ảnh đã tải vẫn được giữ lại để bạn thử lại riêng ảnh lỗi.');
		}
		// The report forms pass the same URL array straight back to createItem.
		uploadBatches.set(results, { assertCurrent, fingerprint });
		return results;
	},

	async deleteUploadedImage(url) {
		const match = String(url || '').match(/\/api\/v1\/uploads\/([a-f0-9]{32})$/i);
		if (!match) return;
		await apiClient.delete(`/uploads/${match[1]}`);
	},

  async getMapItems() {
    const assertCurrent = captureItemSession();
    const limit = 50;
    const first = await this.getItemsPage({ page: 1, limit });
    assertCurrent();
    const list = [...first.items];
    for (let page = 2; page <= Math.min(Math.ceil(first.total / limit), 20); page += 1) {
      const next = await this.getItemsPage({ page, limit });
      assertCurrent();
      list.push(...next.items);
    }
    return list;
  },

  async getItems(filters = {}) {
    const assertCurrent = captureItemSession();
    const items = await withFallback(async () => {
      const response = await readItems(filters);
      return (Array.isArray(response) ? response : (response?.items || [])).map(normalizeItem);
    }, () => mockItems(filters));
    assertCurrent();
    return items;
  },

  async getItemsPage({ page = 1, limit = 12, timeRange, ...filters } = {}, options) {
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Phân trang không hợp lệ');
    }
    const assertCurrent = captureItemSession();
    const days = Object.hasOwn(timeRanges, timeRange) ? timeRanges[timeRange] : null;
    // Keep the cutoff stable across pages within a minute.
    const dateFrom = days ? new Date(Math.floor(Date.now() / 60000) * 60000 - days * 86400000).toISOString() : undefined;
    const query = { ...filters, page, limit, date_from: dateFrom };
    const result = await withFallback(async () => {
      const response = await readItems(query, options);
      if (!Array.isArray(response?.items) || !Number.isSafeInteger(response.total) || response.total < 0
          || response.page !== page || response.limit !== limit) {
        throw new Error('Dữ liệu phân trang không hợp lệ');
      }
      return { items: response.items.map(normalizeItem), total: response.total, page, limit };
    }, async () => {
      const items = (await mockItems(query)).filter(item => !item.is_hidden && !item.isHidden && !item.deleted_at);
      const start = (page - 1) * limit;
      return { items: items.slice(start, start + limit), total: items.length, page, limit };
    });
    assertCurrent();
    return result;
  },

  async getItemById(id) {
    return withFallback(
      async () => {
        const res = await apiClient.get(`/items/${id}`);
        return normalizeItem(res);
      },
      async () => {
        await delay();
        const items = storageService.get(STORAGE_KEYS.ITEMS) || [];
        const item = items.find(i => i.id === id);
        if (!item) throw new Error('Không tìm thấy vật phẩm');
        // Increment views
        item.views = (item.views || 0) + 1;
        const idx = items.findIndex(i => i.id === id);
        items[idx] = item;
        storageService.set(STORAGE_KEYS.ITEMS, items);
        return normalizeItem(item);
      }
    );
  },

  async createItem(data) {
    // Creating a post must never silently fall back to browser data: after a
    // timeout the backend may already have committed the idempotent request.
    const assertCurrent = captureItemSession();
    const uploadBatch = uploadBatches.get(data.images);
    uploadBatch?.assertCurrent();
    let categoryId = Number(data.category_id || data.categoryId) || 0;
    let locationId = Number(data.location_id || data.locationId) || 0;

    if (!categoryId || !locationId) {
      const [catsRes, locsRes] = await Promise.all([
        apiClient.get('/categories').catch(() => []),
        apiClient.get('/locations').catch(() => []),
      ]);
      assertCurrent();
      const cats = Array.isArray(catsRes) ? catsRes : catsRes?.categories || [];
      const locs = Array.isArray(locsRes) ? locsRes : locsRes?.locations || [];

      if (!categoryId && data.category) {
        const found = cats.find(c => c.name === data.category || c.id === data.category || String(c.id) === String(data.category));
        categoryId = found?.id ? Number(found.id) : (cats[0]?.id ? Number(cats[0].id) : 1);
      }
      if (!locationId && data.location) {
        const requestedMapKey = resolveLocationMapKey(data.location);
        const found = locs.find(l =>
          l.name === data.location ||
          l.id === data.location ||
          String(l.id) === String(data.location) ||
          (requestedMapKey && resolveLocationMapKey(l) === requestedMapKey)
        );
        locationId = found?.id ? Number(found.id) : (locs[0]?.id ? Number(locs[0].id) : 1);
      }
    }

    const imageFingerprint = data.imageFingerprint || data.image_fingerprint || (uploadBatch
      ? uploadBatch.fingerprint
      : await createImageFingerprint(data.images?.[0]));
    assertCurrent();
    // Finder declarations are descriptive, not verified staff warehouse custody.
    const finderDeclaration = data.type === 'FOUND' && data.holdingStatus
      ? `Theo khai báo người nhặt (chưa xác minh): ${data.holdingStatus === 'self' ? 'Người nhặt đang giữ' : `Đã giao nộp tại ${data.storageLocation || 'điểm tiếp nhận'}`}.`
      : '';
    const apiPayload = {
      client_request_id: data.clientRequestId || data.client_request_id || '',
      title: data.title,
      type: data.type || 'LOST',
      category_id: categoryId || 1,
      location_id: locationId || 1,
      date: data.date || '',
      time: data.time || '',
      description: [data.description || '', finderDeclaration].filter(Boolean).join('\n\n'),
      color: data.color || '',
      brand: data.brand || '',
      distinct_features: data.distinct_features ?? data.distinctFeatures ?? data.feature ?? '',
      image_fingerprint: imageFingerprint,
      images: data.images || []
    };

    const explicitKey = apiPayload.client_request_id;
    delete apiPayload.client_request_id;
    const item = await withPendingOperation('item:create', apiPayload, key => {
      assertCurrent();
      return apiClient.post('/items', { ...apiPayload, client_request_id: key });
    }, explicitKey);
    assertCurrent();
    return normalizeItem(item);
  },

  async getItemByClientRequestId(clientRequestId) {
    const value = String(clientRequestId || '').trim();
    if (!value) throw new Error('Thiếu mã yêu cầu tạo bài');
    const assertCurrent = captureItemSession();
    const item = await apiClient.get(`/items/request/${encodeURIComponent(value)}`, { timeout: 12000 });
    assertCurrent();
    return normalizeItem(item);
  },

  async getItemContact(id) {
    return apiClient.get(`/items/${id}/contact`);
  },

  async updateItem(id, data) {
    const assertCurrent = captureItemSession();
    const uploadBatch = uploadBatches.get(data.images);
    uploadBatch?.assertCurrent();
    return withFallback(
      async () => {
        let locationId = data.location_id !== undefined ? Number(data.location_id) : undefined;
        if (locationId === undefined && data.location) {
          const locsRes = await apiClient.get('/locations').catch(() => []);
          assertCurrent();
          const locs = Array.isArray(locsRes) ? locsRes : locsRes?.locations || [];
          const requestedMapKey = resolveLocationMapKey(data.location);
          const found = locs.find(l =>
            l.name === data.location ||
            String(l.id) === String(data.location) ||
            (requestedMapKey && resolveLocationMapKey(l) === requestedMapKey)
          );
          if (found?.id) locationId = Number(found.id);
        }
        const imageFingerprint = data.imageFingerprint || data.image_fingerprint || (uploadBatch
          ? uploadBatch.fingerprint : (data.images?.[0] ? await createImageFingerprint(data.images[0]) : undefined));
        assertCurrent();
        const feature = data.distinct_features ?? data.distinctFeatures ?? data.feature;
        const apiPayload = {
          ...(data.title !== undefined && { title: data.title }),
          ...(data.category_id !== undefined && { category_id: Number(data.category_id) }),
          ...(locationId !== undefined && { location_id: locationId }),
          ...(data.date !== undefined && { date: data.date }),
          ...(data.time !== undefined && { time: data.time }),
          ...(data.description !== undefined && { description: data.description }),
          ...(data.color !== undefined && { color: data.color }),
          ...(data.brand !== undefined && { brand: data.brand }),
          ...(feature !== undefined && { distinct_features: feature }),
          ...(imageFingerprint !== undefined && { image_fingerprint: imageFingerprint }),
          ...(data.current_storage_location !== undefined ? { current_storage_location: data.current_storage_location } : (data.storageLocation !== undefined ? { current_storage_location: data.storageLocation } : {})),
          ...(data.custody_status !== undefined ? { custody_status: data.custody_status } : (data.holdingStatus !== undefined ? { custody_status: data.holdingStatus } : {})),
          ...(data.status !== undefined && { status: data.status }),
          ...(data.images !== undefined && { images: data.images }),
        };
        const item = await apiClient.put(`/items/${id}`, apiPayload);
        assertCurrent();
        return normalizeItem(item);
      },
      async () => {
        await delay();
        assertCurrent();
        const items = storageService.get(STORAGE_KEYS.ITEMS) || [];
        const idx = items.findIndex(i => i.id === id);
        if (idx === -1) throw new Error('Không tìm thấy vật phẩm');
        items[idx] = { ...items[idx], ...data, updatedAt: new Date().toISOString() };
        storageService.set(STORAGE_KEYS.ITEMS, items);
        return items[idx];
      }
    );
  },

  async deleteItem(id) {
    return withFallback(
      async () => {
        return await apiClient.delete(`/items/${id}`);
      },
      async () => {
        await delay();
        let items = storageService.get(STORAGE_KEYS.ITEMS) || [];
        items = items.filter(i => i.id !== id);
        storageService.set(STORAGE_KEYS.ITEMS, items);
      }
    );
  },

  async getItemsByUser(userId) {
    return withFallback(
      async () => {
        const res = await apiClient.get('/items/user/me');
        const list = Array.isArray(res) ? res : res.items || [];
        return list.map(normalizeItem);
      },
      async () => {
        await delay();
        const items = storageService.get(STORAGE_KEYS.ITEMS) || [];
        return items.filter(i => i.userId === userId).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      }
    );
  },

  // Homepage only: fixed-size API pages keep offsets correct for 12 + 8.
  // Deliberately bypass withFallback: an outage is not an empty/mock feed.
  async getRecentItemsPage({ tab = 'ALL', page = 1, count = 12 } = {}) {
    const limit = 4;
    const pages = count / limit;
    if (!['ALL', 'LOST', 'FOUND'].includes(tab) || !Number.isInteger(page) || page < 1 || ![8, 12].includes(count)) {
      throw new Error('Phân trang không hợp lệ');
    }
    const assertCurrent = captureItemSession();
    const read = async current => {
      assertCurrent();
      const query = new URLSearchParams({ page: String(current), limit: String(limit) });
      if (tab !== 'ALL') query.set('status', tab);
      const response = await apiClient.get(`/items?${query}`);
      const rows = Array.isArray(response) ? response : response?.items;
      if (!Array.isArray(rows)) throw new Error('Dữ liệu tin đăng không hợp lệ');
      return { rows, total: !Array.isArray(response) && typeof response.total === 'number' ? response.total : null };
    };
    const results = await Promise.all(Array.from({ length: pages }, (_, index) => read(page + index)));
    const rows = results.flatMap(result => result.rows);
    const total = results[0].total;
    const nextPage = page + pages;
    const hasMore = total !== null
      ? (nextPage - 1) * limit < total
      : rows.length === count && (await read(nextPage)).rows.length > 0;
    assertCurrent();
    return { items: rows.map(normalizeItem), nextPage, hasMore, total };
  },

  async getRecentItems(limit = 8) {
    return withFallback(
      async () => {
        const res = await apiClient.get(`/items?limit=${limit}`);
        const list = Array.isArray(res) ? res : res.items || [];
        return list.map(normalizeItem).slice(0, limit);
      },
      async () => {
        const items = storageService.get(STORAGE_KEYS.ITEMS) || [];
        return items
          .filter(i => i.status !== 'RETURNED')
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(0, limit);
      }
    );
  },

  _addAuditLog(userId, description, entity, entityId, action) {
    const logs = storageService.get(STORAGE_KEYS.AUDIT_LOGS) || [];
    const users = storageService.get(STORAGE_KEYS.USERS) || [];
    const user = users.find(u => u.id === userId);
    logs.push({
      id: 'AL' + String(logs.length + 1).padStart(3, '0'),
      userId,
      userName: user?.name || 'Unknown',
      action,
      entity,
      entityId,
      description,
      ip: '192.168.1.' + Math.floor(Math.random() * 254 + 1),
      createdAt: new Date().toISOString(),
    });
    storageService.set(STORAGE_KEYS.AUDIT_LOGS, logs);
  },
};

export default itemService;

