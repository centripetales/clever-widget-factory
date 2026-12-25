import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { Banknote, Camera, Check, Loader2, Star, Send, ShoppingCart, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { StorePurchases } from '@/components/StorePurchases';
import { useMyPositiveSum } from '@/hooks/positiveSum/usePositiveSum';
import { usePositiveSumOrgs } from '@/hooks/positiveSum/usePositiveSumOrgs';
import { useAuth } from '@/hooks/useCognitoAuth';
import { useImageUpload } from '@/hooks/useImageUpload';
import { useToast } from '@/hooks/use-toast';
import { useConfirmPurchase, useReadTally, useCashierChat } from '@/hooks/useStoreCheckout';
import { getImageUrl, getThumbnailUrl } from '@/lib/imageUtils';
import { compressImageSimple } from '@/lib/simpleImageCompression';
import type { ChatTurn, CheckoutResult, TallyItem } from '@/types/storeCheckout';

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

// The cart is the tally: it outlives the dialog, so cards can add to it.
interface CartProps {
  items: TallyItem[];
  setItems: Dispatch<SetStateAction<TallyItem[]>>;
  // The product's own picture, from the store's list.
  imageOf: (partId: string) => string | null | undefined;
}

function Checkout({ items, setItems, imageOf }: CartProps) {
  const { user } = useAuth();
  // The name falls back to the email; no greeting by address.
  const firstName = user?.name && !user.name.includes('@') ? user.name.trim().split(/\s+/)[0] : '';
  const { data: positiveSum } = useMyPositiveSum(usePositiveSumOrgs()[0]?.id);
  const points = positiveSum?.points?.balance;
  // As it was when paying, so the new total does not depend on the refetch.
  const [pointsBefore, setPointsBefore] = useState<number>();
  const { toast } = useToast();
  const { uploadSingleImage, isUploading } = useImageUpload();
  const read = useReadTally();
  const confirm = useConfirmPurchase();
  // Names this purchase, so tapping Confirm twice cannot charge twice.
  const checkoutId = useRef(crypto.randomUUID());
  // Photos are not kept between openings, so everything has to be shown again.
  // Only when there are none: a code reload re-runs this but keeps the photos.
  const hasPhotos = useRef(false);
  useEffect(() => {
    if (!hasPhotos.current) setItems(cart => cart.map(item => ({ ...item, shown: false })));
  }, [setItems]);
  const [reply, setReply] = useState(GREETING);
  const [message, setMessage] = useState('');
  const [nextBox, setNextBox] = useState<number>();
  // The buyer says when the cash is in the box, after seeing what was counted.
  const [boxed, setBoxed] = useState(false);
  // What the buyer typed while checking out, so the cashier knows if they are rushed.
  const said = useRef<string[]>([]);
  // The photo just taken, where the cashier's answer about it shows.
  const [lastPhoto, setLastPhoto] = useState<string | null>(null);
  // It goes again with what the buyer types, so their answer is about it.
  const shot = useRef<{ url: string; preview: string; image: string } | null>(null);
  // Set by Confirm; the payment options then show.
  const [choosing, setChoosing] = useState(false);
  // Cash is being paid: what goes in the box, and whether points cover the rest.
  const [cashStep, setCashStep] = useState<{ amount: number; points: boolean } | null>(null);
  // The photos that show something in the tally. Previews come from the file
  // itself: the uploaded copy takes a moment to appear.
  const [photos, setPhotos] = useState<{ url: string; preview: string }[]>([]);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const busy = isUploading || read.isPending || confirm.isPending;
  const total = items.reduce((sum, item) => sum + item.total, 0);
  const notShown = items.filter(item => !item.shown);

  const fail = (error: unknown) => toast({
    title: 'Something went wrong',
    description: error instanceof Error ? error.message : 'Please try again.',
    variant: 'destructive',
  });

  const send = async (image?: string) => {
    if (message.trim()) said.current.push(message.trim());
    try {
      const tally = await read.mutateAsync({ image, message, items, last_reply: reply });
      setItems(tally.items);
      setReply(tally.reply);
      setNextBox(tally.box);
      setMessage('');
      setResult(null);
      setChoosing(false);
      setCashStep(null);
      return tally;
    } catch (error) {
      fail(error);
    }
  };

  // A photo that shows something in the tally is kept as evidence.
  const keep = (tally: { seen: string[] } | undefined) => {
    const taken = shot.current;
    if (!taken || !tally?.seen.length) return;
    hasPhotos.current = true;
    setPhotos(kept => (kept.some(p => p.url === taken.url) ? kept : [...kept, { url: taken.url, preview: taken.preview }]));
  };

  const takePhoto = async (file: File) => {
    const preview = URL.createObjectURL(file);
    setLastPhoto(preview);
    try {
      const [uploaded, image] = await Promise.all([uploadSingleImage(file), toBase64(file)]);
      shot.current = { url: uploaded.url, preview, image };
      keep(await send(image));
    } catch (error) {
      fail(error);
    }
  };

  // With points, shortfallMethod covers what they do not; cash or GCash alone pays it all.
  const pay = async (way: 'Points' | 'Cash' | 'GCash', shortfallMethod?: 'Cash' | 'GCash', cash?: { url: string; image: string }) => {
    setPointsBefore(points);
    if (photos.length === 0 || notShown.length > 0) return;
    try {
      const outcome = await confirm.mutateAsync({ checkout_id: checkoutId.current, items, photo_urls: photos.map(p => p.url), cash_photo_url: cash?.url, cash_image: cash?.image,
        ...(way === 'Points' ? { cash_method: shortfallMethod } : { cash_method: way, use_points: false }),
      });
      setResult(outcome);
      if (outcome.status === 'done') setItems([]);
    } catch (error) {
      fail(error);
    }
  };

  const photographCash = async (file: File) => {
    if (!cashStep) return;
    try {
      const [{ url }, image] = await Promise.all([uploadSingleImage(file), toBase64(file)]);
      await pay(cashStep.points ? 'Points' : 'Cash', cashStep.points ? 'Cash' : undefined, { url, image });
    } catch (error) {
      fail(error);
    }
  };

  if (result?.status === 'done' && cashStep && !boxed) {
    const box = result.box ? `box ${result.box}` : 'the box';
    const counted = result.counted ?? 0;
    return (
      <div className="space-y-3 text-center">
        {result.seen && (
          <CashCheck ok={counted === result.cash}>
            I see {result.seen}: {peso(counted)}.
            {counted > result.cash && ` That's more than ${peso(result.cash)}, so please check it.`}
          </CashCheck>
        )}
        <p className="text-lg font-semibold">You're good to go. Put {peso(result.cash)} in {box}, then tap OK when done.</p>
        <Button className="w-full" onClick={() => setBoxed(true)}>OK</Button>
      </div>
    );
  }

  if (result?.status === 'done') {
    return (
      <div className="space-y-3 text-center">
        <p className="text-lg font-semibold">Thanks for stopping by{firstName && `, ${firstName}`}!</p>
        <p className="text-sm text-muted-foreground">
          {[result.points > 0 && `${peso(result.points)} from your points`, result.cash > 0 && `${peso(result.cash)} to pay`]
            .filter(Boolean).join(', and ')}.
        </p>
        {result.points > 0 && pointsBefore !== undefined && (
          <p className="text-base font-semibold">Your new points total is {peso(Math.round((pointsBefore - result.points) * 100) / 100)}.</p>
        )}
        <p className="text-sm">Please take your things, and have a good day.</p>
        <CashierChat said={said.current} />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {!lastPhoto && <p className="rounded-lg border bg-muted/40 p-3 text-sm">{reply}</p>}

      {items.length > 0 && (
        <ul className="divide-y rounded-lg border text-sm">
          {items.map(item => (
            <li key={item.part_id} className="flex items-center justify-between gap-2 p-2">
              {item.shown && (
                <span aria-label="Shown in a photo" className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-green-600 text-white animate-in zoom-in-0 spin-in-90 duration-500">
                  <Check className="h-3 w-3" strokeWidth={4} />
                </span>
              )}
              {imageOf(item.part_id) && (
                <img src={getThumbnailUrl(imageOf(item.part_id)) || ''} alt="" className="h-10 w-10 shrink-0 rounded object-cover"
                  onError={e => { const full = getImageUrl(imageOf(item.part_id)); if (full && e.currentTarget.src !== full) e.currentTarget.src = full; }} />
              )}
              <span className="flex-1">
                {item.quantity} {item.unit} {item.name}
                {!item.shown && (read.isPending || isUploading
                  ? <span className="flex items-center gap-1 text-xs text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" />Checking…</span>
                  : <span className="block text-xs text-amber-600">Needs a clear photo</span>)}
              </span>
              <span className="flex items-center gap-2">
                {peso(item.total)}
                <button type="button" aria-label={`Remove ${item.name}`} disabled={busy}
                  onClick={() => { setItems(items.filter(i => i.part_id !== item.part_id)); setResult(null); setChoosing(false); setCashStep(null); }}>
                  <X className="h-4 w-4 text-muted-foreground" />
                </button>
              </span>
            </li>
          ))}
          <li className="flex justify-between p-2 font-semibold"><span>Total</span><span>{peso(total)}</span></li>
        </ul>
      )}

      {photos.some(p => p.preview !== lastPhoto) && (
        <div className="flex flex-wrap gap-2">
          {photos.filter(p => p.preview !== lastPhoto).map(p => (
            <img key={p.url} src={p.preview} alt="What you picked up" className="max-h-20 rounded-lg border object-contain" />
          ))}
        </div>
      )}
      {lastPhoto && (
        <div className="flex items-start gap-2">
          <img src={lastPhoto} alt="Your photo" className="max-h-32 w-24 shrink-0 rounded-lg border object-cover" />
          <p className="flex-1 rounded-lg border bg-muted/40 p-3 text-sm" aria-live="polite">{read.isPending || isUploading ? 'Having a look…' : reply}</p>
        </div>
      )}

      <Button asChild variant="outline" className="w-full" disabled={busy}>
        <label className="cursor-pointer">
          <Camera className="mr-2 h-4 w-4" />
          {photos.length > 0 ? 'Take another photo' : 'Take a photo'}
          <input type="file" accept="image/*" capture="environment" className="hidden" disabled={busy}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) takePhoto(file); }} />
        </label>
      </Button>

      <form className="flex flex-wrap gap-x-2 gap-y-1" onSubmit={e => { e.preventDefault(); if (message.trim() && !busy) send(shot.current?.image).then(keep); }}>
        <label htmlFor="checkout-message" className="w-full text-sm font-medium">Message the cashier to add or change items</label>
        <Input id="checkout-message" className="flex-1" value={message} onChange={e => setMessage(e.target.value)} disabled={busy} placeholder="e.g. add 1.34 kilos of taro" />
        <Button type="submit" size="sm" aria-label="Send" disabled={busy || !message.trim()}>
          <Send className="h-4 w-4" />
        </Button>
      </form>

      {busy && <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />}

      {cashStep ? (
        <div className="space-y-2 rounded-lg border border-amber-400 p-3 text-sm">
          {result?.status === 'cash_short' ? (
            <CashCheck ok={false}>I see {result.seen}: {peso(result.counted)}, but it comes to {peso(result.due)}. Can you take another picture with all of it?</CashCheck>
          ) : (
            <p>Take a picture of your {peso(cashStep.amount)} before you put it in {nextBox ? `box ${nextBox}` : 'the box'}.</p>
          )}
          <Button asChild className="w-full" disabled={busy}>
            <label className="cursor-pointer">
              <Camera className="mr-2 h-4 w-4" />
              Photograph the cash
              <input type="file" accept="image/*" capture="environment" className="hidden" disabled={busy}
                onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) photographCash(file); }} />
            </label>
          </Button>
          <Button variant="outline" className="w-full" disabled={busy} onClick={() => setCashStep(null)}>Back</Button>
        </div>
      ) : result?.status === 'short' ? (
        <div className="space-y-2 rounded-lg border border-amber-400 p-3 text-sm">
          <p>You're {peso(result.short)} short. Want to cover the rest, or drop or reduce something?</p>
          <div className="flex gap-2">
            <PayOption way="Cash" disabled={busy} onClick={() => setCashStep({ amount: result.short, points: true })} />
            <PayOption way="GCash" disabled={busy} onClick={() => pay('Points', 'GCash')} />
          </div>
        </div>
      ) : choosing && notShown.length === 0 && items.length > 0 ? (
        <div className="space-y-2 text-sm">
          <p>How would you like to pay?</p>
          <div className="flex gap-2">
            <PayOption way="Points" dim={points !== undefined && points < total} label={points !== undefined ? `Points (${points})` : 'Points'} disabled={busy || (points !== undefined && points < total)} onClick={() => pay('Points')} />
            <PayOption way="Cash" disabled={busy} onClick={() => setCashStep({ amount: total, points: false })} />
            <PayOption way="GCash" disabled={busy} onClick={() => pay('GCash')} />
          </div>
        </div>
      ) : (
        <Button className="w-full" disabled={busy || items.length === 0 || notShown.length > 0} onClick={() => setChoosing(true)}>
          {notShown.length > 0 ? 'Show everything to confirm' : 'Confirm'}
        </Button>
      )}
    </div>
  );
}

