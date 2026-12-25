export interface TallyItem {
  part_id: string;
  name: string;
  unit: string;
  quantity: number;
  price: number;
  total: number;
}

export interface CheckoutTally {
  reply: string;
  items: TallyItem[];
  total: number;
}

export type CheckoutResult =
  | { status: 'short'; short: number }
  | { status: 'done'; total: number; points: number; cash: number };

export interface StorePurchase {
  id: string;
  captured_at: string;
  buyer: string | null;
  photo_url: string | null;
  items: TallyItem[];
  total: number;
  points: number;
  cash: number;
  cash_method: 'Cash' | 'GCash' | null;
  allowance?: number;
  allowance_reason?: string;
  undone_at?: string;
}
