import { useAuth } from '@/hooks/useCognitoAuth';
import { useMyPositiveSum } from '@/hooks/positiveSum/usePositiveSum';
import { positiveSumBalance } from '@/lib/positiveSumBalance';

// The person's Positive Sum credit, spendable anywhere, shown unless it is zero.
// orgId is any Positive Sum org of theirs: the service answers with one balance.
export function StoreCredit({ orgId }: { orgId: string }) {
  const { user } = useAuth();
  const { data } = useMyPositiveSum(orgId);
  const credit = data && user?.userId ? Math.round(positiveSumBalance(data, user.userId)) : 0;
  if (credit === 0) return null;
  return (
    <div className="text-sm text-muted-foreground">
      Store Credits:{' '}
      <span className="text-lg font-bold text-green-600 dark:text-green-400">₱{credit.toLocaleString()}</span>
    </div>
  );
}
