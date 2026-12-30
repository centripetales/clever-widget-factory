import { useMemo, useState } from 'react';
import { Info, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useToolsData } from '@/hooks/tools/useToolsData';
import type { PolicyChange } from '@/hooks/usePolicies';
import type { Policy } from '@/types/policies';

interface PolicyFormDialogProps {
  /** The policy being edited; none for a new one. */
  policy: Policy | null;
  saving: boolean;
  /** The organizations a new policy can belong to, and the one the person is in now. */
  organizations?: { id: string; name: string }[];
  activeOrganizationId?: string;
  onSave: (change: PolicyChange) => void;
  onClose: () => void;
}

// Write a policy. Changing the state or text of one that actions follow asks
// whether it is a wording fix or a change of practice.
export function PolicyFormDialog({ policy, saving, organizations = [], activeOrganizationId, onSave, onClose }: PolicyFormDialogProps) {
  const [title, setTitle] = useState(policy?.title ?? '');
  const [state, setState] = useState(policy?.state ?? '');
  const [description, setDescription] = useState(policy?.description_text ?? '');
  const [reasoning, setReasoning] = useState(policy?.reasoning ?? '');
  const [asking, setAsking] = useState(false);
  const [ownerId, setOwnerId] = useState((organizations.find((o) => o.id === activeOrganizationId) ?? organizations[0])?.id);
  const initialAssetIds = useMemo(() => policy?.assets?.map((a) => a.asset_id) ?? [], [policy]);
  const [assetIds, setAssetIds] = useState<string[]>(initialAssetIds);
  const [assetSearch, setAssetSearch] = useState('');
  const { tools } = useToolsData();
  const own = useMemo(() => tools.filter((t) => !t.is_shared_inbound), [tools]);
  const assetName = (id: string) => own.find((t) => t.id === id)?.name ?? policy?.assets?.find((a) => a.asset_id === id)?.name ?? id;
  const matches = assetSearch.trim()
    ? own.filter((t) => !assetIds.includes(t.id) && t.name.toLowerCase().includes(assetSearch.trim().toLowerCase())).slice(0, 8)
    : [];

  const text = {
    title: title.trim(), state: state.trim(), description_text: description.trim(), reasoning: reasoning.trim(),
    ...(assetIds.length !== initialAssetIds.length || assetIds.some((id) => !initialAssetIds.includes(id)) ? { asset_ids: assetIds } : {}),
  };
  const complete = !!text.title && !!text.state && !!text.description_text;
  const sameState = !!policy?.state && text.state === policy.state.trim();

  // A new policy that keeps the old one's state shares it, so the two can be compared
  const replacement = () => {
    const withAssets = assetIds.length > 0 ? { ...text, asset_ids: assetIds } : text;
    if (!sameState || !policy?.state_id) return withAssets;
    const { state: _shared, ...rest } = withAssets;
    return { ...rest, state_id: policy.state_id };
  };

  const submit = () => {
    if (!policy) return onSave({ kind: 'create', text, ...(ownerId && ownerId !== activeOrganizationId && { organizationId: ownerId }) });
    const changesPractice = policy.status === 'active' && policy.action_count > 0
      && (text.description_text !== policy.description_text.trim() || (!!policy.state && !sameState));
    if (changesPractice) return setAsking(true);
    onSave({ kind: 'edit', id: policy.id, text });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{policy ? 'Edit policy' : 'New policy'}</DialogTitle>
          <DialogDescription>
            {asking && policy
              ? `This policy is used by ${policy.action_count} ${policy.action_count === 1 ? 'action' : 'actions'}. Is this a wording fix?`
              : 'In this state, do this. Sharing the reasoning is optional.'}
          </DialogDescription>
        </DialogHeader>
        {asking && policy ? (
          <>
            <p className="text-sm text-muted-foreground">
              If the practice itself has changed, save it as a new policy so earlier results are not mixed with new ones.
              The new policy starts without sources.
            </p>
            <DialogFooter className="flex-col gap-2 sm:flex-row sm:flex-wrap">
              <Button variant="ghost" onClick={() => setAsking(false)} disabled={saving}>Back</Button>
              <Button variant="outline" onClick={() => onSave({ kind: 'edit', id: policy.id, text })} disabled={saving}>
                Save as wording fix
              </Button>
              <Button onClick={() => onSave({ kind: 'replace', id: policy.id, text: replacement() })} disabled={saving}>
                Save as new policy and retire this one
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-4">
              {!policy && organizations.some((o) => o.id !== activeOrganizationId) && (
                <div className="space-y-1">
                  <Label htmlFor="policy-organization">Organization</Label>
                  <select
                    id="policy-organization" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}
                    className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  >
                    {organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </div>
              )}
              <div className="space-y-1">
                <Label htmlFor="policy-title">Title</Label>
                <Input id="policy-title" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="policy-state">State</Label>
                <Input id="policy-state" placeholder="Wine berries were sorted" value={state} onChange={(e) => setState(e.target.value)} />
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <Label htmlFor="policy-assets">Tools or parts it is about</Label>
                  <HoverCard>
                    <HoverCardTrigger asChild>
                      <Info className="h-4 w-4 text-muted-foreground" aria-label="About linking" />
                    </HoverCardTrigger>
                    <HoverCardContent className="text-sm">
                      Linked to the state, so other policies in the same state share them.
                    </HoverCardContent>
                  </HoverCard>
                </div>
                {assetIds.length > 0 && (
                  <ul className="flex flex-wrap gap-2">
                    {assetIds.map((id) => (
                      <li key={id} className="flex items-center gap-1 rounded-full border px-2 py-0.5 text-sm">
                        {assetName(id)}
                        <button type="button" aria-label={`Unlink ${assetName(id)}`} onClick={() => setAssetIds(assetIds.filter((a) => a !== id))}>
                          <X className="h-3 w-3" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <Input id="policy-assets" placeholder="Search tools" value={assetSearch} onChange={(e) => setAssetSearch(e.target.value)} />
                {matches.length > 0 && (
                  <ul className="rounded-md border">
                    {matches.map((t) => (
                      <li key={t.id}>
                        <button
                          type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-muted"
                          onClick={() => { setAssetIds([...assetIds, t.id]); setAssetSearch(''); }}
                        >
                          {t.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="space-y-1">
                <Label htmlFor="policy-text">Policy</Label>
                <Textarea id="policy-text" rows={10} value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="policy-reasoning">Reasoning (optional)</Label>
                <Textarea id="policy-reasoning" rows={3} value={reasoning} onChange={(e) => setReasoning(e.target.value)} />
              </div>
            </div>
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
              <Button onClick={submit} disabled={!complete || saving}>Save</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
