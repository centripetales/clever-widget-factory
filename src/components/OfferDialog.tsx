import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiService, errorMessage } from '@/lib/apiService';
import { toast } from '@/hooks/use-toast';
import { useOrganizations } from '@/hooks/useOrganizations';
import { useOrganization } from '@/hooks/useOrganization';

type OfferKind = 'sale' | 'rental';

interface Offer {
  state_id: string;
  kind: OfferKind;
  price: number;
  description: string;
  shared_with: { id: string; name: string }[];
}

interface OfferDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entityId: string;
  entityType: 'tool' | 'part';
  entityName: string;
}

const offersKey = (entityType: string, entityId: string) => ['item_offers', entityType, entityId];

// Offer a tool or part for sale or rent. The description is an observation on the item (so it is
// searched like any other); the price and kind are its offer. Who sees it is a share of that
// observation. Changing an offer replaces it: the new one is made, shared the same way, and the
// old one withdrawn and kept as history.
export function OfferDialog({ open, onOpenChange, entityId, entityType, entityName }: OfferDialogProps) {
  const queryClient = useQueryClient();
  const { organizations: allOrganizations } = useOrganizations();
  const { organization } = useOrganization();
  const organizations = allOrganizations.filter(o => o.id !== organization?.id);
  const [kind, setKind] = useState<OfferKind>('sale');
  const [price, setPrice] = useState('');
  const [description, setDescription] = useState('');
  const [visibleTo, setVisibleTo] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const { data: offers = [] } = useQuery<Offer[]>({
    queryKey: offersKey(entityType, entityId),
    queryFn: async () => (await apiService.get<{ offers: Offer[] }>(`/api/offers/${entityType}/${entityId}`)).offers || [],
    enabled: open,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: offersKey(entityType, entityId) });
  const onError = (error: unknown) => toast({ title: 'Could not save offer', description: errorMessage(error), variant: 'destructive' });

  const reset = () => {
    setEditing(null);
    setPrice('');
    setDescription('');
    setVisibleTo(new Set());
  };

  const save = useMutation({
    mutationFn: async () => {
      const { state_id } = await apiService.post<{ state_id: string }>('/api/offers', {
        entity_type: entityType, entity_id: entityId, kind, price: Number(price), description,
      });
      await Promise.all([...visibleTo].map(orgId => apiService.post('/api/shares', {
        entity_type: 'state',
        entity_id: state_id,
        target_org_id: orgId,
        note: '',
        entity_name: `${entityName} offer`,
        target_org_name: organizations.find(o => o.id === orgId)?.name ?? '',
      })));
      if (editing) await apiService.delete(`/api/offers/${editing}`);
    },
    onSuccess: () => {
      toast({ title: 'Offer saved' });
      reset();
      refresh();
    },
    onError,
  });

  const withdraw = useMutation({
    mutationFn: (stateId: string) => apiService.delete(`/api/offers/${stateId}`),
    onSuccess: refresh,
    onError,
  });

  const edit = (o: Offer) => {
    setKind(o.kind);
    setPrice(String(o.price));
    setDescription(o.description);
    setVisibleTo(new Set(o.shared_with.map(org => org.id)));
    setEditing(o.state_id);
  };

  const toggle = (id: string) => {
    const next = new Set(visibleTo);
    next.has(id) ? next.delete(id) : next.add(id);
    setVisibleTo(next);
  };

  const valid = price !== '' && Number(price) >= 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px] max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>Offer "{entityName}"</DialogTitle>
          <DialogDescription>For sale or rent in the store, to the organizations you choose.</DialogDescription>
        </DialogHeader>

        {offers.length > 0 && (
          <div className="space-y-2">
            <Label>Current offers</Label>
            {offers.map(o => (
              <div key={o.state_id} className="flex items-center justify-between gap-2 border rounded-md p-2 text-sm">
                <div>
                  <div className="font-medium">
                    {o.kind === 'sale' ? 'For sale' : 'For rent'} ₱{o.price.toLocaleString('en-US')}{o.kind === 'rental' ? ' a day' : ''}
                  </div>
                  {o.description && <div>{o.description}</div>}
                  <div className="text-xs text-muted-foreground">
                    {o.shared_with.length ? `Shared with ${o.shared_with.map(org => org.name).join(', ')}` : 'Not shared with anyone yet'}
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <Button variant="outline" size="sm" onClick={() => edit(o)}>Edit</Button>
                  <Button variant="outline" size="sm" disabled={withdraw.isPending} onClick={() => withdraw.mutate(o.state_id)}>
                    Withdraw
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="grid gap-4 py-2">
          <RadioGroup value={kind} onValueChange={(v) => setKind(v as OfferKind)} className="flex gap-6">
            <div className="flex items-center gap-2"><RadioGroupItem value="sale" id="offer-sale" /><Label htmlFor="offer-sale">Sell</Label></div>
            <div className="flex items-center gap-2"><RadioGroupItem value="rental" id="offer-rental" /><Label htmlFor="offer-rental">Rent</Label></div>
          </RadioGroup>

          <div className="space-y-2">
            <Label htmlFor="offer-price">{kind === 'sale' ? 'Price (₱)' : 'Price per day (₱)'}</Label>
            <Input id="offer-price" type="number" min="0" value={price} onChange={(e) => setPrice(e.target.value)} />
          </div>

          <div className="space-y-2">
            <Label htmlFor="offer-description">Description</Label>
            <Textarea id="offer-description" rows={3} className="resize-none" value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>

          <div className="space-y-2">
            <Label>Visible to</Label>
            <Input placeholder="Search organizations" value={search} onChange={(e) => setSearch(e.target.value)} />
            <div className="grid gap-2 max-h-40 overflow-y-auto pr-2">
              {organizations.filter(o => o.name.toLowerCase().includes(search.trim().toLowerCase())).map(org => (
                <div key={org.id} className="flex items-center space-x-2 border rounded-md p-2">
                  <Checkbox id={`offer-to-${org.id}`} checked={visibleTo.has(org.id)} onCheckedChange={() => toggle(org.id)} />
                  <Label htmlFor={`offer-to-${org.id}`} className="cursor-pointer flex-1">{org.name}</Label>
                </div>
              ))}
            </div>
          </div>
        </div>

        <DialogFooter>
          {editing && <Button variant="outline" onClick={reset}>Cancel edit</Button>}
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button disabled={!valid || save.isPending} onClick={() => save.mutate()} className="bg-emerald-600 hover:bg-emerald-700 text-white">
            {save.isPending ? 'Saving...' : editing ? 'Save changes' : 'Make offer'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
