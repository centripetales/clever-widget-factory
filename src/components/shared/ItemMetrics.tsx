import { useMemo } from 'react';
import { Loader2 } from 'lucide-react';
import { GroupMetricsGrid } from '@/components/shared/GroupMetricsGrid';
import { useMetrics } from '@/hooks/metrics/useMetrics';
import { useOrganization } from '@/hooks/useOrganization';
import { useAuth } from '@/hooks/useCognitoAuth';
import { SealedChart } from '@/components/shared/SealedChart';
import { chartDataRows } from '@/lib/sealedChart';
import eggsPerDay from '@/charts/eggsPerDay.chart.js?raw';
import { itemContainer, type ItemObservation } from '@/lib/metricsChart';

// Charts of one tool or part's own metrics, from the observations in its history.
export function ItemMetrics({ itemId, itemName, observations, loading }: {
  itemId: string;
  itemName: string;
  observations: ItemObservation[];
  loading?: boolean;
}) {
  const { organization, isAdmin } = useOrganization();
  const { data: metrics, isLoading } = useMetrics(itemId);
  const organizationId = organization?.id;
  const containers = useMemo(
    () => (organizationId ? [itemContainer({ id: itemId, name: itemName, organizationId }, metrics ?? [], observations)] : []),
    [itemId, itemName, organizationId, metrics, observations]
  );

  const { user } = useAuth();
  const rows = useMemo(
    () => chartDataRows(containers, (observedBy) => !!user && (user.userId === observedBy || isAdmin)),
    [containers, user, isAdmin]
  );

  if (loading || isLoading || !organizationId) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="h-6 w-6 animate-spin mr-2" /> Loading metrics...
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {rows.some((r) => r.metric === 'Eggs collected') && <SealedChart title="Eggs collected per day" code={eggsPerDay} rows={rows} />}
      <GroupMetricsGrid orgId={organizationId} containers={containers} hideContainerName />
    </div>
  );
}
