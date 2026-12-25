import { format, parseISO, startOfWeek } from 'date-fns';
import type { FinancialRecord } from '@/types/financialRecords';

export const ITEMIZATION_GROUPS = [
  { key: 'full', label: '100% itemized', color: 'hsl(145, 85%, 35%)' },
  { key: 'notRead', label: 'Items not read', color: 'hsl(35, 95%, 40%)' },
  { key: 'under', label: 'Under 100%', color: 'hsl(220, 90%, 45%)' },
  { key: 'over', label: 'Over 100%', color: 'hsl(345, 90%, 45%)' },
  { key: 'noPhoto', label: 'No photo, no items', color: 'hsl(270, 85%, 50%)' },
] as const;

export type ItemizationGroup = (typeof ITEMIZATION_GROUPS)[number]['key'];

export function itemizationGroup(record: FinancialRecord): ItemizationGroup {
  if (record.purchases_total === null || record.purchases_total === undefined) {
    return record.items_not_read ? 'notRead' : 'noPhoto';
  }
  const ratio = Number(record.purchases_total) / Number(record.amount);
  if (ratio < 0.995) return 'under';
  return ratio > 1.005 ? 'over' : 'full';
}

export type ItemizationWeek = { week: string; records: Record<ItemizationGroup, FinancialRecord[]> };

/** Expenses (money out) by the week they were made (from Monday), oldest first */
export function itemizationByWeek(records: FinancialRecord[]): ItemizationWeek[] {
  const weeks = new Map<string, ItemizationWeek['records']>();
  for (const record of records) {
    if (Number(record.amount) <= 0) continue;
    const week = format(startOfWeek(parseISO(record.transaction_date.slice(0, 10)), { weekStartsOn: 1 }), 'yyyy-MM-dd');
    const groups = weeks.get(week) ?? { full: [], notRead: [], under: [], over: [], noPhoto: [] };
    groups[itemizationGroup(record)].push(record);
    weeks.set(week, groups);
  }
  return [...weeks].sort(([a], [b]) => a.localeCompare(b)).map(([week, groups]) => ({ week, records: groups }));
}
