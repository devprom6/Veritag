import type { Metadata } from "next";
import { EmbedBadge } from "@/components/EmbedBadge";
import { verifyProduct } from "@/lib/stellar";

export const metadata: Metadata = {
  title: "Veritag Authenticity Badge",
  robots: {
    index: false,
    follow: false,
  },
};

export default async function EmbedVerifyPage({
  params,
  searchParams,
}: {
  params: Promise<{ brand: string; serial: string }>;
  searchParams?: Promise<{
    theme?: string;
    compact?: string;
    batch?: string;
    locale?: string;
  }>;
}) {
  const { brand: rawBrand, serial: rawSerial } = await params;
  const brand = decodeURIComponent(rawBrand);
  const serial = decodeURIComponent(rawSerial);

  const sp = searchParams ? await searchParams : {};
  const batch = sp.batch?.trim() || "default";
  const theme = sp.theme === "dark" ? "dark" : "light";
  const compact = sp.compact === "1" || sp.compact === "true";
  const locale = sp.locale?.trim() || undefined;

  const summary = await verifyProduct(brand, batch, serial);

  return (
    <div
      className={`flex w-full items-center justify-center bg-transparent ${
        compact ? "min-h-[120px] p-1" : "min-h-[180px] p-2"
      }`}
    >
      <EmbedBadge
        summary={summary}
        brand={brand}
        serial={serial}
        batch={batch}
        theme={theme}
        compact={compact}
        locale={locale}
      />
    </div>
  );
}
