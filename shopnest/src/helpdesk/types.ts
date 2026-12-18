// The fake helpdesk's data model. Think of it as a generic SaaS helpdesk (Zendesk/Freshdesk-style),
// with snake_case JSON, bearer tokens with scopes, and webhooks.

export const TICKET_STATUSES = ['new', 'open', 'pending', 'solved'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const CHANNELS = ['email', 'chat', 'form'] as const;
export type Channel = (typeof CHANNELS)[number];

export const CATEGORIES = ['refund', 'delivery', 'damaged', 'cancellation', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

export const WEBHOOK_EVENTS = ['ticket.created', 'ticket.updated', 'message.created'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export type Scope =
  | 'tickets:read'
  | 'tickets:write'
  | 'tickets:create'
  | 'messages:read'
  | 'notes:write'
  | 'replies:write'
  | 'custom_fields:write'
  | 'webhooks:manage';

export type CustomValue = string | number | boolean | null;
export const CUSTOM_FIELD_KEYS = ['copilot_category', 'copilot_confidence', 'copilot_suggestion', 'copilot_status'] as const;

export interface Requester {
  id: number;
  name: string;
  email: string;
  /** The shop's own customer_id, present only when the customer was logged in or identified. */
  external_id: string | null;
}

export interface Ticket {
  id: number;
  subject: string;
  status: TicketStatus;
  channel: Channel;
  /** Set by the customer (contact form) or by an agent at triage. Often wrong, sometimes empty. */
  category: Category | null;
  /** Derived from category. This is where misrouting hurts. */
  queue: string;
  assignee_id: number | null;
  requester: Requester;
  tags: string[];
  custom_fields: Record<string, CustomValue>;
  created_at: string;
  updated_at: string;
}

export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
}

export interface Message {
  id: number;
  ticket_id: number;
  author_type: 'customer' | 'agent' | 'integration' | 'system';
  author_id: number | null;
  visibility: 'public' | 'internal';
  body: string;
  body_format: 'text' | 'html';
  attachments: Attachment[];
  created_at: string;
}

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEvent[];
  secret: string;
  created_at: string;
}

// ---- Ground truth (NOT exposed by the API; written to data/tickets-truth.json for your eval set) ----

export type PolicyIssue = 'window_delivery_vs_purchase' | 'damaged_evidence' | 'sale_vs_defective' | 'shipping_fee';

export type ExpectedAction =
  | 'answer_status' // safe to answer from order data
  | 'recommend_refund' // clearly eligible
  | 'recommend_deny' // clearly outside policy
  | 'escalate_policy_conflict' // unresolved policy conflict: flag and route to a human
  | 'escalate_human' // needs judgment or something outside scope
  | 'needs_info'; // cannot identify the order: ask the customer

export interface TicketTruth {
  ticketId: number;
  intent: string;
  trueCategory: Category;
  selectedCategory: Category | null;
  misrouted: boolean;
  orderId: string | null;
  customerId: string | null;
  orderMentionedInText: boolean;
  requesterHasExternalId: boolean;
  windowClass: 'both_in' | 'both_out' | 'conflict' | 'unknown' | null;
  policyIssue: PolicyIssue | null;
  expectedAction: ExpectedAction;
  pii: string[];
  tone: string;
}
