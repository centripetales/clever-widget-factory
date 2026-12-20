import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { manilaDate, sealedChartDocument, type ChartDataRow, type SealedChartMessage } from '@/lib/sealedChart';

export function SealedChart({ title, code, rows }: { title: string; code: string; rows: ChartDataRow[] }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const [height, setHeight] = useState(320);
  const navigate = useNavigate();
  const document = useMemo(() => sealedChartDocument(code), [code]);

  // The frame has no origin of its own to name, hence '*'; it only ever gets these rows.
  const send = useCallback(() => {
    frame.current?.contentWindow?.postMessage({ type: 'data', rows, today: manilaDate(Date.now()) }, '*');
  }, [rows]);

  useEffect(() => {
    const receive = (event: MessageEvent<SealedChartMessage>) => {
      if (event.source !== frame.current?.contentWindow) return;
      const message = event.data;
      if (message?.type === 'ready') {
        ready.current = true;
        send();
      } else if (message?.type === 'height' && Number.isFinite(message.height)) {
        setHeight(Math.min(Math.max(message.height, 100), 1200));
      } else if (message?.type === 'open' && rows.some((r) => r.canEdit && r.observationId === message.observationId)) {
        navigate(`/observations/edit/${message.observationId}`);
      }
    };
    window.addEventListener('message', receive);
    if (ready.current) send();
    return () => window.removeEventListener('message', receive);
  }, [rows, send, navigate]);

  return (
    <div className="rounded-lg border p-3">
      <h3 className="text-sm font-semibold mb-2">{title}</h3>
      {/* allow-scripts without allow-same-origin keeps the chart sealed off from the app. */}
      <iframe ref={frame} title={title} sandbox="allow-scripts" srcDoc={document} className="w-full border-0" style={{ height }} />
    </div>
  );
}
