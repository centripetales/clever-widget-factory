import { useState, useEffect } from 'react';
import { format } from 'date-fns';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { useOrganizations } from '@/hooks/useOrganizations';
import { useOrganization } from '@/hooks/useOrganization';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { useSharedStatus, type ShareEntityType } from '@/hooks/useSharedStatus';
import { useSaveShares } from '@/hooks/useSaveShares';
import { OfferDialog } from '@/components/OfferDialog';
import { PUBLIC_ORG } from '@/lib/publicPolicies';

interface ShareConfigurationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entityId: string;
  entityType: ShareEntityType;
  entityName: string;
  onSaved?: () => void;
}

// Who an action, tool, stock item or policy is shared with. Reads and writes go through
// TanStack Query (ENGINEERING_GUIDE.md): saving is optimistic, so the dialog
// closes at once and the hook reports the outcome.
export function ShareConfigurationDialog({
  open,
  onOpenChange,
  entityId,
  entityType,
  entityName,
  onSaved,
}: ShareConfigurationDialogProps) {
  const { organizations: allOrganizations, loading: orgsLoading } = useOrganizations();
  const { organization } = useOrganization();
  const { shares, isLoading: sharesLoading } = useSharedStatus(entityId, entityType);
  const saveShares = useSaveShares({ entityType, entityId, entityName, onSaved });

  // Public is a choice for everyone who shares a policy, first in the list: it is
  // anyone with the link. For the rest it is an organization like any other.
  const isPolicy = entityType === 'policy';
  const others = allOrganizations.filter(o => o.id !== organization?.id);
  const organizations: { id: string; name: string }[] = isPolicy ? [PUBLIC_ORG, ...others.filter(o => o.id !== PUBLIC_ORG.id)] : others;

  const [selectedOrgs, setSelectedOrgs] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  const [search, setSearch] = useState('');
  const [offering, setOffering] = useState(false);

  // Start from what it is shared with now, each time the dialog opens or that changes.
  const current = JSON.stringify(shares.map(s => [s.target_org_id, s.note || '']));
  useEffect(() => {
    if (!open) return;
    setSearch('');
    const saved = JSON.parse(current) as [string, string][];
    setSelectedOrgs(new Set(saved.map(([orgId]) => orgId)));
    setNote(saved[0]?.[1] ?? '');
  }, [open, current]);

  const handleToggle = (orgId: string) => {
    setSelectedOrgs((prev) => {
      const next = new Set(prev);
      next.has(orgId) ? next.delete(orgId) : next.add(orgId);
      return next;
    });
  };

  const handleSave = () => {
    saveShares.mutate({
      existing: shares,
      // An org it is already shared with stays, even if it isn't in the list shown here.
      targets: [...selectedOrgs].map(id => ({
        id,
        name: organizations.find(o => o.id === id)?.name ?? shares.find(sh => sh.target_org_id === id)?.target_org_name ?? '',
      })),
      note,
    });
    onOpenChange(false);
  };

  const isSubmitting = saveShares.isPending;
  const loading = sharesLoading || orgsLoading;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]" onClick={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>Share "{entityName}"</DialogTitle>
          <DialogDescription>
            Select organizations to share with. All members of a selected organization will be able to view this {entityType}.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-6 py-4">
          <div className="space-y-3">
            <Label>Organizations</Label>
            <Input
              placeholder="Search organizations"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {loading ? (
              <div className="text-sm text-slate-500">Loading...</div>
            ) : organizations.length === 0 ? (
              <div className="text-sm text-slate-500">No other organizations found.</div>
            ) : (
              <div className="grid gap-2 max-h-48 overflow-y-auto pr-2">
                {organizations.filter(o => o.name.toLowerCase().includes(search.trim().toLowerCase())).map((org) => (
                  <div
                    key={org.id}
                    className="flex items-center space-x-2 border rounded-md p-3 hover:bg-slate-50 transition-colors dark:border-slate-800 dark:hover:bg-slate-800/50"
                  >
                    <Checkbox
                      id={`share-org-${org.id}`}
                      checked={selectedOrgs.has(org.id)}
                      onCheckedChange={() => handleToggle(org.id)}
                    />
                    <Label htmlFor={`share-org-${org.id}`} className="cursor-pointer flex-1">
                      {org.name}
                      {isPolicy && org.id === PUBLIC_ORG.id && (
                        <span className="mt-1 block text-xs font-normal text-muted-foreground">
                          Anyone with the link can read the title, state and text, without signing in.
                        </span>
                      )}
                      {isPolicy && shares.filter(s => s.target_org_id === org.id && s.shared_at).slice(0, 1).map(s => (
                        <span key={s.state_id} className="mt-1 block text-xs font-normal text-muted-foreground">
                          Shared{s.shared_by ? ` by ${s.shared_by}` : ''} on {format(new Date(s.shared_at!), 'MMM d, yyyy')}
                        </span>
                      ))}
                    </Label>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-3">
            <Label htmlFor="share-note">Note (optional)</Label>
            <Textarea
              id="share-note"
              placeholder="Why are you sharing this?"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="resize-none"
              rows={2}
            />
          </div>
        </div>

        <DialogFooter>
          {(entityType === 'tool' || entityType === 'part') && (
            <Button variant="outline" className="sm:mr-auto" onClick={() => setOffering(true)}>
              Sell or rent…
            </Button>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={isSubmitting || loading}
            className="bg-emerald-600 hover:bg-emerald-700 text-white"
          >
            {isSubmitting ? 'Saving...' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
      {(entityType === 'tool' || entityType === 'part') && (
        <OfferDialog open={offering} onOpenChange={setOffering} entityId={entityId} entityType={entityType} entityName={entityName} />
      )}
    </Dialog>
  );
}
