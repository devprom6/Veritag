import { ActivationDrawer } from "@/components/ActivationDrawer";
import { ProvenanceTimeline } from "@/components/ProvenanceTimeline";
import { RestoreStatePrompt } from "@/components/RestoreStatePrompt";
import { StatusBanner } from "@/components/StatusBanner";
import { fetchUnitTimeline, getFileDownloadUrl, verifyProduct } from "@/lib/stellar";

interface VerifyPageProps {
  params: Promise<{
    brand: string;
    batch: string;
    serial: string;
  }>;
}

function formatUnixDate(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

export default async function PublicVerifyPage({ params }: VerifyPageProps) {
  const raw = await params;
  const brand = decodeURIComponent(raw.brand);
  const batch = decodeURIComponent(raw.batch);
  const serial = decodeURIComponent(raw.serial);

  const summary = await verifyProduct(brand, batch, serial);
  const details = summary.unit ? await fetchUnitTimeline(summary.unitId) : { claims: [], timeline: [] };
  const isRecalled = summary.status === "Recalled";

  return (
    <div className="mx-auto max-w-3xl px-4 py-8 space-y-6 sm:px-6">
      <div role="status" aria-live="polite" className="sr-only">
        Verification status for serial {serial}: {summary.status}.
      </div>

      <StatusBanner status={summary.status} />

      {(summary.status === "Archived" || summary.stateArchived) && (
        <RestoreStatePrompt
          brand={brand}
          batchId={batch}
          serial={serial}
          unitId={summary.unitId}
          ttlLedger={summary.ttlLedger}
        />
      )}

      {summary.suspiciousScanVolume && (
        <div
          role="alert"
          aria-live="polite"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-100"
        >
          <strong>High Scan Frequency Alert:</strong> This tag has been scanned{" "}
          <strong>{summary.scanCount}</strong> times. High scan counts on supposedly factory-sealed
          goods often indicate cloned outer packaging.
        </div>
      )}

      <section aria-label="Product and Manufacturer Details" className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
            Manufacturer
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className="text-base font-bold text-slate-900 dark:text-slate-100">
              {summary.brand.domain ?? "Unverified Issuer"}
            </span>
            {summary.brand.verified && (
              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
                stellar.toml Verified
              </span>
            )}
          </div>
          <p className="mt-2 break-all font-mono text-xs text-slate-600 dark:text-slate-400">
            {summary.brand.address}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
            Scan Telemetry &amp; Serial
          </div>
          <div className="mt-2 text-base font-bold font-mono text-slate-900 dark:text-slate-100">
            {serial}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
            <span>Public Scans: {summary.scanCount}</span>
            <span>
              Warranty Term: {summary.batch ? `${summary.batch.warrantyMonths} months` : "N/A"}
            </span>
          </div>
        </div>
      </section>

      {summary.unit && (
        <section
          aria-labelledby="provenance-heading"
          className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="flex items-center justify-between">
            <h2
              id="provenance-heading"
              className="text-lg font-semibold text-slate-900 dark:text-slate-100"
            >
              Warranty &amp; Anonymized Provenance
            </h2>
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold ${
                summary.unit.warrantyValid
                  ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
                  : "bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200"
              }`}
            >
              {summary.unit.warrantyValid ? "Warranty Active" : "Warranty Inactive / Expired"}
            </span>
          </div>

          <dl className="grid gap-4 text-sm sm:grid-cols-3">
            <div className="rounded-xl bg-slate-50 p-3.5 dark:bg-slate-800/70">
              <dt className="text-xs text-slate-600 dark:text-slate-400">
                Current Owner (Pseudonymous)
              </dt>
              <dd className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                {summary.unit.ownerAnonymized}
              </dd>
            </div>
            <div className="rounded-xl bg-slate-50 p-3.5 dark:bg-slate-800/70">
              <dt className="text-xs text-slate-600 dark:text-slate-400">Activated / Expires</dt>
              <dd className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                {formatUnixDate(summary.unit.activatedAt)} →{" "}
                {formatUnixDate(summary.unit.warrantyExpiry)}
              </dd>
            </div>
            <div className="rounded-xl bg-slate-50 p-3.5 dark:bg-slate-800/70">
              <dt className="text-xs text-slate-600 dark:text-slate-400">
                Resales / Service Claims
              </dt>
              <dd className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                {summary.unit.ownershipTransfers} transfers · {summary.unit.claimsUsed} claims
              </dd>
            </div>
          </dl>

          {details.timeline.length > 0 && (
            <div className="border-t border-slate-100 pt-4 space-y-2 dark:border-slate-800">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                On-Chain Provenance Timeline
              </h3>
              <ul className="space-y-1.5 text-xs">
                {details.timeline.map((ev) => (
                  <li
                    key={ev.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 dark:bg-slate-800/70"
                  >
                    <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                      {ev.type}
                    </span>
                    <span className="font-mono text-slate-600 dark:text-slate-300">
                      Tx: {ev.txHash.slice(0, 12)}... ·{" "}
                      {ev.finalized ? "Finalized" : "Pending Finality"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {details.claims.length > 0 && (
            <div className="border-t border-slate-100 pt-4 space-y-2 dark:border-slate-800">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Authorized Service Claims &amp; Anchored Reports
              </h3>
              <div className="space-y-2">
                {details.claims.map((cl) => (
                  <div
                    key={cl.claimId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs dark:border-slate-700"
                  >
                    <div>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        Claim #{cl.claimId}: {cl.outcome}
                      </span>
                      <span className="ml-2 font-mono text-slate-600 dark:text-slate-400">
                        SC: {cl.serviceCenter.slice(0, 8)}...
                      </span>
                    </div>
                    {cl.reportHash && cl.reportHash !== "0".repeat(64) && (
                      <a
                        href={getFileDownloadUrl(cl.reportHash)}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Download service claim ${cl.claimId} report`}
                        className="font-semibold text-blue-700 hover:underline dark:text-blue-400"
                      >
                        Download Report ({cl.reportHash.slice(0, 10)}...)
                      </a>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {summary.status === "AuthenticInactive" && !isRecalled && (
        <ActivationDrawer brand={brand} batchId={batch} serial={serial} disabled={isRecalled} />
      )}

      {isRecalled && (
        <section
          id="recall-support"
          className="rounded-2xl border border-red-300 bg-red-50 p-5 text-sm text-red-950 space-y-3"
        >
          <div className="font-semibold">
            Warranty Activation &amp; Ownership Transfer Disabled
          </div>
          <p className="text-xs leading-relaxed">
            This unit belongs to a recalled batch. Activation and transfer actions are blocked to
            protect consumers.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled
              className="rounded-xl bg-slate-300 px-4 py-2 text-xs font-semibold text-slate-600 cursor-not-allowed"
            >
              Activate Product (Disabled)
            </button>
            <button
              type="button"
              disabled
              className="rounded-xl bg-slate-300 px-4 py-2 text-xs font-semibold text-slate-600 cursor-not-allowed"
            >
              Transfer Ownership (Disabled)
            </button>
          </div>
        </section>
      )}

      <section className="rounded-2xl border border-slate-200 bg-slate-900 p-5 text-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Independent Chain Proof (Stellar Soroban)
          </h3>
          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-xs text-blue-300">
            {summary.ledgerSequence ? `Ledger #${summary.ledgerSequence}` : summary.source}
          </span>
        </div>
        <div className="mt-3 space-y-1.5 font-mono text-xs">
          <div className="break-all">
            <span className="text-slate-400">Contract ID: </span>
            {summary.contractId}
          </div>
          <div className="break-all">
            <span className="text-slate-400">Unit ID: </span>
            {summary.unitId}
          </div>
          {summary.batch && (
            <div className="break-all">
              <span className="text-slate-400">Batch Merkle Root: </span>
              {summary.batch.merkleRoot}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
