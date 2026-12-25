import type { FinancialRecordPerspective } from '@/types/financialRecords';

// What was seen or read in the photos, by part; what the model did not see is left out
export function FuelingPerspective({ perspective }: { perspective: FinancialRecordPerspective }) {
  const { vehicle, odometer, receipt, pump } = perspective.content;
  const lines = receipt.purchases.length;
  const row = (label: string, ...details: (string | false)[]) => <p>{label}: {details.filter(Boolean).join(', ')}</p>;

  return (
    <div className="text-sm space-y-1">
      {vehicle && <p className="font-medium">Fuel fill: {vehicle.name}</p>}
      {odometer.observed && row('Odometer', 'Observed', odometer.reading !== null && `${odometer.reading} km as read`)}
      {/* Lines can be read from a slip the model does not call a receipt */}
      {(receipt.observed || lines > 0) && row('Receipt', receipt.kind ? (receipt.kind === 'handwritten' ? 'Handwritten' : 'Printed') : receipt.observed && 'Observed', receipt.legibility === 'unreadable' && 'unreadable', lines > 0 && `${lines} ${lines === 1 ? 'line' : 'lines'} read`)}
      {pump.observed && row('Fuel pump', 'Observed', pump.liters !== null && `${pump.liters} L`, pump.octane ?? false)}
      <p className="text-muted-foreground">
        Read by {perspective.model_id} ({perspective.version}) · {new Date(perspective.created_at).toLocaleDateString()}
      </p>
    </div>
  );
}
