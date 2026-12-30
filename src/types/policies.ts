// An organization's policies, as the policies service returns them.
export type PolicyStatus = 'active' | 'deprecated';

/** An observation or experience a policy rests on. Its content is absent when it is not visible to you. */
export interface PolicySource {
  type: 'observation' | 'experience';
  id: string;
  text: string | null;
  date: string | null;
  by: string | null;
}

/** A tool or part the policy's state is about. */
export interface PolicyAsset {
  asset_id: string;
  type: 'tool' | 'part';
  name: string | null;
}

export interface Policy {
  id: string;
  title: string;
  description_text: string;
  /** The situation it applies in; missing only on one saved before policies had states. */
  state: string | null;
  state_id: string | null;
  /** Why we do it, when shared. */
  reasoning: string | null;
  status: PolicyStatus;
  /** How many actions follow it. */
  action_count: number;
  sources: PolicySource[];
  assets?: PolicyAsset[];
  /** The organization it belongs to. */
  organization_name?: string;
  /** Another organization's, shared with the active one: to read only. */
  is_shared_inbound?: boolean;
}

/** What a person writes; the sources are linked through Claude. */
export interface PolicyText {
  title: string;
  description_text: string;
  reasoning: string;
  /** The state in words, or the id of one to share; exactly one of them. */
  state?: string;
  state_id?: string;
  /** The tools and parts its state is about (the whole list). */
  asset_ids?: string[];
}
