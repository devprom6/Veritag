import Link from "next/link";
import { redirect } from "next/navigation";
import { Gs1ManualLookupForm } from "@/components/Gs1ManualLookupForm";
import { isValidGtinFormat, resolveGs1DigitalLink } from "@/lib/stellar";

interface Gs1DigitalLinkPageProps {
  params: Promise<{
    gtin: string;
    serial: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

function getFailureReason(gtin: string, serial: string): string {
  const cleanGtin = gtin.trim();
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(cleanGtin)) {
    return "GTIN format is invalid: expected 8, 12, 13, or 14 numeric digits.";
  }
  if (!isValidGtinFormat(cleanGtin)) {
    return "GS1 Mod-10 check-digit verification failed for this GTIN.";
  }
  if (!serial.trim()) {
    return "Serial number (GS1 AI 21) is empty.";
  }
  return "No matching brand or batch commitment was found in the GS1 registry (404 Not Found).";
}

export default async function Gs1DigitalLinkPage({
  params,
  searchParams,
}: Gs1DigitalLinkPageProps) {
  const raw = await params;
  const gtin = decodeURIComponent(raw.gtin);
  const serial = decodeURIComponent(raw.serial);

  const sp = searchParams ? await searchParams : {};
  const rawLot = sp["10"] ?? sp.lot ?? sp.batch;
  const lot = Array.isArray(rawLot) ? rawLot[0] : rawLot;

  const resolved = await resolveGs1DigitalLink(gtin, serial, lot);
  if (resolved) {
    redirect(resolved.redirectPath);
  }

  const failureReason = getFailureReason(gtin, serial);

  return (
    <div className="mx-auto max-w-xl px-4 py-12 space-y-6">
      <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center space-y-3 dark:border-red-900/60 dark:bg-red-950/30">
        <span className="inline-block rounded-full bg-red-100 px-3 py-1 text-xs font-semibold text-red-800 dark:bg-red-900/60 dark:text-red-200">
          GS1 Digital Link Unresolved
        </span>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
          Unable to Resolve Barcode
        </h1>
        <p className="text-sm text-slate-700 dark:text-slate-300">{failureReason}</p>
        <div className="rounded-xl bg-white/80 px-3 py-2 font-mono text-xs text-slate-700 dark:bg-slate-900/80 dark:text-slate-300">
          GTIN (01): <span className="font-semibold">{gtin}</span> · Serial (21):{" "}
          <span className="font-semibold">{serial}</span>
          {lot ? (
            <>
              {" "}
              · Lot (10): <span className="font-semibold">{lot}</span>
            </>
          ) : null}
        </div>
      </div>

      <Gs1ManualLookupForm serial={serial} initialBatch={lot ?? ""} />

      <div className="text-center">
        <Link
          href="/"
          className="inline-block rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          Return to Veritag Portal
        </Link>
      </div>
    </div>
  );
}
