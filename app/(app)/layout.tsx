import { requireOfficer } from "@/lib/auth";
import { csrfToken } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";
import { TeaTimeMark } from "@/components/tea-time-mark";
import { Button } from "@/components/ui/button";
import { logout } from "@/app/(auth)/login/actions";

/** session_id claim of the (already validated) access token; "" if unreadable. */
async function sessionId(): Promise<string> {
  const { data } = await (await createSupabase()).auth.getSession();
  try {
    const part = data.session?.access_token.split(".")[1] ?? "";
    const id = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { session_id?: unknown }).session_id;
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await requireOfficer();
  const sid = await sessionId();
  return (
    <>
      {sid ? <meta name="csrf-token" content={csrfToken(sid)} /> : null}
      <div className="mx-auto flex min-h-dvh w-full max-w-[520px] flex-col gap-4 p-4">
        <header className="flex items-center justify-between">
          <span className="inline-flex items-center gap-2 text-[19px] font-bold">
            <TeaTimeMark size={32} />
            <span>
              <span className="text-brand-red">TEA</span> <span className="text-brand-deep">TIME</span>
            </span>
            <span className="border-l border-border pl-2 text-[13px] font-medium text-muted-foreground">Field Assist</span>
          </span>
          <form action={logout}>
            <Button type="submit" variant="ghost" size="sm">
              Sign out
            </Button>
          </form>
        </header>
        <main className="flex-1">{children}</main>
      </div>
    </>
  );
}
