import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { X, Info } from 'lucide-react';
import { useEffect } from 'react';
import { useMetrics } from '@/hooks/metrics/useMetrics';
import { validateMetricValue, describeRange } from '@/lib/metricValue';
import { isEntryMetric } from '@/lib/metricsApi';

interface MetricsInputProps {
  // A tool or a part.
  toolId: string;
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  // Reports whether any entered value doesn't fit its metric, so the form
  // can hold off saving.
  onErrorsChange?: (hasErrors: boolean) => void;
}

export function MetricsInput({ toolId, values, onChange, onErrorsChange }: MetricsInputProps) {
  const { data: allMetrics, isLoading } = useMetrics(toolId);
  const metrics = allMetrics?.filter(isEntryMetric);

  const errors: Record<string, string> = {};
  for (const metric of metrics ?? []) {
    const error = validateMetricValue(metric, values[metric.metric_id] ?? '');
    if (error) errors[metric.metric_id] = error;
  }
  const hasErrors = Object.keys(errors).length > 0;
  useEffect(() => {
    onErrorsChange?.(hasErrors);
  }, [hasErrors, onErrorsChange]);

  const handleChange = (metricId: string, value: string) => {
    onChange({
      ...values,
      [metricId]: value,
    });
  };

  const handleDelete = (metricId: string) => {
    const newValues = { ...values };
    delete newValues[metricId];
    onChange(newValues);
  };

  if (isLoading) {
    return <div className="text-sm text-muted-foreground">Loading metrics...</div>;
  }

  if (!metrics || metrics.length === 0) {
    return <div className="text-sm text-muted-foreground">No metrics defined.</div>;
  }

  return (
    <TooltipProvider>
      <div className="space-y-2">
        {metrics.map((metric) => (
          <div key={metric.metric_id}>
          {/* On a phone the name goes above the box, which otherwise gets too narrow to show what is typed. */}
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
            <div className="flex items-center gap-1 flex-shrink-0">
              <Label htmlFor={`metric-${metric.metric_id}`} className="text-sm whitespace-nowrap">
                {metric.name}
              </Label>
              {(metric.benchmark_value !== null || metric.details) && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info className="h-3.5 w-3.5 text-muted-foreground cursor-help flex-shrink-0" />
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs">
                    <div className="space-y-1">
                      {metric.benchmark_value !== null && (
                        <p className="text-sm">
                          <span className="font-medium">Benchmark:</span> {metric.benchmark_value} {metric.unit || ''}
                        </p>
                      )}
                      {metric.details && (
                        <p className="text-sm">{metric.details}</p>
                      )}
                    </div>
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
            <div className="flex flex-1 min-w-0 items-center gap-2">
            {/* The clear button sits inside the box, so typing does not change its width. */}
            <div className="relative flex-1 min-w-0">
              <Input
                id={`metric-${metric.metric_id}`}
                type="text"
                inputMode={metric.value_type === 'number' ? 'decimal' : 'text'}
                value={values[metric.metric_id] || ''}
                onChange={(e) => handleChange(metric.metric_id, e.target.value)}
                placeholder={
                  metric.value_type === 'text'
                    ? 'What you saw (leave blank if nothing)'
                    : describeRange(metric) ?? 'Enter value'
                }
                aria-invalid={!!errors[metric.metric_id]}
                className={`w-full ${values[metric.metric_id] ? 'pr-10' : ''} ${errors[metric.metric_id] ? 'border-destructive' : ''}`}
              />
              {values[metric.metric_id] && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => handleDelete(metric.metric_id)}
                  className="absolute right-0 top-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
            {metric.value_type === 'number' && metric.unit && (
              <span className="text-sm text-muted-foreground whitespace-nowrap flex-shrink-0">
                {metric.unit}
              </span>
            )}
            </div>
          </div>
          {errors[metric.metric_id] && (
            <p className="text-xs text-destructive mt-1">{errors[metric.metric_id]}</p>
          )}
          </div>
        ))}
      </div>
    </TooltipProvider>
  );
}
