import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { useStorePurchases, useUndoPurchase } from '@/hooks/useStoreCheckout';
import { getImageUrl } from '@/lib/imageUtils';

const peso = (n: number) => `₱${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

// Recent purchases, for leadership and admins to look over and undo.
export function StorePurchases() {
  const { data: purchases = [] } = useStorePurchases();
  const undo = useUndoPurchase();
  const { toast } = useToast();
  if (purchases.length === 0) return null;

  const undoPurchase = async (id: string) => {
    try {
      const { cash_record_left } = await undo.mutateAsync(id);
      toast({
        title: 'Purchase undone',
        description: cash_record_left ? 'Its cash record is still in Finances. Correct it there.' : 'Stock and points are back.',
      });
    } catch (error) {
      toast({ title: 'Could not undo', description: error instanceof Error ? error.message : undefined, variant: 'destructive' });
    }
  };

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">Purchases</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Purchases</DialogTitle>
          <DialogDescription>The latest store checkouts.</DialogDescription>
        </DialogHeader>
        <ul className="space-y-3">
          {purchases.map(p => (
            <li key={p.id} className={`flex gap-3 rounded-lg border p-3 text-sm ${p.undone_at ? 'opacity-50' : ''}`}>
              {p.photo_url && (
                <a href={getImageUrl(p.photo_url) || p.photo_url} target="_blank" rel="noreferrer" className="shrink-0">
                  <img src={getImageUrl(p.photo_url) || p.photo_url} alt="Evidence" className="h-16 w-16 rounded object-cover" />
                </a>
              )}
              <div className="min-w-0 flex-1">
                <p className="font-medium">{p.buyer || 'Unknown'} · {new Date(p.captured_at).toLocaleString()}</p>
                <p>{p.items.map(i => `${i.quantity} ${i.unit} ${i.name}`).join(', ')}</p>
                <p className="text-muted-foreground">
                  {peso(p.points)} points{p.cash > 0 ? ` + ${peso(p.cash)} ${p.cash_method}` : ''}
                </p>
                {p.allowance !== undefined && (
                  <p className="text-muted-foreground">Allowed {peso(p.allowance)} below zero: {p.allowance_reason}</p>
                )}
              </div>
              {p.undone_at
                ? <span className="text-xs">Undone</span>
                : <Button size="sm" variant="outline" disabled={undo.isPending} onClick={() => undoPurchase(p.id)}>Undo</Button>}
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
