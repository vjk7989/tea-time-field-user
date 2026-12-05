// Oversize files are refused from File.size, before arrayBuffer() buffers them.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ requireOfficer: async () => ({ id: "o1" }), assertSameOrigin: async () => undefined }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: async () => ({}) }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("redirect"); } }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/checkin", async (orig) => ({
  ...(await orig<typeof import("@/lib/checkin")>()),
  loadCheckinContext: async () => ({ checkedIn: false }),
  checkinLimiter: { hit: () => ({ ok: true }) },
  parseCheckinForm: () => ({}),
}));
vi.mock("@/lib/visits", async (orig) => ({
  ...(await orig<typeof import("@/lib/visits")>()),
  saveLimiter: { hit: () => ({ ok: true }) },
  parseVisitForm: () => ({}),
}));

const { checkin } = await import("@/app/(app)/checkin/actions");
const { saveVisitAction } = await import("@/app/(app)/visits/actions");

const big = () => {
  const f = new File([new Uint8Array(1)], "x.jpg");
  Object.defineProperty(f, "size", { value: 5 * 1024 * 1024 + 1 });
  Object.defineProperty(f, "arrayBuffer", { value: () => { throw new Error("buffered"); } });
  return f;
};

describe("upload size check before buffering", () => {
  it("checkin rejects an oversize selfie", async () => {
    const fd = new FormData();
    fd.set("selfie", big());
    expect(await checkin(fd)).toEqual({ error: "Could not use that selfie. Take it again" });
  });
  it("visit rejects an oversize photo", async () => {
    const fd = new FormData();
    const ok = new File([new Uint8Array(1)], "a.jpg");
    fd.set("photo1", ok);
    fd.set("photo2", ok);
    fd.set("photo3", big());
    expect(await saveVisitAction(fd)).toEqual({ error: "Could not use a photo. Retake it" });
  });
});
