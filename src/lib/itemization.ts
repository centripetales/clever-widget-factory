import { format, parseISO, startOfWeek } from 'date-fns';
import type { FinancialRecord } from '@/types/financialRecords';

export const ITEMIZATION_GROUPS = [
  { key: 'full', label: '100% itemized', color: '#4f46e5' },
  { key: 'notRead', label: 'Missing items', color: '#00e5ff' },
  { key: 'under', label: 'Under 100%', color: '#3b82f6' },
  { key: 'over', label: 'Over 100%', color: '#a855f7' },
  { key: 'noPhoto', label: 'No photo, no items', color: '#f59e0b' },
] as const;

const UNREAD_LABELS = {
  failed: 'Analysis failed',
  unreadable: 'Receipt unreadable',
  not_saved: 'Items not saved',
  no_receipt: 'No receipt found',
} as const;

/** Why an expense with photos has no items */
export const unreadLabel = (status: FinancialRecord['analysis_status']) => (status ? UNREAD_LABELS[status] : 'Not analyzed');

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
