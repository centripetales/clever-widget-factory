import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiService, getApiData } from '@/lib/apiService';
import type { CheckoutResult, CheckoutTally, StorePurchase, TallyItem } from '@/types/storeCheckout';

const PURCHASES_KEY = ['store_purchases'];

export function useReadTally() {
  return useMutation({
    mutationFn: async (body: { image?: string; message: string; items: TallyItem[]; last_reply?: string }): Promise<CheckoutTally> =>
      getApiData(await apiService.post('/positive-sum/checkout/read', body)),
  });
}

// Points, stock, purchases and (for a cash part) finances all change with a purchase.
function useRefreshStore() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries();
}

export function useConfirmPurchase() {
  const refresh = useRefreshStore();
  return useMutation({
    mutationFn: async (body: { checkout_id: string; items: TallyItem[]; photo_url: string; cash_method?: 'Cash' | 'GCash' }): Promise<CheckoutResult> =>
      getApiData(await apiService.post('/positive-sum/checkout/confirm', body)),
    onSuccess: result => { if (result.status === 'done') refresh(); },
  });
}

// Empty for anyone who does not review purchases.
export function useStorePurchases() {
  return useQuery<StorePurchase[]>({
    queryKey: PURCHASES_KEY,
    queryFn: async () => getApiData(await apiService.get('/positive-sum/purchases')),
    staleTime: 0,
  });
}

export function useUndoPurchase() {
  const refresh = useRefreshStore();
  return useMutation({
    mutationFn: async (id: string): Promise<{ cash_record_left: boolean }> =>
      getApiData(await apiService.post(`/positive-sum/purchases/${id}/undo`, {})),
    onSuccess: refresh,
  });
}
