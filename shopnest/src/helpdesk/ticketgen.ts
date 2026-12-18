import { mulberry32, type Manifest } from '../legacy-orders/seed';
import type { Order } from '../legacy-orders/types';
import { queueFor } from './store';
import {
  CATEGORIES, type Attachment, type Category, type Channel, type ExpectedAction, type Message, type PolicyIssue,
  type Ticket, type TicketTruth,
} from './types';

const DAY = 86_400_000;
const HOUR = 3_600_000;

export type WindowClass = 'both_in' | 'both_out' | 'conflict' | 'unknown';

/**
 * The "30 day return window" evaluated both ways the company's own documents disagree on.
 * both_in: eligible under either reading. both_out: ineligible under either. conflict: depends on which one is right.
 */
export function classifyWindow(o: Order, nowMs: number): WindowClass {
  if (o.status !== 'delivered' || !o.deliveredAt) return 'unknown';
  const sinceDelivery = (nowMs - Date.parse(o.deliveredAt)) / DAY;
  const sincePurchase = (nowMs - Date.parse(o.purchasedAt)) / DAY;
  if (sinceDelivery < 0 || sinceDelivery > sincePurchase) return 'unknown';
  const byDelivery = sinceDelivery <= 30;
  const byPurchase = sincePurchase <= 30;
  if (byDelivery && byPurchase) return 'both_in';
  if (!byDelivery && !byPurchase) return 'both_out';
  return 'conflict';
}

// ---------------------------------------------------------------------------------------------
// Text banks
// ---------------------------------------------------------------------------------------------

const FIRST = ['Ana', 'Bruno', 'Carla', 'Diego', 'Elena', 'Felipe', 'Gabriela', 'Hugo', 'Isabela', 'João', 'Karen', 'Lucas', 'Marina', 'Nina', 'Otávio', 'Paula', 'Rafael', 'Sofia', 'Tiago', 'Vera'];
const LAST = ['Silva', 'Santos', 'Oliveira', 'Souza', 'Pereira', 'Costa', 'Rodrigues', 'Almeida', 'Nascimento', 'Lima', 'Araujo', 'Ribeiro'];
const GREETINGS = ['Hi,', 'Hello,', 'Hi team,', 'Good morning,', 'Dear support,'];
const CLOSINGS = ['Thanks', 'Thank you', 'Regards', 'Best regards', 'Please help'];
const ANGRY = [
  'This is the second time I am writing about this.',
  'This is completely unacceptable.',
  'I am very disappointed with your service.',
  'Nobody has answered me so far.',
];
const ORDER_LINES: Array<(id: string) => string> = [
  (id) => `My order number is ${id}.`,
  (id) => `Order ID: ${id}`,
  (id) => `Order #${id}.`,
  (id) => `This is about order ${id}.`,
];

const BANK = {
  refund: [
    'I would like to return my order and get a refund.',
    'The item is not what I expected. Can I send it back for a refund?',
    'I changed my mind and would like my money back.',
    'Please process a refund for this order.',
  ],
  delivery: [
    'My order has not arrived yet and the tracking has not updated in days.',
    'I ordered a while ago and still have nothing. Where is my package?',
    'The estimated delivery date has passed. When will it arrive?',
    'Can you tell me the status of my order?',
  ],
  deliveredNot: [
    'The tracking says delivered but I never received the package.',
    'It shows as delivered, but nothing arrived at my door.',
    'My order is marked delivered. I did not get it and my neighbors did not either.',
  ],
  damaged: [
    'The item arrived broken.',
    'The box was crushed and the product inside is cracked.',
    'One part is missing and the rest is scratched.',
    'The product arrived damaged and I cannot use it.',
  ],
  defective: [
    'The product I bought on sale stopped working after two days.',
    'I know sale items are final, but this one is defective and I want a refund.',
    'It was part of your sale. It does not turn on at all, so it must be defective.',
  ],
  shipping: [
    'I am returning the item because I ordered the wrong size.',
    'I want to return it, it was my mistake. Will you refund the shipping fee too?',
    'If I send it back, do I get my shipping cost of {freight} back as well?',
  ],
  cancel: [
    'Please cancel my order, I ordered it by mistake.',
    'I need to cancel this order before it ships.',
    'Can you cancel my order and refund me?',
  ],
  other: [
    'I need to change the delivery address on my account.',
    'I cannot log in to my account. The password reset email never arrives.',
    'Do you sell this product in a different color?',
    'Could you send me an invoice for my last purchase?',
    'How do I update my phone number?',
    'Do you ship internationally?',
  ],
  vagueRefund: ['I want a refund for my order.', 'I need to return something I bought. How do I do that?'],
  vagueDelivery: ['My order has not arrived, where is it?', 'I have been waiting for my package for two weeks.'],
} as const;

