export interface TallyItem {
  part_id: string;
  name: string;
  unit: string;
  quantity: number;
  price: number;
  total: number;
  shown?: boolean; // a photo has shown it
}

export interface ChatTurn {
  who: 'cashier' | 'buyer';
  text: string;
}

export interface CheckoutTally {
  reply: string;
  items: TallyItem[];
  total: number;
  seen: string[]; // part ids the photo sent now shows
  box?: number; // where cash would go next
}

export type CheckoutResult =
  | { status: 'short'; short: number }
  | { status: 'cash_short'; due: number; counted: number; seen: string }
  // seen and counted: what the picture of the cash showed
  | { status: 'done'; total: number; points: number; cash: number; seen?: string; counted?: number; box?: number };

export interface StorePurchase {
  id: string;
  captured_at: string;
  buyer: string | null;
  photo_urls: string[];
  items: TallyItem[];
  total: number;
  points: number;
  cash: number;
  cash_method: 'Cash' | 'GCash' | null;
  allowance?: number;
  allowance_reason?: string;
  cash_counted?: number;
  cash_seen?: string;
  box?: number;
  undone_at?: string;
}
