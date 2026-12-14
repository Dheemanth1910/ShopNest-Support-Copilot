import type { Order, PaymentType, Status } from './types';

/**
 * The legacy system has been through two generations of code. Both are still live, and which
 * format you get depends on when the order was created. Nothing in the response says which one
 * you are looking at. Callers have to detect it from the shape.
 */
export function isV1(orderId: string): boolean {
  return parseInt(orderId.slice(0, 6), 16) % 100 < 35;
}

const V1_STATUS: Record<Status, string> = {
  processing: 'PROC',
  invoiced: 'INVC',
  shipped: 'SHPD',
  delivered: 'DLVRD',
  canceled: 'CNCL',
};

const V1_PAYMENT: Record<PaymentType, string> = {
  credit_card: 'CC',
  boleto: 'BOL',
  voucher: 'VCH',
  cod: 'COD',
};

const pad = (n: number) => String(n).padStart(2, '0');

/** v1 timestamps are "DD/MM/YYYY HH:mm" in Brazil local time (UTC-3), with no timezone marker. */
function brt(iso: string | null, withTime: boolean): string {
  if (!iso) return '';
  const d = new Date(Date.parse(iso) - 3 * 3_600_000);
  const date = `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
  return withTime ? `${date} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : date;
}

/** v1 money is a string with a decimal comma. */
const comma = (n: number) => n.toFixed(2).replace('.', ',');

export function toWire(o: Order): Record<string, unknown> {
  if (isV1(o.orderId)) {
    return {
      order_id: o.orderId,
      cust_id: o.customerId,
      order_status: V1_STATUS[o.status],
      purch_ts: brt(o.purchasedAt, true),
      appr_ts: brt(o.approvedAt, true),
      ship_ts: brt(o.shippedAt, true),
      deliv_ts: brt(o.deliveredAt, true), // empty string when not delivered
      est_deliv_dt: brt(o.estimatedDeliveryAt, false),
      items: o.items.map((i) => ({
        prod_id: i.productId,
        cat: i.category,
        price: comma(i.price),
        freight: comma(i.freight),
        sale_flag: i.onSale ? 'Y' : 'N',
      })),
      pay_type: V1_PAYMENT[o.payment.type],
      pay_installments: String(o.payment.installments),
      pay_total: comma(o.payment.value),
    };
  }
  return {
    orderId: o.orderId,
    customerId: o.customerId,
    status: o.status,
    timestamps: {
      purchasedAt: o.purchasedAt,
      approvedAt: o.approvedAt,
      shippedAt: o.shippedAt,
      deliveredAt: o.deliveredAt, // null when not delivered
      estimatedDeliveryAt: o.estimatedDeliveryAt,
    },
    items: o.items.map((i) => ({
      productId: i.productId,
      category: i.category,
      price: i.price,
      freight: i.freight,
      onSale: i.onSale,
    })),
    payment: { type: o.payment.type, installments: o.payment.installments, value: o.payment.value },
  };
}
