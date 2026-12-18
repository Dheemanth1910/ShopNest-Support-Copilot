import type {
  Attachment, Category, Channel, CustomValue, Message, Ticket, TicketStatus, Webhook, WebhookEvent,
} from './types';

export function queueFor(category: Category | null): string {
  switch (category) {
    case 'refund':
    case 'damaged':
      return 'refunds';
    case 'delivery':
    case 'cancellation':
      return 'shipping';
    case 'other':
      return 'general';
    default:
      return 'unassigned';
  }
}

export interface TicketView extends Ticket {
  message_count: number;
  has_attachments: boolean;
}

export interface ListFilters {
  status?: TicketStatus;
  category?: Category;
  queue?: string;
  updatedSince?: string;
}

export interface CreateInput {
  subject: string;
  body: string;
  body_format: 'text' | 'html';
  channel: Channel;
  category?: Category | null;
  attachments: Array<{ filename: string; content_type: string; size: number }>;
  requester: { name: string; email: string; external_id?: string | null };
}

export interface PatchInput {
  status?: TicketStatus;
  category?: Category | null;
  assignee_id?: number | null;
  tags?: string[];
  custom_fields?: Record<string, CustomValue>;
}

export class HelpdeskStore {
  private tickets = new Map<number, Ticket>();
  private msgs = new Map<number, Message[]>();
  readonly hooks = new Map<string, Webhook>();
  private nextTicketId = 10001;
  private nextMessageId = 1;
  private nextRequesterId = 9000;
  private nextHookId = 1;
  private nextAttachmentId = 1;

  constructor(seed?: { tickets: Ticket[]; messages: Message[] }) {
    for (const t of seed?.tickets ?? []) {
      this.tickets.set(t.id, t);
      this.nextTicketId = Math.max(this.nextTicketId, t.id + 1);
      this.nextRequesterId = Math.max(this.nextRequesterId, t.requester.id + 1);
    }
    for (const m of seed?.messages ?? []) {
      const list = this.msgs.get(m.ticket_id) ?? [];
      list.push(m);
      this.msgs.set(m.ticket_id, list);
      this.nextMessageId = Math.max(this.nextMessageId, m.id + 1);
    }
    for (const list of this.msgs.values()) list.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
  }

  get size(): number {
    return this.tickets.size;
  }

  private view(t: Ticket): TicketView {
    const list = this.msgs.get(t.id) ?? [];
    return { ...t, message_count: list.length, has_attachments: list.some((m) => m.attachments.length > 0) };
  }

  get(id: number): TicketView | undefined {
    const t = this.tickets.get(id);
    return t ? this.view(t) : undefined;
  }

  /** Newest first. Pagination is offset-based under the hood (see README: cursor drift). */
  list(f: ListFilters): TicketView[] {
    const rows = [...this.tickets.values()].filter(
      (t) =>
        (!f.status || t.status === f.status) &&
        (!f.category || t.category === f.category) &&
        (!f.queue || t.queue === f.queue) &&
        (!f.updatedSince || t.updated_at >= f.updatedSince),
    );
    rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
    return rows.map((t) => this.view(t));
  }

  messages(ticketId: number): Message[] | undefined {
    return this.tickets.has(ticketId) ? [...(this.msgs.get(ticketId) ?? [])] : undefined;
  }

  create(input: CreateInput, nowIso: string): { ticket: TicketView; message: Message } {
    const category = input.category ?? null;
    const ticket: Ticket = {
      id: this.nextTicketId++,
      subject: input.subject,
      status: 'new',
      channel: input.channel,
      category,
      queue: queueFor(category),
      assignee_id: null,
      requester: {
        id: this.nextRequesterId++,
        name: input.requester.name,
        email: input.requester.email,
        external_id: input.requester.external_id ?? null,
      },
      tags: [],
      custom_fields: {},
      created_at: nowIso,
      updated_at: nowIso,
    };
    this.tickets.set(ticket.id, ticket);
    const attachments: Attachment[] = input.attachments.map((a) => ({ id: `att_${this.nextAttachmentId++}`, ...a }));
    const message: Message = {
      id: this.nextMessageId++,
      ticket_id: ticket.id,
      author_type: 'customer',
      author_id: ticket.requester.id,
      visibility: 'public',
      body: input.body,
      body_format: input.body_format,
      attachments,
      created_at: nowIso,
    };
    this.msgs.set(ticket.id, [message]);
    return { ticket: this.view(ticket), message };
  }

  addMessage(ticketId: number, m: Pick<Message, 'author_type' | 'author_id' | 'visibility' | 'body'>, nowIso: string): Message | undefined {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return undefined;
    const message: Message = {
      id: this.nextMessageId++,
      ticket_id: ticketId,
      ...m,
      body_format: 'text',
      attachments: [],
      created_at: nowIso,
    };
    const list = this.msgs.get(ticketId) ?? [];
    list.push(message);
    this.msgs.set(ticketId, list);
    ticket.updated_at = nowIso;
    return message;
  }

  patch(id: number, p: PatchInput, nowIso: string): { view: TicketView; changed: string[] } | undefined {
    const t = this.tickets.get(id);
    if (!t) return undefined;
    const changed: string[] = [];
    if (p.status !== undefined) { t.status = p.status; changed.push('status'); }
    if (p.category !== undefined) { t.category = p.category; t.queue = queueFor(p.category); changed.push('category', 'queue'); }
    if (p.assignee_id !== undefined) { t.assignee_id = p.assignee_id; changed.push('assignee_id'); }
    if (p.tags !== undefined) { t.tags = [...new Set(p.tags)]; changed.push('tags'); }
    if (p.custom_fields !== undefined) {
      t.custom_fields = { ...t.custom_fields, ...p.custom_fields };
      changed.push('custom_fields');
    }
    t.updated_at = nowIso;
    return { view: this.view(t), changed };
  }

  addHook(h: { url: string; events: WebhookEvent[]; secret: string }, nowIso: string): Webhook {
    const hook: Webhook = { id: `wh_${this.nextHookId++}`, created_at: nowIso, ...h };
    this.hooks.set(hook.id, hook);
    return hook;
  }
}
