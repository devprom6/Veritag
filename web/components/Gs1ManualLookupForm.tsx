"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";

interface Gs1ManualLookupFormProps {
  serial: string;
  initialBatch?: string;
}

export function Gs1ManualLookupForm({ serial, initialBatch = "" }: Gs1ManualLookupFormProps) {
  const router = useRouter();
  const [brandAddress, setBrandAddress] = useState("");
  const [batchId, setBatchId] = useState(initialBatch);
  const [serialInput, setSerialInput] = useState(serial);
  const [error, setError] = useState<string | null>(null);

  const brandInputId = useId();
  const batchInputId = useId();
  const serialInputId = useId();

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanBrand = brandAddress.trim();
    const cleanBatch = batchId.trim() || "default";
    const cleanSerial = serialInput.trim();

    if (!cleanBrand || !cleanSerial) {
      setError("Both Brand Address and Serial Number are required for manual verification.");
      return;
    }

    setError(null);
    router.push(
      `/v/${encodeURIComponent(cleanBrand)}/${encodeURIComponent(cleanBatch)}/${encodeURIComponent(cleanSerial)}`,
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900"
    >
      <div>
        <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
          Manual Brand &amp; Batch Lookup
        </h2>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
          If the GS1 GTIN could not be resolved automatically, enter the manufacturer&apos;s
          Stellar address and Batch ID directly.
        </p>
      </div>

      <div className="space-y-3">
        <div>
          <label
            htmlFor={brandInputId}
            className="block text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300"
          >
            Brand Stellar Address
          </label>
          <input
            id={brandInputId}
            type="text"
            value={brandAddress}
            onChange={(e) => setBrandAddress(e.target.value)}
            placeholder="G..."
            required
            className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor={batchInputId}
              className="block text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300"
            >
              Batch ID / Lot (AI 10)
            </label>
            <input
              id={batchInputId}
              type="text"
              value={batchId}
              onChange={(e) => setBatchId(e.target.value)}
              placeholder="default or 64-hex batch ID"
              className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div>
            <label
              htmlFor={serialInputId}
              className="block text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300"
            >
              Serial Number (AI 21)
            </label>
            <input
              id={serialInputId}
              type="text"
              value={serialInput}
              onChange={(e) => setSerialInput(e.target.value)}
              required
              className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs font-semibold text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <button
        type="submit"
        className="w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
      >
        Verify Product Manually
      </button>
    </form>
  );
}
