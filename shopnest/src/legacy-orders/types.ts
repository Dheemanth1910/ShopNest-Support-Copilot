// The legacy system's INTERNAL record shape (what its database "really" holds).
// Callers never see this directly: the API serializes it into one of two wire formats (see serialize.ts).

export type Status = 'processing' | 'invoiced' | 'shipped' | 'delivered' | 'canceled';
export type PaymentType = 'credit_card' | 'boleto' | 'voucher' | 'cod';

export interface OrderItem {
  productId: string;
  category: string;
  price: number;
  freight: number;
  onSale: boolean;
}

export interface Order {
  orderId: string;
  customerId: string;
  status: Status;
  purchasedAt: string; // ISO 8601 UTC
  approvedAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  estimatedDeliveryAt: string;
  items: OrderItem[];
  payment: { type: PaymentType; installments: number; value: number };
}
