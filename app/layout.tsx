import type { Metadata, Viewport } from "next";
import { Poppins } from "next/font/google";
import { headers } from "next/headers";
import "./globals.css";

const poppins = Poppins({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-poppins",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Tea Time Field",
  description: "Tea Time field assistant",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#ffffff",
  colorScheme: "light",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The middleware sets x-nonce per request (Next applies it to its own scripts and styles).
  // Reading headers() here keeps every page dynamic; the nonce is not echoed into the DOM.
  const nonce = (await headers()).get("x-nonce");
  void nonce;
  return (
    <html lang="en" className={poppins.variable}>
      <body>
        {children}
        {/* Toaster slot: mount <Toaster /> from components/ui/toast.tsx once T1.9b lands. */}
      </body>
    </html>
  );
}