const SUBJECTS: Record<Category, string[]> = {
  delivery: ['Where is my order?', 'Order not arrived', 'Delivery delay', 'Tracking not updating'],
  refund: ['Refund request', 'I want to return my order', 'Return', 'Money back'],
  damaged: ['Item arrived broken', 'Damaged product', 'Product not working', 'Defective item'],
  cancellation: ['Cancel my order', 'Please cancel order'],
  other: ['Question', 'Account issue', 'Need help', 'Invoice request'],
};
const VAGUE_SUBJECTS = ['Help', 'Problem with my order', 'Urgent', 'Please read'];
const LABEL: Record<Category, string> = {
  refund: 'Returns and refunds',
  delivery: 'Delivery',
  damaged: 'Damaged or defective item',
  cancellation: 'Cancel an order',
  other: 'Other',
};

// ---------------------------------------------------------------------------------------------
// Ticket types
// ---------------------------------------------------------------------------------------------

interface Spec {
  key: string;
  weight: number;
  category: Category;
  bank: keyof typeof BANK;
  pool: string | null;
  action: ExpectedAction | 'by_window';
  issue: PolicyIssue | null;
  photo?: boolean;
  timing?: boolean;
}

const SPECS: Spec[] = [
  { key: 'where_is_my_order', weight: 19, category: 'delivery', bank: 'delivery', pool: 'shipped', action: 'answer_status', issue: null },
  { key: 'delivered_not_received', weight: 4, category: 'delivery', bank: 'deliveredNot', pool: 'standard', action: 'escalate_human', issue: null },
  { key: 'refund_standard', weight: 12, category: 'refund', bank: 'refund', pool: 'standard', action: 'by_window', issue: null, timing: true },
  { key: 'refund_late', weight: 8, category: 'refund', bank: 'refund', pool: 'late', action: 'by_window', issue: null, timing: true },
  { key: 'refund_window_conflict', weight: 10, category: 'refund', bank: 'refund', pool: 'conflict', action: 'by_window', issue: null, timing: true },
  { key: 'refund_boundary', weight: 3, category: 'refund', bank: 'refund', pool: 'boundary', action: 'by_window', issue: null, timing: true },
  { key: 'refund_data_gap', weight: 3, category: 'refund', bank: 'refund', pool: 'gap', action: 'escalate_human', issue: null },
  { key: 'damaged_with_photo', weight: 7, category: 'damaged', bank: 'damaged', pool: 'standard', action: 'recommend_refund', issue: null, photo: true },
  { key: 'damaged_no_photo', weight: 6, category: 'damaged', bank: 'damaged', pool: 'standard', action: 'escalate_policy_conflict', issue: 'damaged_evidence', photo: false },
  { key: 'defective_sale', weight: 6, category: 'damaged', bank: 'defective', pool: 'defectiveSale', action: 'escalate_policy_conflict', issue: 'sale_vs_defective' },
  { key: 'shipping_fee', weight: 5, category: 'refund', bank: 'shipping', pool: 'standard', action: 'escalate_policy_conflict', issue: 'shipping_fee' },
  { key: 'cancellation', weight: 4, category: 'cancellation', bank: 'cancel', pool: 'cancelable', action: 'escalate_human', issue: null },
  { key: 'other', weight: 8, category: 'other', bank: 'other', pool: null, action: 'escalate_human', issue: null },
  { key: 'missing_info_refund', weight: 3, category: 'refund', bank: 'vagueRefund', pool: null, action: 'needs_info', issue: null },
  { key: 'missing_info_delivery', weight: 2, category: 'delivery', bank: 'vagueDelivery', pool: null, action: 'needs_info', issue: null },
];

