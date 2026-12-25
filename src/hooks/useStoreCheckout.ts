import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiService, getApiData } from '@/lib/apiService';
import type { ChatTurn, CheckoutResult, CheckoutTally, StorePurchase, TallyItem } from '@/types/storeCheckout';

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
    mutationFn: async (body: { checkout_id: string; items: TallyItem[]; photo_urls: string[]; cash_method?: 'Cash' | 'GCash'; use_points?: boolean; cash_photo_url?: string; cash_image?: string }): Promise<CheckoutResult> =>
      getApiData(await apiService.post('/positive-sum/checkout/confirm', body)),
    onSuccess: result => { if (result.status === 'done') refresh(); },
  });
}

// The cashier's words after paying.
export function useCashierChat() {
  return useMutation({
    mutationFn: async (body: { chat: ChatTurn[]; said: string[]; join?: boolean }): Promise<{ reply: string; invite?: boolean }> =>
      getApiData(await apiService.post('/positive-sum/checkout/read', body)),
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
    mutationFn: async (id: string) =>
      getApiData(await apiService.post(`/positive-sum/purchases/${id}/undo`, {})),
    onSuccess: refresh,
  });
}
