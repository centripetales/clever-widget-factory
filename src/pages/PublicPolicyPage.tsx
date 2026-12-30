import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { format } from 'date-fns';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { fetchPublicPolicy, type PublicPolicy } from '@/lib/publicPolicies';

// A policy shared with Public, for anyone with its link, signed in or not.
// Markdown in the text is formatted; HTML in it is shown as text, never run.
export default function PublicPolicyPage() {
  const { policyId = '' } = useParams();
  const [policy, setPolicy] = useState<PublicPolicy | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let current = true;
    setPolicy(undefined);
    setFailed(false);
    fetchPublicPolicy(policyId)
      .then((found) => current && setPolicy(found))
      .catch(() => current && setFailed(true));
    return () => { current = false; };
  }, [policyId]);

  const copy = async () => {
    if (!policy) return;
    await navigator.clipboard.writeText(policy.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <main className="min-h-screen bg-background p-4 max-w-3xl mx-auto space-y-4">
      {failed ? (
        <p className="text-sm text-destructive">Could not load this policy. Try again later.</p>
      ) : policy === undefined ? (
        <div className="flex items-center text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin mr-2" /> Loading…
        </div>
      ) : policy === null ? (
        <div className="space-y-1">
          <h1 className="text-xl font-semibold">Policy not found</h1>
          <p className="text-sm text-muted-foreground">There is no public policy at this address.</p>
        </div>
      ) : (
        <>
          <header className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {policy.organization} · Last changed {format(new Date(policy.updated_at), 'MMM d, yyyy')}
            </p>
            <h1 className="text-2xl font-semibold break-words">{policy.title}</h1>
            {policy.status === 'deprecated' && (
              <p role="status" className="rounded-md border border-destructive px-3 py-2 text-sm font-medium text-destructive">
                This policy is retired. It is no longer in use.
              </p>
            )}
            {policy.state && <p className="break-words text-muted-foreground">State: {policy.state}</p>}
            <Button variant="outline" size="sm" className="gap-2" onClick={copy}>
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? 'Copied' : 'Copy text'}
            </Button>
          </header>
          {/* Plain text keeps its line breaks */}
          <article className="prose dark:prose-invert max-w-none break-words [&_p]:whitespace-pre-line">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{policy.text}</ReactMarkdown>
          </article>
        </>
      )}
    </main>
  );
}
