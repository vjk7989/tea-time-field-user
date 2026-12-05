"use client";

import Link from "next/link";
import { useActionState, useEffect, useRef, useState, startTransition } from "react";
import { GeoCapture } from "@/components/geo-capture";
import { Recorder } from "@/components/recorder";
import { Button } from "@/components/ui/button";
import { Input, Label, Textarea } from "@/components/ui/input";
import { normalizePhone } from "@/lib/phone";
import { lookupAction, saveVisitAction, type SaveState } from "../actions";

const REASONS = ["Price", "Stock full", "Owner absent", "Other"];
const SLOTS = [
  { name: "photo1", kind: "shop_front", facing: "environment", label: "Shop front" },
  { name: "photo2", kind: "shop_banner", facing: "environment", label: "Shop banner" },
  { name: "photo3", kind: "shop_selfie", facing: "user", label: "Selfie with shopkeeper" },
] as const;

type Props = { clientKey: string; required: string[]; orderRequired: string[] };

const Step = ({ n, children }: { n: number; children: React.ReactNode }) => (
  <div className="mb-3 flex items-center gap-2 text-lg font-semibold">
    <em className="grid size-7 place-items-center rounded-full bg-primary text-sm not-italic text-primary-foreground">{n}</em>
    {children}
  </div>
);

