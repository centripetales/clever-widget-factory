// A sealed chart is a self-contained script that runs in a sandboxed frame: it cannot reach
// the app, its sign-in or (by the frame's content policy) the network. It only gets the rows
// below and can only ask for what SealedChartMessage lists. Saved charts will depend on
// ChartDataRow, so add to it rather than change it.
import type { GroupContainer } from '@/lib/metricsChart';

export interface ChartDataRow {
  time: string; // ISO; when the observation was submitted
  day: string; // YYYY-MM-DD, Manila
  assetId: string;
  asset: string;
  metric: string;
  value: number;
  unit: string | null;
  observationId: string;
  canEdit: boolean;
}

export type SealedChartMessage =
  | { type: 'ready' }
  | { type: 'height'; height: number }
  | { type: 'open'; observationId: string };

export const manilaDate = (time: string | number | Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(time));

export function chartDataRows(containers: GroupContainer[], canEdit: (observedBy: string) => boolean): ChartDataRow[] {
  return containers
    .flatMap((c) => c.observations.flatMap((o) => {
      // Not the photo time: stored photo times are Manila clock time marked as UTC, 8 hours late.
      const time = o.observed_at;
      return (o.metrics ?? [])
        .filter((m) => m.value_type === 'number' && Number.isFinite(Number(m.value)))
        .map((m) => ({
          time,
          day: manilaDate(time),
          assetId: c.toolId,
          asset: c.toolName,
          metric: m.metric_name,
          value: Number(m.value),
          unit: m.unit,
          observationId: o.id,
          canEdit: canEdit(o.observed_by),
        }));
    }))
    .sort((a, b) => a.time.localeCompare(b.time));
}

// What the chart script can call: app.onData(draw) and app.open(observationId).
const BRIDGE = `
  const app = {
    onData(draw) {
      addEventListener('message', (e) => { if (e.source === parent && e.data && e.data.type === 'data') draw(e.data); });
      new ResizeObserver(() => parent.postMessage({ type: 'height', height: document.body.offsetHeight }, '*')).observe(document.body);
      parent.postMessage({ type: 'ready' }, '*');
    },
    open(observationId) { parent.postMessage({ type: 'open', observationId }, '*'); },
  };
`;

export function sealedChartDocument(code: string): string {
  const script = (source: string) => `<script>${source.replace(/<\/script/gi, '<\\/script')}</script>`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<style>html,body{margin:0;padding:0;font-family:system-ui,sans-serif;color:#0f172a;background:#fff}
/* The frame grows to the body's height, so it never scrolls; flow-root counts child margins in it. */
html{overflow:hidden}body{display:flow-root}svg{display:block}</style>
</head><body>${script(BRIDGE)}${script(code)}</body></html>`;
}
