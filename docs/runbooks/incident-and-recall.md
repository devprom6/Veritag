# Incident Response & Emergency Product Recall Runbook

Step-by-step procedures for Veritag operators and brand admins when
authenticity state is under attack or infrastructure is down: counterfeit
clone spikes, compromised service centers, temporary batch freezes vs.
irreversible recalls, and indexer/relayer outages.

The chain is the source of truth. Every containment action below is a
registry contract call signed by the brand admin; the backend API and the
indexer only reflect that state. When in doubt, act on-chain first and let
the indexer catch up.

## Severity levels

| Level | Meaning | Examples | Response target |
| --- | --- | --- | --- |
| **SEV-1** | Consumer-safety or active-exploitation incident | Counterfeit clones of a recalled/unsafe batch verifying as authentic; compromised brand admin or service center actively approving claims; recall needed for a hazardous product | Immediate: freeze first, investigate second. Page brand admin + on-call. |
| **SEV-2** | Integrity incident, contained or containable | Clone spike on a non-hazardous batch; single service center behaving anomalously; indexer lag hiding recent recalls from the verify page | Same day: freeze/flag/revoke as below, then root-cause. |
| **SEV-3** | Operational degradation, no integrity impact | Indexer or relayer outage with chain state intact; elevated RPC errors; stale verify-page data | Next business day: restore service, backfill, verify. |

Escalate one level whenever consumer safety is plausibly involved or the
blast radius is unknown. De-escalate only after containment is confirmed
on-chain.

## Containment toolbox

All calls target the registry contract (`REGISTRY_CONTRACT_ID` in `.env`)
and require the brand admin's authorization. Prefer the API when it is up
(it records the incident trail); fall back to `stellar contract invoke`
when the API or relayer is down.

### `freeze_batch` — temporary, reversible (use first)

Freezing blocks activation/transfer/claims for every unit in a batch while
you investigate. It is reversible with `unfreeze_batch`, so it is the
default first move for any suspected clone spike or compromised batch.

```bash
stellar contract invoke \
  --id "$REGISTRY_CONTRACT_ID" \
  --source brand-admin \
  --network testnet \
  -- freeze_batch \
  --brand "$BRAND_ADDRESS" \
  --batch_id "$BATCH_ID_HEX"
```

Unfreeze after the batch is cleared:

```bash
stellar contract invoke \
  --id "$REGISTRY_CONTRACT_ID" \
  --source brand-admin \
  --network testnet \
  -- unfreeze_batch \
  --brand "$BRAND_ADDRESS" \
  --batch_id "$BATCH_ID_HEX"
```

### `recall_batch` — irreversible (use when confirmed)

Recalling permanently marks the whole batch recalled; every unit verifies
as recalled from then on. There is no un-recall. Use it only when the
batch is confirmed unsafe, counterfeit-compromised beyond separation, or
legally required to be withdrawn. `severity` is `1..=3` (3 = highest);
`notice_hash` is the SHA-256 of the published recall notice, so consumers
and auditors can bind the on-chain action to the public statement.

API (preferred; authenticated brand session, optional pre-signed XDR):

```bash
curl -X POST "$API_BASE/api/brands/recall" \
  -H "Authorization: Bearer $BRAND_SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
        "mode": "batch",
        "batchId": "<64-char hex batch id>",
        "reason": "SEV-1: confirmed counterfeit clones in retail channel",
        "signedTxXdr": "<optional pre-signed recall_batch transaction>"
      }'
```

Direct contract call (API/relayer down):

```bash
stellar contract invoke \
  --id "$REGISTRY_CONTRACT_ID" \
  --source brand-admin \
  --network testnet \
  -- recall_batch \
  --brand "$BRAND_ADDRESS" \
  --batch_id "$BATCH_ID_HEX" \
  --severity 3 \
  --notice_hash "$NOTICE_SHA256_HEX"
```

### `flag_unit` — single-unit containment

Flag one unit (e.g. a confirmed clone serial) without touching its batch.
`reason_hash` is the SHA-256 of the internal incident note. Reversible
with `unflag_unit`.