export function VisitForm({ clientKey, required, orderRequired }: Props) {
  const [state, formAction, pending] = useActionState<SaveState, FormData>(async (_prev, fd) => {
      try {
        return await saveVisitAction(fd);
      } catch {
        return { error: "No connection. Your visit is kept — tap Save again." };
      }
    }, undefined);
  const [shop, setShop] = useState("");
  const [keeper, setKeeper] = useState("");
  const [phone, setPhone] = useState("");
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [area, setArea] = useState("");
  const [seen, setSeen] = useState("");
  const [outcome, setOutcome] = useState<"" | "order" | "not_converted">("");
  const [notes, setNotes] = useState("");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [photos, setPhotos] = useState(0);
  const slots = useRef<HTMLDivElement>(null);
  const sent = useRef(false);

  // GeoCapture renders a preview image once a stamped photo exists; count them.
  useEffect(() => {
    const el = slots.current;
    if (!el) return;
    const sync = () => setPhotos(el.querySelectorAll("img").length);
    const mo = new MutationObserver(sync);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);

  useEffect(() => {
    if (!pending) sent.current = false;
  }, [pending]);

  const digits = normalizePhone(phone) ?? "";
  const phoneOk = digits !== "";

  // Look the shop up 600 ms after typing stops. The phone travels in the action body only.
  useEffect(() => {
    if (!phoneOk) return;
    let live = true;
    const t = setTimeout(() => {
      const fd = new FormData();
      fd.set("phone", digits);
      lookupAction(fd).then(
        (text) => live && setSeen(text),
        () => live && setSeen(""),
      );
    }, 600);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [digits, phoneOk]);

  const filled: Record<string, boolean> = {
    shop: shop.trim().length > 0,
    shopkeeper: keeper.trim().length > 0,
    phone: phoneOk,
    outcome: outcome !== "",
    notes: notes.trim().length > 0,
  };
  const need = outcome === "order" ? [...required, ...orderRequired] : required;
  const ready = need.every((k) => filled[k]) && photos === 3 && !pending;

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); // no form reset on an error: photos, voice note and typed values stay
    if (!ready || sent.current) return;
    sent.current = true;
    const fd = new FormData(e.currentTarget); // GeoCapture adds client_now and its file on this event
    fd.set("lat", String(fd.get("photo1_lat") ?? ""));
    fd.set("lng", String(fd.get("photo1_lng") ?? ""));
    startTransition(() => formAction(fd));
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-6">
      <Link href="/today" className="inline-flex min-h-11 items-center text-sm font-semibold text-primary">
        Back to today
      </Link>
      <h1 className="text-2xl font-bold">Shop visit</h1>
      <input type="hidden" name="client_key" value={clientKey} />

      <section aria-label="Shop" className="flex flex-col gap-3.5">
        <Step n={1}>Shop</Step>
        <div>
          <Label htmlFor="v-name">Shop name</Label>
          <Input id="v-name" name="shop" value={shop} onChange={(e) => setShop(e.target.value)} maxLength={80} placeholder="e.g. Sri Murugan Provisions" />
        </div>
        <div>
          <Label htmlFor="v-owner">Shopkeeper name</Label>
          <Input id="v-owner" name="shopkeeper" value={keeper} onChange={(e) => setKeeper(e.target.value)} maxLength={60} placeholder="e.g. Murugan S" />
        </div>
        <div>
          <Label htmlFor="v-phone">Shopkeeper phone</Label>
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="grid min-h-12 place-items-center rounded-md border border-input bg-muted px-3">
              +91
            </span>
            <Input
              id="v-phone"
              name="phone"
              type="tel"
              inputMode="numeric"
              autoComplete="off"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              onBlur={() => setPhoneTouched(true)}
              maxLength={11}
              placeholder="98450 12345"
              aria-describedby="v-perr v-seen"
              aria-invalid={phoneTouched && phone !== "" && !phoneOk}
            />
          </div>
          <p id="v-perr" role="alert" className="mt-1 text-sm font-medium text-destructive">
            {phoneTouched && phone !== "" && !phoneOk ? "Enter a 10-digit mobile number." : ""}
          </p>
          <p id="v-seen" aria-live="polite" className="mt-1 text-sm font-medium text-primary">
            {phoneOk ? seen : ""}
          </p>
        </div>
        <div>
          <Label htmlFor="v-area">Area / address (optional)</Label>
          <Input id="v-area" name="area" value={area} onChange={(e) => setArea(e.target.value)} maxLength={120} />
        </div>
      </section>

      <section aria-label="Photos" className="flex flex-col gap-3.5">
        <Step n={2}>
          Photos <span className="text-sm font-normal text-muted-foreground">{photos} of 3</span>
        </Step>
        <div ref={slots} className="flex flex-col gap-4">
          {SLOTS.map((s) => (
            <GeoCapture key={s.name} name={s.name} kind={s.kind} facing={s.facing} area={shop.trim() || "Shop"} label={s.label} />
          ))}
        </div>
      </section>

      <section aria-label="Voice note">
        <Step n={3}>Shopkeeper comments (optional)</Step>
        <Recorder name="audio" />
      </section>

      <section aria-label="Outcome" className="flex flex-col gap-3.5">
        <Step n={4}>Outcome</Step>
        <input type="hidden" name="outcome" value={outcome} />
        <div className="grid grid-cols-2 gap-3">
          {(
            [
              ["order", "Order taken", "Shop placed an order"],
              ["not_converted", "Not converted", "No order today"],
            ] as const
          ).map(([v, t, sub]) => (
            <Button key={v} type="button" variant={outcome === v ? "default" : "outline"} aria-pressed={outcome === v} onClick={() => setOutcome(v)} className="h-auto min-h-14 flex-col gap-0.5 whitespace-normal py-2">
              {t}
              <small className="text-xs font-normal">{sub}</small>
            </Button>
          ))}
        </div>
        {outcome === "order" && (
          <div className="flex flex-col gap-3.5">
            <div>
              <Label htmlFor="o-text">Order requirements</Label>
              <Textarea id="o-text" name="notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="e.g. 20 cartons detergent, 10 cartons tea" />
            </div>
            <div>
              <Label htmlFor="o-val">Order value (₹), optional</Label>
              <Input id="o-val" name="value" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} maxLength={12} placeholder="4,250" />
            </div>
          </div>
        )}
        {outcome === "not_converted" && (
          <div>
            <input type="hidden" name="reason" value={reason} />
            <p className="mb-2 text-sm text-muted-foreground">Reason (optional)</p>
            <div className="flex flex-wrap gap-2">
              {REASONS.map((r) => (
                <Button key={r} type="button" size="sm" variant={reason === r ? "default" : "outline"} aria-pressed={reason === r} onClick={() => setReason(reason === r ? "" : r)}>
                  {r}
                </Button>
              ))}
            </div>
          </div>
        )}
      </section>

      <div>
        {state?.error && (
          <p role="alert" className="mb-3 text-sm font-medium text-destructive">
            {state.error}
          </p>
        )}
        <Button type="submit" size="lg" className="w-full" disabled={!ready}>
          Save visit
        </Button>
      </div>
    </form>
  );
}
