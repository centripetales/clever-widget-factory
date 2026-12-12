import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiService } from '@/lib/apiService';
import { offlineMutationConfig } from '@/lib/queryConfig';
import { toolsQueryKey, partsQueryKey, toolHistoryQueryKey, partHistoryQueryKey } from '@/lib/queryKeys';

export function useAssetMutations() {
  const queryClient = useQueryClient();

  const createTool = useMutation({
    mutationFn: async (data: any) => {
      // Get tempId from data if it was added by onMutate
      const tempId = data.__tempId;
      delete data.__tempId; // Remove temp marker before sending to API
      
      const result = await apiService.post('/tools', data, { optimisticId: tempId });
      return result.data;
    },
    onMutate: async (newTool) => {
      await queryClient.cancelQueries({ queryKey: toolsQueryKey() });
      const previousTools = queryClient.getQueryData(toolsQueryKey());
      
      // Optimistically add the new tool to cache
      const tempId = 'temp-' + Date.now();
      queryClient.setQueryData(toolsQueryKey(), (old: any[]) => 
        old ? [...old, { ...newTool, id: tempId, created_at: new Date().toISOString() }] : [{ ...newTool, id: tempId }]
      );
      
      // Add tempId to data so mutationFn can access it
      newTool.__tempId = tempId;
      
      return { previousTools, tempId };
    },
    onError: (err, variables, context) => {
      if (context?.previousTools) {
        queryClient.setQueryData(toolsQueryKey(), context.previousTools);
      }
    },
    ...offlineMutationConfig,
  });

  const createPart = useMutation({
    mutationFn: async (data: any) => {
      // Get tempId from data if it was added by onMutate
      const tempId = data.__tempId;
      delete data.__tempId; // Remove temp marker before sending to API
      
      const result = await apiService.post('/parts', data, { optimisticId: tempId });
      return result.data;
    },
    onMutate: async (newPart) => {
      await queryClient.cancelQueries({ queryKey: partsQueryKey() });
      const previousParts = queryClient.getQueryData(partsQueryKey());
      
      // Optimistically add the new part to cache
      const tempId = 'temp-' + Date.now();
      queryClient.setQueryData(partsQueryKey(), (old: any[]) => 
        old ? [...old, { ...newPart, id: tempId, created_at: new Date().toISOString() }] : [{ ...newPart, id: tempId }]
      );
      
      // Add tempId to data so mutationFn can access it
      newPart.__tempId = tempId;
      
      return { previousParts, tempId };
    },
    onError: (err, variables, context) => {
      if (context?.previousParts) {
        queryClient.setQueryData(partsQueryKey(), context.previousParts);
      }
    },
    ...offlineMutationConfig,
  });

  const updatePart = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: any }) => {
      const result = await apiService.put(`/parts/${id}`, data);
      return result.data;
    },
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: partsQueryKey() });
      const previousParts = queryClient.getQueryData(partsQueryKey());
      queryClient.setQueryData(partsQueryKey(), (old: any[]) => 
        old?.map(part => part.id === variables.id ? { ...part, ...variables.data } : part)
      );
      return { previousParts };
    },
    onError: (err, variables, context) => {
      if (context?.previousParts) {
        queryClient.setQueryData(partsQueryKey(), context.previousParts);
      }
    },
    onSettled: (data, error, variables) => {
      queryClient.invalidateQueries({ queryKey: partsQueryKey() });
      if (variables?.id) {
        queryClient.invalidateQueries({ queryKey: partHistoryQueryKey(variables.id) });
      }
    },
    ...offlineMutationConfig,
  });

  const updateTool = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: any }) => {
      const result = await apiService.put(`/tools/${id}`, data);
      return result.data;
    },
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: toolsQueryKey() });
      const previousTools = queryClient.getQueryData(toolsQueryKey());
      queryClient.setQueryData(toolsQueryKey(), (old: any[]) => 
        old?.map(tool => tool.id === variables.id ? { ...tool, ...variables.data } : tool)
      );
      return { previousTools };
    },
    onError: (err, variables, context) => {
      if (context?.previousTools) {
        queryClient.setQueryData(toolsQueryKey(), context.previousTools);
      }
    },
    onSettled: (data, error, variables) => {
      queryClient.invalidateQueries({ queryKey: toolsQueryKey() });
      if (variables?.id) {
        queryClient.invalidateQueries({ queryKey: toolHistoryQueryKey(variables.id) });
      }
    },
    ...offlineMutationConfig,
  });

  const createPartsHistory = useMutation({
    mutationFn: async (data: any) => {
      const result = await apiService.post('/parts_history', data);
      // A change applied on the server also says the part's Stock metric and the quantity it left.
      return result.stock_metric_id !== undefined
        ? { ...result.data, stock_metric_id: result.stock_metric_id, batch_metric_id: result.batch_metric_id, new_quantity: Number(result.part?.current_quantity) }
        : result.data;
    },
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: ['parts_history'] });
      const previousHistory = queryClient.getQueryData(['parts_history']);
      queryClient.setQueryData(['parts_history'], (old: any[]) => 
        old ? [...old, { ...variables, id: 'temp-' + Date.now() }] : [variables]
      );
      return { previousHistory };
    },
    onError: (err, variables, context) => {
      if (context?.previousHistory) {
        queryClient.setQueryData(['parts_history'], context.previousHistory);
      }
    },
    onSettled: (data, error, variables) => {
      queryClient.invalidateQueries({ queryKey: ['parts_history'] });
      queryClient.invalidateQueries({ queryKey: ['inventoryData'] });
      // A change without old/new quantities changes the stock on the server.
      queryClient.invalidateQueries({ queryKey: partsQueryKey() });
      if (variables?.part_id) {
        queryClient.invalidateQueries({ queryKey: partHistoryQueryKey(variables.part_id) });
      }
    },
    ...offlineMutationConfig,
  });

  const deletePart = useMutation({
    mutationFn: async (id: string) => {
      const result = await apiService.delete(`/parts/${id}`);
      // { id, removed: true } when hidden (has history), { id, deleted: true } when erased
      return result.data as { id: string; removed?: boolean; deleted?: boolean };
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: partsQueryKey() });
      const previousParts = queryClient.getQueryData(partsQueryKey());
      queryClient.setQueryData(partsQueryKey(), (old: any[]) => 
        old?.filter(part => part.id !== id)
      );
      return { previousParts };
    },
    onError: (err, id, context) => {
      if (context?.previousParts) {
        queryClient.setQueryData(partsQueryKey(), context.previousParts);
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: partsQueryKey() });
    },
    ...offlineMutationConfig,
  });

  const restorePart = useMutation({
    mutationFn: async (id: string) => {
      const result = await apiService.post(`/parts/${id}/restore`, {});
      return result.data;
    },
    onSettled: () => {
      // Also refreshes the removed-parts list: ['parts', 'removed'] shares this prefix
      queryClient.invalidateQueries({ queryKey: partsQueryKey() });
    },
    ...offlineMutationConfig,
  });

  return {
    createTool,
    createPart,
    updatePart,
    updateTool,
    createPartsHistory,
    deletePart,
    restorePart,
  };
}
