import { afterEach, expect, it, vi } from "vitest";
import { purgeOtherQueues } from "@/components/tracker";

afterEach(() => vi.unstubAllGlobals());

it("purgeOtherQueues removes other officers' ff_pings keys only", () => {
  const store: Record<string, string> = { "ff_pings:a": "[]", "ff_pings:b": "[]", other: "x" };
  vi.stubGlobal("localStorage", new Proxy(store, { get: (t, k) => (k === "removeItem" ? (x: string) => void delete t[x] : t[k as string]) }));
  purgeOtherQueues("ff_pings:a");
  expect(Object.keys(store).sort()).toEqual(["ff_pings:a", "other"]);
});

it("purgeOtherQueues ignores storage errors", () => {
  vi.stubGlobal("localStorage", new Proxy({}, { ownKeys: () => { throw new Error("denied"); } }));
  expect(() => purgeOtherQueues("ff_pings:a")).not.toThrow();
});
