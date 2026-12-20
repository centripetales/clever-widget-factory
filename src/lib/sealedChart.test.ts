import { describe, it, expect, afterEach } from 'vitest';
import { chartDataRows, sealedChartDocument } from './sealedChart';
import eggsPerDay from '@/charts/eggsPerDay.chart.js?raw';
import type { GroupContainer } from './metricsChart';

const entry = (id: string, at: string, value: string) => ({
  id, observation_text: null, observed_by: 'me', observed_by_name: 'Me', observed_at: at, photos: null,
  metrics: [{ metric_id: 'm', metric_name: 'Eggs collected', value, unit: 'count', value_type: 'number' as const, min_value: null, max_value: null }],
});
const containers: GroupContainer[] = [{
  toolId: 't', toolName: 'Darag Chicken', sourceOrgId: 'o', sourceOrgName: '', sourcePhone: null, actions: [], experiences: [],
  observations: [
    entry('a', '2026-12-17T00:00:00Z', '5'),
    entry('b', '2026-12-17T08:00:00Z', '3'),
    entry('c', '2026-12-19T00:00:00Z', '16'),
  ],
}];

describe('sealed charts', () => {
  afterEach(() => { document.body.textContent = ''; });

  it('gives a chart one row per reading, on its Manila day', () => {
    const rows = chartDataRows(containers, () => true);
    expect(rows.map((r) => [r.day, r.value, r.observationId])).toEqual([
      ['2026-12-17', 5, 'a'], ['2026-12-17', 3, 'b'], ['2026-12-19', 16, 'c'],
    ]);
  });

  it('dates a reading by its submission, not its photo time', () => {
    const late = { ...containers[0], observations: [{ ...containers[0].observations[0], photos: [{ id: 'p', photo_url: 'x', photo_description: null, captured_at: '2026-12-17T16:30:00Z' }] }] };
    expect(chartDataRows([late], () => true)[0].day).toBe('2026-12-17');
  });

  it('keeps the chart off the network', () => {
    expect(sealedChartDocument('')).toContain("default-src 'none'");
  });

  it('averages the last 7 days, counting missed days as 0', () => {
    let draw: (message: unknown) => void = () => {};
    new Function('app', eggsPerDay)({ onData: (f: typeof draw) => { draw = f; }, open: () => {} });
    draw({ rows: chartDataRows(containers, () => true), today: '2026-12-25' });

    // Dec 17 to 24 is 8 days, so two full weeks end in it: (8 + 16) / 7, then 16 / 7.
    expect(document.querySelector('[data-line="average"]')!.getAttribute('points')!.split(' ')).toHaveLength(2);
    expect(document.body.textContent).toContain('7-day average, now 2.3 a day');
  });

  it('sums each day, counts a missed day as 0 and opens an entry', () => {
    let draw: (message: unknown) => void = () => {};
    const opened: string[] = [];
    new Function('app', eggsPerDay)({ onData: (f: typeof draw) => { draw = f; }, open: (id: string) => opened.push(id) });
    draw({ rows: chartDataRows(containers, () => true), today: '2026-12-20' });

    const totals = [...document.querySelectorAll('[data-day]')].map((n) => n.getAttribute('data-total'));
    expect(totals).toEqual(['8', '16']);
    const points = (line: string) => document.querySelector(`[data-line="${line}"]`)!.getAttribute('points')!.split(' ');
    expect(points('recorded')).toHaveLength(2);
    expect(points('zero')).toHaveLength(3);

    document.querySelector<SVGElement>('[data-day="2026-12-17"]')!.dispatchEvent(new MouseEvent('click'));
    document.querySelector<HTMLButtonElement>('button')!.click();
    expect(opened).toEqual(['a']);
  });
});