// Each way to pay is a light card with its own colour.
const WAYS = {
  Points: { icon: <Star className="h-5 w-5" />, tint: 'border-amber-500 bg-amber-100 text-amber-700 hover:bg-amber-200' },
  Cash: { icon: <Banknote className="h-10 w-10" />, tint: 'border-green-600 bg-green-100 text-green-800 hover:bg-green-200' },
  GCash: {
    // GCash's own mark, from gcash.com.
    icon: <img src={`${import.meta.env.BASE_URL}gcash-logo.svg`} alt="" className="h-10 w-12 object-contain" />,
    tint: 'border-blue-500 bg-blue-100 text-blue-800 hover:bg-blue-200',
  },
};

function PayOption({ way, label = way, dim, disabled, onClick }: {
  way: keyof typeof WAYS; label?: string; dim?: boolean; disabled: boolean; onClick: () => void;
}) {
  return (
    <button type="button" aria-label={way} disabled={disabled} onClick={onClick}
      className={`flex min-h-24 flex-1 flex-col items-center justify-center gap-1 rounded-xl border p-3 transition-colors disabled:opacity-50 ${dim ? 'border-gray-300 bg-gray-100 text-gray-400 opacity-70 hover:bg-gray-200' : WAYS[way].tint}`}>
      {WAYS[way].icon}
      <span className={`text-sm font-semibold ${dim ? '' : 'text-foreground'}`}>{label}</span>
    </button>
  );
}