```bash
# API: single-unit mode
curl -X POST "$API_BASE/api/brands/recall" \
  -H "Authorization: Bearer $BRAND_SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
        "mode": "unit",
        "unitId": "<64-char hex unit id>",
        "reason": "Confirmed clone serial reported by retailer"
      }'

# Or directly on-chain:
stellar contract invoke \
  --id "$REGISTRY_CONTRACT_ID" \
  --source brand-admin \
  --network testnet \
  -- flag_unit \
  --unit_id "$UNIT_ID_HEX" \
  --reason_hash "$REASON_SHA256_HEX"
```

### `revoke_service_center` — compromised service center

Immediately revokes a service center's authority for the brand (claims,
repairs, warranty actions). Do this before investigating how it was
compromised; re-authorization is a separate, deliberate step after key
rotation.

```bash
stellar contract invoke \
  --id "$REGISTRY_CONTRACT_ID" \
  --source brand-admin \
  --network testnet \
  -- revoke_service_center \
  --brand "$BRAND_ADDRESS" \
  --service_center "$SERVICE_CENTER_ADDRESS"
```

## Playbooks

### A. Counterfeit clone spike

1. **Freeze** the affected batch (`freeze_batch`). If only specific serials
   are confirmed clones, `flag_unit` those first and freeze if the spike
   is still growing.
2. Confirm scope: sample verify-page results and indexer events for the
   batch; determine whether clones share serials (copied QR) or use
   fabricated ones (should already fail verification).
3. If the batch itself is compromised or the product is unsafe,
   **recall** (`recall_batch`, severity by consumer risk, publish the
   notice and hash it). Otherwise keep frozen until the channel is
   cleaned, then `unfreeze_batch`.
4. Notify affected retailers/consumers with the recall notice; record the
   notice hash used on-chain in the incident log.

### B. Compromised service center

1. **Revoke** immediately (`revoke_service_center`).
2. Audit its recent on-chain actions (claims approved, units serviced)
   from indexer events; `flag_unit` any unit whose state it may have
   falsified.
3. Rotate the service center's keys and re-authorize only after the
   compromise vector is closed. Never re-authorize the same key.

### C. Indexer outage / stale verify data

Chain state is unaffected; the verify page may lag behind recent freezes
or recalls. Treat lag during a SEV-1/2 as SEV-2.

1. Check indexer health (`/healthz`) and cursor lag; restart the indexer
   if it is down.
2. Backfill the missed ledger range (idempotent; safe to re-run):

   ```bash
   pnpm --filter @veritag/indexer start -- --backfill --from <startLedger> --to <endLedger>
   # or, in the built deployment:
   veritag-indexer --backfill --from <startLedger> --to <endLedger>
   ```

3. If the database itself is corrupted or lost, restore the latest
   snapshot and then backfill from the snapshot's ledger to head:

   ```bash
   tsx scripts/snapshot-state.ts <name>    # take snapshots before deploys
   tsx scripts/restore-state.ts <name>     # wipes + repopulates in one transaction
   ```

4. Verify: spot-check a recently frozen/recalled batch on the verify page
   against on-chain state before declaring recovery.

### D. Relayer / sponsor outage

Sponsored transactions (fee-bump) stop landing; brand admins can still act
directly with `stellar contract invoke` as above, paying their own fees.
Do not delay a SEV-1 freeze/recall waiting for the relayer. After
recovery, confirm no duplicate submissions were queued.

## Post-incident

Within one business day of containment, complete the incident log and, for
SEV-1/2, a postmortem. Keep hashes and transaction ids; never paste
secrets, session tokens, or consumer PII into either document.

### Incident log template

```markdown
# Incident <YYYY-MM-DD> — <short title>
- Severity: SEV-<1|2|3>
- Detected: <time UTC, how>
- Contained: <time UTC, action taken>
- Brand / batch / units affected: <ids>
- On-chain actions: <freeze/recall/flag/revoke tx hashes, in order>
- Notice published: <URL + sha256 used as notice_hash/reason_hash>
- Consumer/retailer comms sent: <time, channel>
- Current state: <frozen | recalled | unfrozen | monitoring>
- Owner: <name>
```

### Postmortem template

```markdown
# Postmortem — <incident title>
## Summary
<2-3 sentences: what happened, impact, duration>
## Timeline (UTC)
- <time> detection
- <time> containment
- <time> recovery / recall published
## Root cause
<technical cause; distinguish confirmed facts from hypotheses>
## What worked / what didn't
## Action items
- [ ] <owner> <fix or process change> <due date>
## Verification
<how we confirmed on-chain state and verify page agree after recovery>
```
