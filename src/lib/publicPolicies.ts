// The organization named "Public". A policy shared with it can be read by anyone
// with its link, signed in or not. (lambda/policies/index.js has the same id.)
export const PUBLIC_ORG = { id: 'fbc831ea-f0cc-4289-be6b-596f3c7f237f', name: 'Public' };

/** What the signed-out address gives of a policy shared with Public. */
export interface PublicPolicy {
  title: string;
  state: string | null;
  text: string;
  status: 'active' | 'deprecated';
  organization: string;
  updated_at: string;
}

const apiBase = () => (import.meta.env.VITE_API_BASE_URL || '').replace(/\/api\/?$/, '').replace(/\/$/, '');

/** The page for people. */
export const publicPolicyPageUrl = (id: string) => new URL(`${import.meta.env.BASE_URL}policies/${id}`, window.location.origin).href;
/** The same policy as plain text, for AI tools and link previews, which do not run the page. */
export const publicPolicyTextUrl = (id: string) => new URL(`${apiBase()}/api/public/policies/${id}/text`, window.location.origin).href;

/** Null when there is no such policy or it is not public. No session is sent, and nothing is kept in the app's saved cache. */
export async function fetchPublicPolicy(id: string): Promise<PublicPolicy | null> {
  const response = await fetch(`${apiBase()}/api/public/policies/${encodeURIComponent(id)}`, { cache: 'no-store' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return (await response.json()).policy;
}
