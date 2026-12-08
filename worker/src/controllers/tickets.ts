import { HttpError, success } from '../http.ts';
import { TicketsRepository } from '../repositories/tickets.ts';
import type { Role } from '../security/permissions.ts';
import { addTicketMessage, createTicket, getTicket, listTickets, markTicketRead, updateTicketStatus } from '../services/tickets.ts';

const ticketsPath = '/api/v1/tickets';

export async function handleTickets(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<{ id: number; role: Role }>,
): Promise<Response | undefined> {
  const method = request.method;
  const detail = /^\/api\/v1\/tickets\/([^/]+)(?:\/(messages|status|read))?$/.exec(path);
  const action = path === ticketsPath
    ? (method === 'GET' ? 'list' : method === 'POST' ? 'create' : undefined)
    : detail && (detail[2] === 'messages' && method === 'POST' ? 'message'
      : detail[2] === 'status' && method === 'PUT' ? 'status'
      : detail[2] === 'read' && method === 'PUT' ? 'read'
      : !detail[2] && method === 'GET' ? 'get' : undefined);
  if (!action) return undefined;

  const actor = await authenticate();
  const repo = new TicketsRepository(db);
  const failed = {
    list: 'Cannot load tickets', create: 'Cannot create ticket', get: 'Cannot load ticket',
    message: 'Cannot save message', status: 'Cannot update ticket', read: 'Cannot mark ticket read',
  };
  try {
    if (action === 'list') {
      const query = new URL(request.url).searchParams;
      return success(await listTickets(repo, actor, query.get('status'), query.get('search')), 200, 'Tickets retrieved');
    }
    if (action === 'create') return success(await createTicket(repo, actor, request), 201, 'Ticket created');

    let id: string;
    try { id = decodeURIComponent(detail![1]); } catch {
      throw new HttpError(404, 'NOT_FOUND', 'Ticket not found');
    }
    if (action === 'read') {
      await markTicketRead(repo, actor, id);
      return success(undefined, 200, 'Ticket read');
    }
    const ticket = action === 'message' ? await addTicketMessage(repo, actor, id, request)
      : action === 'status' ? await updateTicketStatus(repo, actor, id, request)
      : await getTicket(repo, actor, id);
    return success(ticket, 200, 'Ticket retrieved');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, 'TICKET_OPERATION_FAILED', failed[action]);
  }
}
