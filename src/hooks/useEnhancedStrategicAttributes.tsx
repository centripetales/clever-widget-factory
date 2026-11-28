import { useMemo, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/hooks/useCognitoAuth';
import { useStrategicAttributes, CompanyAverage, StrategicAttributeType } from './useStrategicAttributes';
import { fetchActions, fetchActionScores, fetchOrganizationMembers } from '@/lib/queryFetchers';
import type { OrganizationMemberSummary } from '@/types/organization';
import { allActionsQueryKey, actionScoresQueryKey } from '@/lib/queryKeys';
import { offlineQueryConfig } from '@/lib/queryConfig';

export interface EnhancedAttributeAnalytics {
  userId: string;
  userName: string;
  userRole: string;
  attributes: Record<StrategicAttributeType, number>;
  scoreCount?: Record<StrategicAttributeType, number>;
  totalActions?: number;
}

interface ActionScore {
  id: string;
  created_by: string;
  scores: Array<{
    score_name: string;
    score: number;
    reason: string;
    how_to_improve?: string;
  }>;
  contexts: Array<{
    context_service: string;
    context_id: string;
  }>;
  created_at: string;
  // Enriched fields (added by frontend)
  assigned_to?: string;
  full_name?: string;
}

export interface EnhancedAttributeFilters {
  userIds?: string[];
  startDate?: string;
  endDate?: string;
}

type AnalyticsOrganizationMember = OrganizationMemberSummary & {
  role?: string | null;
};

type ActionRecord = {
  id: string;
  assigned_to?: string | null;
  full_name?: string | null;
};

export function useEnhancedStrategicAttributes(filters: EnhancedAttributeFilters = {}) {
  const { attributes, loading: attributesLoading, fetchAttributes } = useStrategicAttributes();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { startDate, endDate } = filters;

  const organizationMembersQuery = useQuery<AnalyticsOrganizationMember[]>({
    queryKey: ['organization_members'],
    queryFn: async () => (await fetchOrganizationMembers()) as AnalyticsOrganizationMember[],
    enabled: Boolean(user?.userId),
    staleTime: Infinity,
    gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const actionsQuery = useQuery<ActionRecord[]>({
    queryKey: allActionsQueryKey(),
    queryFn: async () => (await fetchActions()) as ActionRecord[],
    enabled: Boolean(user?.userId),
    ...offlineQueryConfig,
    staleTime: 60 * 1000, // Override with shorter staleTime for actions
  });

  const actionScoresQuery = useQuery<ActionScore[]>({
    queryKey: actionScoresQueryKey(startDate, endDate),
    queryFn: () => fetchActionScores({ startDate, endDate }) as Promise<ActionScore[]>,
    enabled: Boolean(user?.userId && startDate && endDate), // Only fetch when dates are available
    ...offlineQueryConfig,
    staleTime: 60 * 1000, // Override with shorter staleTime for action scores
  });

  const organizationMembers = useMemo(
    () => organizationMembersQuery.data ?? [],
    [organizationMembersQuery.data]
  );

  const actions = useMemo(
    () => actionsQuery.data ?? [],
    [actionsQuery.data]
  );

  const actionScores = useMemo<ActionScore[]>(() => {
    const actionsMap = new Map(actions.map(action => [action.id, action]));
    const memberMap = new Map(
      organizationMembers.map(member => [member.user_id, member])
    );

    return (actionScoresQuery.data ?? []).map((analysis) => {
      // Find action_id from contexts
      const actionContext = analysis.contexts?.find((ctx: any) => ctx.context_service === 'action_score');
      const actionId = actionContext?.context_id;
      const action = actionId ? actionsMap.get(actionId) : undefined;
      const assignee = action?.assigned_to ? memberMap.get(action.assigned_to) : undefined;
      
      return {
        ...analysis,
        assigned_to: action?.assigned_to,
        full_name: assignee?.full_name || action?.full_name || 'Unknown User',
      };
    });
  }, [actionScoresQuery.data, actions, organizationMembers]);

  const getAttributeAnalytics = useCallback(() => {
    if (!attributes || attributes.length === 0) {
      return [];
    }

    const memberMap = new Map(
      organizationMembers.map(member => [member.user_id, member])
    );

    const userMap = new Map<string, EnhancedAttributeAnalytics>();

    attributes.forEach(attr => {
      if (!userMap.has(attr.user_id)) {
        const member = memberMap.get(attr.user_id);
        userMap.set(attr.user_id, {
          userId: attr.user_id,
          userName: member?.full_name || 'Unknown User',
          userRole: member?.role || 'member',
          attributes: {} as Record<StrategicAttributeType, number>,
          totalActions: 0
        });
      }

      const user = userMap.get(attr.user_id)!;
      user.attributes[attr.attribute_type] = attr.level;
    });

    return Array.from(userMap.values());
  }, [attributes, organizationMembers]);

  const getCompanyAverage = (): { attributes: CompanyAverage[] } => {
    // TODO: Calculate actual company averages
    return { attributes: [] };
  };

  const getIssueAnalytics = (userIds?: string[], startDate?: string, endDate?: string): EnhancedAttributeAnalytics[] => {
    // TODO: Implement issue analytics when issue scoring is available
    return [];
  };

  const isLoading =
    attributesLoading ||
    organizationMembersQuery.isLoading ||
    actionScoresQuery.isLoading ||
    actionsQuery.isLoading;

  const fetchAllData = useCallback(async (_userIds?: string[], startParam?: string, endParam?: string) => {
    const nextStart = startParam ?? startDate;
    const nextEnd = endParam ?? endDate;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: allActionsQueryKey() }),
      queryClient.invalidateQueries({ queryKey: actionScoresQueryKey(nextStart, nextEnd) }),
    ]);
  }, [endDate, queryClient, startDate]);

  return {
    attributes,
    actionScores,
    organizationMembers,
    isLoading,
    fetchAttributes,
    getAttributeAnalytics,
    getIssueAnalytics,
    getCompanyAverage,
    fetchAllData,
  };
}
