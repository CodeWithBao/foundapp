import apiClient, { withFallback } from './apiClient';
import storageService from './storageService';

const STORAGE_KEY = 'unifind_support_tickets';

const normalize = ticket => ({
  ...ticket,
  userId: ticket.userId ?? ticket.user_id,
  userName: ticket.userName ?? ticket.user_name,
  userEmail: ticket.userEmail ?? ticket.user_email,
  userRole: ticket.userRole ?? ticket.user_role,
  unreadByStaff: ticket.unreadByStaff ?? ticket.unread_by_staff ?? false,
  unreadByAdmin: ticket.unreadByAdmin ?? ticket.unread_by_admin ?? false,
  unreadByUser: ticket.unreadByUser ?? ticket.unread_by_user ?? false,
  createdAt: ticket.createdAt ?? ticket.created_at,
  updatedAt: ticket.updatedAt ?? ticket.updated_at,
  messages: (ticket.messages || []).map(message => ({
    ...message,
    senderName: message.senderName ?? message.sender_name,
    time: message.time ?? message.created_at,
  })),
});

const localTickets = () => {
  const value = storageService.get(STORAGE_KEY);
  return Array.isArray(value) ? value : [];
};
const saveLocal = tickets => storageService.set(STORAGE_KEY, tickets);
const dispatch = (ticketId, action = 'update') => {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('unifind:tickets_updated', { detail: { ticketId, action, timestamp: Date.now() } }));
};

const ticketService = {
  async getTickets(filters = {}) {
    return withFallback(async () => {
      const params = new URLSearchParams();
      if (filters.status && filters.status !== 'all') params.set('status', filters.status);
      if (filters.search?.trim()) params.set('search', filters.search.trim());
      const query = params.toString() ? `?${params.toString()}` : '';
      return (await apiClient.get(`/tickets${query}`)).map(normalize);
    }, async () => {
      let result = localTickets().map(normalize);
      if (filters.status && filters.status !== 'all') result = result.filter(ticket => ticket.status === filters.status);
      if (filters.search?.trim()) { const q = filters.search.trim().toLowerCase(); result = result.filter(ticket => [ticket.id, ticket.userName, ticket.userEmail, ticket.topic, ...ticket.messages.map(message => message.text)].some(value => String(value ?? '').toLowerCase().includes(q))); }
      return result.sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt));
    });
  },
  async getTicketById(ticketId) {
    return withFallback(async () => normalize(await apiClient.get(`/tickets/${encodeURIComponent(ticketId)}`)), async () => localTickets().map(normalize).find(ticket => String(ticket.id) === String(ticketId)) || null);
  },
  async getUserActiveTicket(userId) {
    const tickets = await this.getTickets();
    return tickets.find(ticket => String(ticket.userId) === String(userId) && ['OPEN', 'IN_PROGRESS'].includes(ticket.status)) || null;
  },
  async createTicket(input) {
    const body = { topic: input.topic || 'Hỗ trợ trực tiếp từ nhân viên', initialMessage: input.initialMessage?.trim() || '' };
    if (input.client_request_id) body.client_request_id = input.client_request_id;
    const ticket = await withFallback(() => apiClient.post('/tickets', body), async () => {
      const now = new Date().toISOString(); const id = `TK-${Date.now()}`;
      const next = { id, userId: input.userId, userName: input.userName || 'Sinh viên DNTU', userEmail: input.userEmail || '', userRole: input.userRole || 'user', topic: body.topic, status: 'OPEN', unreadByStaff: true, unreadByAdmin: true, unreadByUser: false, createdAt: now, updatedAt: now, messages: body.initialMessage ? [{ id: Date.now(), sender: 'user', senderName: input.userName, text: body.initialMessage, time: now }] : [] };
      saveLocal([next, ...localTickets()]); return next;
    });
    dispatch(ticket.id, 'create'); return normalize(ticket);
  },
  async addMessage(ticketId, input) {
    const ticket = await withFallback(() => apiClient.post(`/tickets/${encodeURIComponent(ticketId)}/messages`, { text: input.text, client_request_id: input.client_request_id }), async () => {
      const tickets = localTickets(); const index = tickets.findIndex(row => String(row.id) === String(ticketId)); if (index < 0) return null;
      const now = new Date().toISOString(); tickets[index] = { ...tickets[index], updatedAt: now, messages: [...(tickets[index].messages || []), { id: Date.now(), sender: input.sender || 'user', senderName: input.senderName, text: input.text.trim(), time: now }] }; saveLocal(tickets); return tickets[index];
    });
    if (ticket) dispatch(ticketId, 'new_message'); return normalize(ticket);
  },
  async updateStatus(ticketId, status) {
    const ticket = await withFallback(() => apiClient.put(`/tickets/${encodeURIComponent(ticketId)}/status`, { status }), async () => { const tickets = localTickets(); const index = tickets.findIndex(row => String(row.id) === String(ticketId)); if (index < 0) return null; tickets[index] = { ...tickets[index], status, updatedAt: new Date().toISOString() }; saveLocal(tickets); return tickets[index]; });
    if (ticket) dispatch(ticketId, 'status_change'); return normalize(ticket);
  },
  async markAsRead(ticketId) {
    const result = await withFallback(() => apiClient.put(`/tickets/${encodeURIComponent(ticketId)}/read`, {}), async () => undefined);
    dispatch(ticketId, 'mark_read'); return result;
  },
  async getUnreadCountForStaff() { return (await this.getTickets()).filter(ticket => ticket.unreadByStaff || ticket.unreadByAdmin).length; },
  async getUnreadCountForAdmin() { return this.getUnreadCountForStaff(); },
  subscribe(callback) {
    if (typeof window === 'undefined') return () => {};
    const handler = event => callback(event.detail); window.addEventListener('unifind:tickets_updated', handler);
    const timer = window.setInterval(() => callback({ action: 'poll' }), 15000);
    return () => { window.removeEventListener('unifind:tickets_updated', handler); window.clearInterval(timer); };
  },
};

export default ticketService;