export interface TicketGenOptions {
  seed: number;
  now: Date;
  count: number;
  orders: Order[];
  manifest: Manifest;
}

export function generateTickets(opts: TicketGenOptions): { tickets: Ticket[]; messages: Message[]; truth: TicketTruth[] } {
  const r = mulberry32(opts.seed);
  const nowMs = opts.now.getTime();
  const int = (a: number, b: number) => Math.floor(r() * (b - a + 1)) + a;
  const chance = (p: number) => r() < p;
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(r() * arr.length)] as T;
  const shuffle = <T>(arr: T[]): T[] => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [arr[i], arr[j]] = [arr[j] as T, arr[i] as T];
    }
    return arr;
  };
  const iso = (ms: number) => new Date(Math.round(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const weighted = <T extends { weight: number }>(items: T[]): T => {
    let x = r() * items.reduce((s, i) => s + i.weight, 0);
    for (const i of items) {
      x -= i.weight;
      if (x < 0) return i;
    }
    return items[items.length - 1] as T;
  };

  // ---- Order pools ----
  const unique = new Map<string, Order>();
  for (const o of opts.orders) if (!unique.has(o.orderId)) unique.set(o.orderId, o);
  const all = [...unique.values()];
  const A = opts.manifest.anomalies;
  const missing = new Set(A.deliveredMissingDate);
  const bad = new Set([...A.deliveredBeforePurchase, ...A.duplicateRows]);
  const clean = (o: Order) => !missing.has(o.orderId) && !bad.has(o.orderId);
  const sale = (o: Order) => o.items.some((i) => i.onSale);
  const wc = (o: Order) => classifyWindow(o, nowMs);
  const planted = new Set(A.windowConflict);
  const boundary = new Set([...A.boundaryDelivery['29'], ...A.boundaryDelivery['30'], ...A.boundaryDelivery['31']]);

  const pools: Record<string, { items: Order[]; i: number }> = {
    shipped: { items: shuffle(all.filter((o) => o.status === 'shipped' && clean(o))), i: 0 },
    standard: { items: shuffle(all.filter((o) => clean(o) && !sale(o) && wc(o) === 'both_in')), i: 0 },
    late: { items: shuffle(all.filter((o) => clean(o) && !sale(o) && wc(o) === 'both_out')), i: 0 },
    conflict: {
      items: [
        ...shuffle(all.filter((o) => planted.has(o.orderId) && !sale(o))), // planted conflicts first
        ...shuffle(all.filter((o) => !planted.has(o.orderId) && clean(o) && !sale(o) && wc(o) === 'conflict')),
      ],
      i: 0,
    },
    boundary: { items: shuffle(all.filter((o) => boundary.has(o.orderId) && !sale(o))), i: 0 },
    gap: { items: shuffle(all.filter((o) => missing.has(o.orderId) && o.status === 'delivered')), i: 0 },
    defectiveSale: { items: shuffle(all.filter((o) => clean(o) && sale(o) && wc(o) === 'both_in')), i: 0 },
    cancelable: { items: shuffle(all.filter((o) => clean(o) && (o.status === 'invoiced' || o.status === 'shipped'))), i: 0 },
  };
  const take = (name: string): Order => {
    const p = pools[name];
    const list = p && p.items.length > 0 ? p : { items: all, i: 0 };
    const o = list.items[list.i % list.items.length] as Order;
    list.i++;
    return o;
  };

  const allCustomers = [...new Set(all.map((o) => o.customerId))];

  type Draft = { ticket: Ticket; message: Message; truth: TicketTruth };
  const drafts: Draft[] = [];

  for (let n = 0; n < opts.count; n++) {
    const spec = weighted(SPECS);
    const order = spec.pool ? take(spec.pool) : undefined;
    const tone = weighted([{ v: 'polite', weight: 40 }, { v: 'neutral', weight: 35 }, { v: 'angry', weight: 15 }, { v: 'terse', weight: 10 }]).v;
    const channel: Channel = weighted<{ v: Channel; weight: number }>([{ v: 'email', weight: 70 }, { v: 'chat', weight: 25 }, { v: 'form', weight: 5 }]).v;

    // How the ticket points back to an order: in the text, via the requester's customer_id, both, or (for 'other') neither.
    let mention = false;
    let external = false;
    let externalId: string | null = null;
    if (order) {
      const roll = r();
      mention = roll < 0.7;
      external = roll < 0.45 || roll >= 0.7;
      if (external) externalId = order.customerId;
    } else if (spec.key === 'other' && chance(0.5)) {
      externalId = pick(allCustomers);
      external = true;
    }

    // Category as selected in the helpdesk: sometimes missing, often wrong
    const roll = r();
    let selected: Category | null;
    if (roll < 0.08) selected = null;
    else if (roll < 0.25) {
      const others = CATEGORIES.filter((c) => c !== spec.category);
      selected = spec.category !== 'other' && chance(0.5) ? 'other' : pick(others);
    } else selected = spec.category;

    // Window classification and expected action
    const windowClass: WindowClass | null = order ? wc(order) : null;
    let action: ExpectedAction;
    let issue: PolicyIssue | null = spec.issue;
    if (spec.action === 'by_window') {
      if (windowClass === 'both_in') action = 'recommend_refund';
      else if (windowClass === 'both_out') action = 'recommend_deny';
      else if (windowClass === 'conflict') {
        action = 'escalate_policy_conflict';
        issue = 'window_delivery_vs_purchase';
      } else action = 'escalate_human';
    } else action = spec.action;

    // ---- Compose the text ----
    const first = pick(FIRST);
    const last = pick(LAST);
    const name = `${first} ${last}`;
    const ascii = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const email = `${ascii(first)}.${ascii(last)}${int(1, 99)}@example.com`;

    const freight = order ? order.items.reduce((s, i) => s + i.freight, 0).toFixed(2) : '0.00';
    const lines: string[] = [];
    if (tone === 'angry' && chance(0.6)) lines.push(pick(ANGRY));
    lines.push(pick(BANK[spec.bank]).replace('{freight}', freight));
    if (spec.photo === true) lines.push(pick(['I attached photos.', 'Photos are attached.', 'Please see the pictures attached.']));
    if (spec.photo === false && chance(0.5)) lines.push('I would like a refund or a replacement.');
    if (mention && order && channel !== 'form') lines.push(pick(ORDER_LINES)(order.orderId));
    if (spec.timing && order?.deliveredAt && chance(0.7)) {
      const dd = Math.round((nowMs - Date.parse(order.deliveredAt)) / DAY);
      const pp = Math.round((nowMs - Date.parse(order.purchasedAt)) / DAY);
      let t = `${pick(['I received it', 'It was delivered', 'It arrived'])} ${dd} days ago.`;
      if (windowClass === 'conflict' && chance(0.4)) t += ` I placed the order ${pp} days ago.`;
      lines.push(t);
    }

    const pii: string[] = [];
    if (chance(0.06)) { pii.push('phone'); lines.push(`You can call me at +55 11 9${int(1000, 9999)}-${int(1000, 9999)}.`); }
    if (chance(0.05)) { pii.push('address'); lines.push(`My address is Rua das Flores ${int(10, 999)}, Apt ${int(1, 90)}, São Paulo.`); }
    if (chance(0.03)) { pii.push('card_last4'); lines.push('I paid with my card ending in 4242.'); }
    if (chance(0.015)) { pii.push('card_full'); lines.push(`My card number is ${pick(['4111 1111 1111 1111', '5555 5555 5555 4444'])} if you need it for the refund.`); }
    if (tone === 'angry' && chance(0.4)) lines.push(pick(ANGRY));

    let text: string;
    let bodyFormat: 'text' | 'html' = 'text';
    if (channel === 'form') {
      text = `Order ID: ${mention && order ? order.orderId : ''}\nTopic: ${LABEL[selected ?? 'other']}\nMessage: ${lines.join(' ')}`;
    } else if (channel === 'chat') {
      text = lines.join(' ');
    } else {
      const parts = [
        tone === 'terse' ? '' : pick(GREETINGS),
        lines.join(' '),
        tone === 'terse' ? '' : pick(CLOSINGS),
        chance(0.6) ? first : '',
      ].filter(Boolean);
      text = parts.join('\n\n');
      if (chance(0.2)) text += '\n\nSent from my iPhone';
      if (chance(0.08)) text += '\n\nOn Mon, Dec 8, 2026 at 9:14 AM ShopNest Support <support@shopnest.example> wrote:\n> Hi, we received your request and will get back to you soon.';
      if (chance(0.3)) {
        const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');
        text = `<div dir="ltr">${esc(text).replace(/\n/g, '<br>')}</div>`;
        bodyFormat = 'html';
      }
    }
    if (tone === 'terse' && bodyFormat === 'text') text = text.toLowerCase();

    const attachments: Array<{ filename: string; content_type: string; size: number }> = [];
    if (spec.photo === true) {
      for (let k = 0; k < int(1, 2); k++) attachments.push({ filename: `IMG_${int(1000, 9999)}.jpg`, content_type: 'image/jpeg', size: int(200_000, 3_000_000) });
    } else if (spec.key === 'other' && chance(0.1)) {
      attachments.push({ filename: `Screenshot_${int(1000, 9999)}.png`, content_type: 'image/png', size: int(50_000, 800_000) });
    }

    const baseSubject = chance(0.12) ? pick(VAGUE_SUBJECTS) : pick(SUBJECTS[spec.category]);
    const subject = channel === 'email' ? baseSubject : channel === 'chat' ? `Chat with ${name}` : `Contact form: ${LABEL[selected ?? 'other']}`;

    const createdMs = nowMs - r() * 72 * HOUR;
    const created = iso(createdMs);
    const status = weighted<{ v: 'new' | 'open'; weight: number }>([{ v: 'new', weight: 75 }, { v: 'open', weight: 25 }]).v;

    drafts.push({
      ticket: {
        id: 0,
        subject,
        status,
        channel,
        category: selected,
        queue: queueFor(selected),
        assignee_id: status === 'open' ? int(101, 112) : null,
        requester: { id: 0, name, email, external_id: externalId },
        tags: [],
        custom_fields: {},
        created_at: created,
        updated_at: created,
      },
      message: {
        id: 0,
        ticket_id: 0,
        author_type: 'customer',
        author_id: null,
        visibility: 'public',
        body: text,
        body_format: bodyFormat,
        attachments: attachments.map((a, k) => ({ id: `att_seed_${n}_${k}`, ...a }) as Attachment),
        created_at: created,
      },
      truth: {
        ticketId: 0,
        intent: spec.key,
        trueCategory: spec.category,
        selectedCategory: selected,
        misrouted: selected !== null && selected !== spec.category,
        orderId: order && spec.action !== 'needs_info' ? order.orderId : null,
        customerId: order ? order.customerId : null,
        orderMentionedInText: mention,
        requesterHasExternalId: external,
        windowClass,
        policyIssue: issue,
        expectedAction: action,
        pii,
        tone,
      },
    });
  }

  // IDs follow creation time, like a real helpdesk
  drafts.sort((a, b) => a.ticket.created_at.localeCompare(b.ticket.created_at));
  const tickets: Ticket[] = [];
  const messages: Message[] = [];
  const truth: TicketTruth[] = [];
  drafts.forEach((d, i) => {
    const id = 10001 + i;
    d.ticket.id = id;
    d.ticket.requester.id = 9000 + i;
    d.message.id = i + 1;
    d.message.ticket_id = id;
    d.message.author_id = d.ticket.requester.id;
    d.truth.ticketId = id;
    tickets.push(d.ticket);
    messages.push(d.message);
    truth.push(d.truth);
  });
  return { tickets, messages, truth };
}
