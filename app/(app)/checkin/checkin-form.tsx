"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { GeoCapture } from "@/components/geo-capture";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { checkin } from "./actions";

type Props = { name: string; hq: string; beat: string; distributor: string };

export function CheckinForm(props: Props) {
  const [beat, setBeat] = useState(props.beat);
  const [dist, setDist] = useState(props.distributor);
  const [joint, setJoint] = useState(false);
  const [role, setRole] = useState<"TSM" | "SSO" | "">("");
  const [jname, setJname] = useState("");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const [hasPhoto, setHasPhoto] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // GeoCapture shows a preview image once a stamped photo exists; follow it.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const sync = () => setHasPhoto(Boolean(el.querySelector("img")));
    const mo = new MutationObserver(sync);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);

  const fieldsOk =
    beat.trim().length >= 1 && beat.trim().length <= 80 && dist.trim().length >= 1 && dist.trim().length <= 80 &&
    (!joint || (role !== "" && jname.trim().length >= 1 && jname.trim().length <= 60));
  const ready = hasPhoto && fieldsOk && !pending;

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); // no form reset on errors: the photo and typed values stay
    const fd = new FormData(e.currentTarget);
    setError("");
    start(async () => {
      try {
        const r = await checkin(fd);
        if (r?.error) setError(r.error);
      } catch {
        setError("No connection. Tap Check in again.");
      }
    });
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div ref={box}>
        <GeoCapture name="selfie" kind="checkin_selfie" facing="user" area={beat.trim() || props.hq || "HQ"} label="Take selfie" />
      </div>
      <Card>
        <CardTitle className="mb-3">Today&apos;s details</CardTitle>
        <div className="flex flex-col gap-3.5">
          <div>
            <Label htmlFor="c-name">Name</Label>
            <Input id="c-name" value={props.name} readOnly />
          </div>
          <div>
            <Label htmlFor="c-hq">HQ</Label>
            <Input id="c-hq" value={props.hq} readOnly />
          </div>
          <div>
            <Label htmlFor="c-beat">Today&apos;s beat / working town</Label>
            <Input id="c-beat" name="beat" value={beat} onChange={(e) => setBeat(e.target.value)} maxLength={80} required />
          </div>
          <div>
            <Label htmlFor="c-dist">Distributor name</Label>
            <Input id="c-dist" name="distributor" value={dist} onChange={(e) => setDist(e.target.value)} maxLength={80} required />
          </div>
          <label htmlFor="c-joint" className="flex min-h-11 items-center justify-between text-sm font-medium">
            <span>Joint working</span>
            <input id="c-joint" type="checkbox" role="switch" className="size-6 accent-primary" checked={joint} onChange={(e) => setJoint(e.target.checked)} />
          </label>
          {joint && (
            <>
              <div role="group" aria-label="Joint working with" className="flex gap-2">
                {(["TSM", "SSO"] as const).map((r) => (
                  <Button key={r} type="button" size="sm" variant={role === r ? "default" : "outline"} aria-pressed={role === r} onClick={() => setRole(r)}>
                    {r}
                  </Button>
                ))}
              </div>
              <div>
                <Label htmlFor="c-jname">TSM / SSO name</Label>
                <Input id="c-jname" value={jname} onChange={(e) => setJname(e.target.value)} maxLength={60} placeholder="e.g. Manjunath R" />
              </div>
            </>
          )}
          <input type="hidden" name="joint_working" value={joint ? "1" : ""} />
          <input type="hidden" name="joint_role" value={joint ? role : ""} />
          <input type="hidden" name="joint_name" value={joint ? jname : ""} />
        </div>
      </Card>
      {error && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" size="lg" className="w-full" disabled={!ready}>
        Check in
      </Button>
    </form>
  );
}
