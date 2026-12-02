import { TeaTimeMark } from "@/components/tea-time-mark";

// Placeholder home; T1.5a replaces it with the login redirect.
export default function HomePage() {
  return (
    <main className="flex min-h-dvh items-center justify-center gap-3 p-4">
      <TeaTimeMark size={40} />
      <h1 className="text-2xl font-bold text-foreground">Field Assist</h1>
    </main>
  );
}
