"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { buildRestoreFootprintTxXdr, restoreOnChainRecord } from "@/lib/stellar";
import { useWallet } from "@/lib/wallet-context";

interface RestoreStatePromptProps {
  brand: string;
  batchId: string;
  serial: string;
  unitId: string;
  ttlLedger?: number | null;
}

export function RestoreStatePrompt({
  brand,
  batchId,
  serial,
  unitId,
  ttlLedger,
}: RestoreStatePromptProps) {
  const router = useRouter();
  const { session, connectFreighter, connectRoleKeypair, signContractAction } = useWallet();
  const [restoring, setRestoring] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleRestore() {
    setRestoring(true);
    setErrorMessage(null);
    setStatusMessage("Preparing Soroban RestoreFootprintOp transaction...");
    try {
      let signedTxXdr: string | undefined;
      if (session?.address) {
        const signed = await signContractAction("restore_footprint");
        signedTxXdr = signed ?? buildRestoreFootprintTxXdr(session.address);
      }

      const result = await restoreOnChainRecord({
        brand,
        batchId,
        serial,
        unitId,
        callerAddress: session?.address,
        signedTxXdr,
      });

      if (!result.ok) {
        setStatusMessage(null);
        setErrorMessage(result.error ?? "Failed to restore archived on-chain state.");
        return;
      }

      setStatusMessage(
        `On-chain record restored${
          result.txHash ? ` (Tx: ${result.txHash.slice(0, 12)}...)` : ""
        }. Refreshing verification summary...`,
      );
      router.refresh();
    } finally {
      setRestoring(false);
    }
  }

  return (
    <section
      aria-labelledby="archived-state-heading"
      className="rounded-2xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-950 space-y-3 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="archived-state-heading" className="text-base font-semibold">
          Soroban Persistent State Archived
        </h2>
        {typeof ttlLedger === "number" && (
          <span className="rounded-full bg-amber-200/80 px-2.5 py-0.5 font-mono text-xs font-semibold text-amber-950 dark:bg-amber-900 dark:text-amber-100">
            TTL Ledger: {ttlLedger > 0 ? `#${ttlLedger}` : "Expired"}
          </span>
        )}
      </div>

      <p className="text-xs leading-relaxed text-amber-900 dark:text-amber-200">
        This product&apos;s Soroban persistent ledger entry has exceeded its Time-To-Live (TTL)
        and was moved to archival storage. Restoring the ledger footprint brings the live
        provenance and warranty record back online without losing any history.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleRestore()}
          disabled={restoring}
          className="rounded-xl bg-amber-900 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-60 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
        >
          {restoring ? "Restoring On-Chain Record..." : "Restore On-Chain Record"}
        </button>

        {!session && (
          <>
            <button
              type="button"
              onClick={() => void connectFreighter()}
              className="rounded-xl border border-amber-400 bg-white px-3 py-2 text-xs font-semibold text-amber-950 hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-100 dark:hover:bg-slate-800"
            >
              Connect Freighter
            </button>
            <button
              type="button"
              onClick={() => void connectRoleKeypair("owner")}
              className="rounded-xl border border-amber-400 bg-white px-3 py-2 text-xs font-semibold text-amber-950 hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-100 dark:hover:bg-slate-800"
            >
              Use Demo Signer
            </button>
          </>
        )}
      </div>

      {statusMessage && (
        <p role="status" className="text-xs font-medium text-amber-950 dark:text-amber-100">
          {statusMessage}
        </p>
      )}
      {errorMessage && (
        <p role="alert" className="text-xs font-semibold text-red-700 dark:text-red-300">
          {errorMessage}
        </p>
      )}
    </section>
  );
}