// Whether the pictured cash matches what is due.
function CashCheck({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <p className="flex items-center justify-center gap-2 text-sm">
      <span aria-label={ok ? 'Matches' : 'Does not match'}
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white animate-in zoom-in-0 duration-500 ${ok ? 'bg-green-600' : 'bg-amber-500'}`}>
        {ok ? <Check className="h-4 w-4" strokeWidth={4} /> : <span aria-hidden className="font-bold">!</span>}
      </span>
      <span>{children}</span>
    </p>
  );
}

// After paying, the cashier chats.
function CashierChat({ said }: { said: string[] }) {
  const chat = useCashierChat();
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [text, setText] = useState('');
  const opened = useRef(false);

  // Set while the cashier is only inviting; nothing is kept until they join.
  const [invite, setInvite] = useState('');
  // The observation this conversation is written to.

  const answer = async (soFar: ChatTurn[], join?: boolean) => {
    try {
      const { reply, invite: inviting } = await chat.mutateAsync({ chat: soFar, said, join });
      setInvite(inviting ? reply : '');
      if (reply && !inviting) setTurns([...soFar, { who: 'cashier', text: reply }]);
    } catch { /* no chat is better than an error at the goodbye */ }
  };

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    answer([]);
  });

  const send = async () => {
    const soFar: ChatTurn[] = [...turns, { who: 'buyer', text: text.trim() }];
    setTurns(soFar);
    setText('');
    await answer(soFar);
  };

  return (
    <div className="space-y-2 text-left text-sm">
      {turns.map((t, i) => (
        <p key={i} className={`rounded-lg border p-2 ${t.who === 'cashier' ? 'mr-6 bg-muted/40' : 'ml-6'}`}>{t.text}</p>
      ))}
      {invite && (
        <div className="space-y-2 rounded-lg border bg-muted/40 p-3">
          <p>{invite}</p>
          <Button size="sm" className="w-full" disabled={chat.isPending} onClick={() => answer([], true)}>Yes, I'd like to join</Button>
        </div>
      )}
      {chat.isPending && <Loader2 className="mx-auto h-4 w-4 animate-spin text-muted-foreground" />}
      {turns.length > 0 && (
        <form className="flex gap-2" onSubmit={e => { e.preventDefault(); if (text.trim() && !chat.isPending) send(); }}>
          <Input aria-label="Reply to the cashier" value={text} onChange={e => setText(e.target.value)} placeholder="Reply, or just close" />
          <Button type="submit" size="sm" aria-label="Send" disabled={chat.isPending || !text.trim()}>
            <Send className="h-4 w-4" />
          </Button>
        </form>
      )}
    </div>
  );
}

// The store's checkout: show what you took, check the tally, pay with points.
export function StoreCheckout({ items, setItems, imageOf }: CartProps) {
  return (
    <div className="flex shrink-0 gap-2">
      <StorePurchases />
      <Dialog>
        <DialogTrigger asChild>
          <Button size="sm"><ShoppingCart className="mr-2 h-4 w-4" />Check out{items.length > 0 ? ` (${items.length})` : ''}</Button>
        </DialogTrigger>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Check out</DialogTitle>
            <DialogDescription>Show or say what you picked up.</DialogDescription>
          </DialogHeader>
          <Checkout items={items} setItems={setItems} imageOf={imageOf} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
