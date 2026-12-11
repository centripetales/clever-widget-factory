/** What is still owed on a Credit sale (negative when overpaid), from its amount and its payments. */
export function creditStatus(record: { amount: number | string; amount_paid?: number | string | null }) {
  const total = Math.round(Math.abs(Number(record.amount)) * 100);
  const paid = Math.round(Number(record.amount_paid ?? 0) * 100);
  const owed = (total - paid) / 100;
  const label = owed < 0 ? 'Overpaid' : owed === 0 ? 'Paid' : paid > 0 ? 'Partly paid' : 'Unpaid';
  return { owed, label, overpaid: Math.max(-owed, 0) };
}

export const peso = (n: number) =>
  '₱' + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
