import { describe, it, expect } from 'vitest';
import { itemizationByWeek } from '../itemization';
import type { FinancialRecord } from '@/types/financialRecords';

const record = (transaction_date: string, amount: number, purchases_total: string | null, items_not_read = false) =>
  ({ transaction_date, amount, purchases_total, items_not_read }) as FinancialRecord;

describe('itemizationByWeek', () => {
  it('groups expenses by week and by how much is itemized, leaving out money in', () => {
    const weeks = itemizationByWeek([
      record('2026-12-20T00:00:00.000Z', 100, '100.00'),
      record('2026-12-17T00:00:00.000Z', 100, '103.00'),
      record('2026-12-14T00:00:00.000Z', 100, '60.00'),
      record('2026-12-14T00:00:00.000Z', 100, null, true),
      record('2026-12-13T00:00:00.000Z', 100, null),
      record('2026-12-14T00:00:00.000Z', -500, '500.00'),
    ]);
    expect(weeks.map((w) => w.week)).toEqual(['2026-12-07', '2026-12-14']);
    expect(weeks[0].records.noPhoto).toHaveLength(1);
    const { full, over, under, notRead } = weeks[1].records;
    expect([full.length, over.length, under.length, notRead.length]).toEqual([1, 1, 1, 1]);
  });
});
