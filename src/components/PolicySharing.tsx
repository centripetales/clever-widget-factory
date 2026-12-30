import { useState } from 'react';
import { Link2, Share2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ShareConfigurationDialog } from '@/components/ShareConfigurationDialog';
import { useSharedStatus } from '@/hooks/useSharedStatus';
import { useToast } from '@/hooks/use-toast';
import { PUBLIC_ORG, publicPolicyPageUrl, publicPolicyTextUrl } from '@/lib/publicPolicies';
import type { Policy } from '@/types/policies';

// Who a policy is shared with, and its links once anyone can read it.
export function PolicySharing({ policy }: { policy: Policy }) {
  const { shares } = useSharedStatus(policy.id, 'policy');
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const isPublic = shares.some((s) => s.target_org_id === PUBLIC_ORG.id);

  const copy = async (url: string) => {
    await navigator.clipboard.writeText(url);
    toast({ title: 'Link copied', description: url });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" className="gap-2" onClick={() => setOpen(true)}>
        <Share2 className="h-4 w-4" />
        Share
      </Button>
      {isPublic && (
        <>
          <Button variant="outline" size="sm" className="gap-2" onClick={() => copy(publicPolicyPageUrl(policy.id))}>
            <Link2 className="h-4 w-4" />
            Copy public link
          </Button>
          <Button variant="ghost" size="sm" onClick={() => copy(publicPolicyTextUrl(policy.id))}>Copy link for AI tools</Button>
        </>
      )}
      {shares.length > 0 && (
        <span className="text-xs text-muted-foreground">Shared with {[...new Set(shares.map((s) => s.target_org_name))].join(', ')}</span>
      )}
      {open && (
        <ShareConfigurationDialog open={open} onOpenChange={setOpen} entityId={policy.id} entityType="policy" entityName={policy.title} />
      )}
    </div>
  );
}
