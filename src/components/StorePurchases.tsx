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
      await undo.mutateAsync(id);
      toast({ title: 'Purchase undone', description: 'Stock and points are back, and any cash record is removed.' });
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
              <div className="flex shrink-0 flex-col gap-1">
                {p.photo_urls.map(url => (
                  <a key={url} href={getImageUrl(url) || url} target="_blank" rel="noreferrer">
                    <img src={getImageUrl(url) || url} alt="Evidence" className="h-16 w-16 rounded object-cover" />
                  </a>
                ))}
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-medium">{p.buyer || 'Unknown'} · {new Date(p.captured_at).toLocaleString()}</p>
                <p>{p.items.map(i => `${i.quantity} ${i.unit} ${i.name}`).join(', ')}</p>
                <p className="text-muted-foreground">
                  {peso(p.points)} points{p.cash > 0 ? ` + ${peso(p.cash)} ${p.cash_method}` : ''}
                </p>
                {p.cash_seen && <p className="text-muted-foreground">{p.box ? `Box ${p.box}. ` : ''}Counted {peso(p.cash_counted ?? 0)}: {p.cash_seen}</p>}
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
