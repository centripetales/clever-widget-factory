import { useRef, useState } from 'react';
import { Camera, Loader2, Send, ShoppingBasket, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { StorePurchases } from '@/components/StorePurchases';
import { useAuth } from '@/hooks/useCognitoAuth';
import { useImageUpload } from '@/hooks/useImageUpload';
import { useToast } from '@/hooks/use-toast';
import { useConfirmPurchase, useReadTally } from '@/hooks/useStoreCheckout';
import { compressImageSimple } from '@/lib/simpleImageCompression';
import type { CheckoutResult, TallyItem } from '@/types/storeCheckout';

const GREETING = "Hi, what did you pick up today? Snap a photo of it and tell me what you've got.";
const peso = (n: number) => `₱${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

// A small picture for Claude to read, as base64 without the data: prefix.
async function toBase64(file: File): Promise<string> {
  const { file: small } = await compressImageSimple(file, { maxSizeMB: 0.5, maxWidthOrHeight: 1024 });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(small);
  });
}

function Checkout() {
  const { signOut } = useAuth();
  const { toast } = useToast();
  const { uploadSingleImage, isUploading } = useImageUpload();
  const read = useReadTally();
  const confirm = useConfirmPurchase();
  // Names this purchase, so tapping Confirm twice cannot charge twice.
  const checkoutId = useRef(crypto.randomUUID());
  const [items, setItems] = useState<TallyItem[]>([]);
  const [reply, setReply] = useState(GREETING);
  const [message, setMessage] = useState('');
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const busy = isUploading || read.isPending || confirm.isPending;
  const total = items.reduce((sum, item) => sum + item.total, 0);

  const fail = (error: unknown) => toast({
    title: 'Something went wrong',
    description: error instanceof Error ? error.message : 'Please try again.',
    variant: 'destructive',
  });

  const send = async (image?: string) => {
    try {
      const tally = await read.mutateAsync({ image, message, items, last_reply: reply });
      setItems(tally.items);
      setReply(tally.reply);
      setMessage('');
      setResult(null);
    } catch (error) {
      fail(error);
    }
  };

  const takePhoto = async (file: File) => {
    try {
      const [uploaded, image] = await Promise.all([uploadSingleImage(file), toBase64(file)]);
      setPhotoUrl(uploaded.url);
      await send(image);
    } catch (error) {
      fail(error);
    }
  };

  const pay = async (cashMethod?: 'Cash' | 'GCash') => {
    if (!photoUrl) return;
    try {
      setResult(await confirm.mutateAsync({ checkout_id: checkoutId.current, items, photo_url: photoUrl, cash_method: cashMethod }));
    } catch (error) {
      fail(error);
    }
  };

  if (result?.status === 'done') {
    return (
      <div className="space-y-3 text-center">
        <p className="text-lg font-semibold">All set, thank you!</p>
        <p className="text-sm text-muted-foreground">
          {peso(result.points)} from your points{result.cash > 0 ? `, and ${peso(result.cash)} to pay` : ''}.
        </p>
        <Button className="w-full" onClick={() => signOut()}>Sign out</Button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="rounded-lg border bg-muted/40 p-3 text-sm">{reply}</p>

      {items.length > 0 && (
        <ul className="divide-y rounded-lg border text-sm">
          {items.map(item => (
            <li key={item.part_id} className="flex items-center justify-between gap-2 p-2">
              <span>{item.quantity} {item.unit} {item.name}</span>
              <span className="flex items-center gap-2">
                {peso(item.total)}
                <button type="button" aria-label={`Remove ${item.name}`} disabled={busy}
                  onClick={() => { setItems(items.filter(i => i.part_id !== item.part_id)); setResult(null); }}>
                  <X className="h-4 w-4 text-muted-foreground" />
                </button>
              </span>
            </li>
          ))}
          <li className="flex justify-between p-2 font-semibold"><span>Total</span><span>{peso(total)}</span></li>
        </ul>
      )}

      {photoUrl && <img src={photoUrl} alt="What you picked up" className="max-h-40 rounded-lg border object-contain" />}

      <Button asChild variant="outline" className="w-full" disabled={busy}>
        <label className="cursor-pointer">
          <Camera className="mr-2 h-4 w-4" />
          {photoUrl ? 'Take another photo' : 'Take a photo'}
          <input type="file" accept="image/*" capture="environment" className="hidden" disabled={busy}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) takePhoto(file); }} />
        </label>
      </Button>

      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); if (message.trim() && !busy) send(); }}>
        <Input value={message} onChange={e => setMessage(e.target.value)} disabled={busy} placeholder="e.g. 1.34 kilos of taro" />
        <Button type="submit" size="sm" aria-label="Send" disabled={busy || !message.trim()}>
          <Send className="h-4 w-4" />
        </Button>
      </form>

      {busy && <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />}

      {result?.status === 'short' ? (
        <div className="space-y-2 rounded-lg border border-amber-400 p-3 text-sm">
          <p>You're {peso(result.short)} short. Want to cover the rest, or drop or reduce something?</p>
          <div className="flex gap-2">
            <Button className="flex-1" disabled={busy} onClick={() => pay('Cash')}>Cover with cash</Button>
            <Button className="flex-1" disabled={busy} onClick={() => pay('GCash')}>Cover with GCash</Button>
          </div>
        </div>
      ) : (
        <Button className="w-full" disabled={busy || items.length === 0 || !photoUrl} onClick={() => pay()}>
          {items.length > 0 && !photoUrl ? 'Take a photo to confirm' : 'Confirm'}
        </Button>
      )}
    </div>
  );
}

// The store's checkout: show what you took, check the tally, pay with points.
export function StoreCheckout() {
  return (
    <div className="flex shrink-0 gap-2">
      <StorePurchases />
      <Dialog>
        <DialogTrigger asChild>
          <Button size="sm"><ShoppingBasket className="mr-2 h-4 w-4" />Check out</Button>
        </DialogTrigger>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Check out</DialogTitle>
            <DialogDescription>Show or say what you picked up.</DialogDescription>
          </DialogHeader>
          <Checkout />
        </DialogContent>
      </Dialog>
    </div>
  );
}
