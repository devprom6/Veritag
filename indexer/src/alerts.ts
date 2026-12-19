import { createHmac } from "node:crypto";
import type { DecodedRegistryEvent } from "./decoder.js";

export type AlertSeverity = "critical" | "high" | "medium";

export type AlertEventType =
  | "batch_recalled"
  | "unit_flagged"
  | "duplicate_attempt"
  | "batch_frozen";

export type AlertableEvent = Extract<
  DecodedRegistryEvent,
  { type: AlertEventType }
>;

export interface AlertContext {
  brandDomain?: string;
}

export interface AlertWebhookPayload {
  event: AlertEventType;
  severity: AlertSeverity;
  contractId: string;
  brandDomain?: string;
  ledger: number;
  txHash: string;
  timestamp: string;
  data: Record<string, unknown>;
  links: {
    tx: string;
    contract: string;
  };
}

export interface AlertServiceOptions {
  discordUrl?: string;
  slackUrl?: string;
  telegramUrl?: string;
  telegramChatId?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  subscribedEvents?: ReadonlyArray<AlertEventType>;
  contractId?: string;
  network?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

const DEFAULT_SUBSCRIBED_EVENTS: ReadonlyArray<AlertEventType> = [
  "batch_recalled",
  "unit_flagged",
];

const VALID_ALERT_EVENT_TYPES = new Set<string>([
  "batch_recalled",
  "unit_flagged",
  "duplicate_attempt",
  "batch_frozen",
]);

function getStellarExpertBase(network: string): string {
  const net = network === "mainnet" || network === "public" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${net}`;
}

function parseSubscribedEvents(raw?: string): Set<AlertEventType> {
  if (!raw) {
    return new Set<AlertEventType>(DEFAULT_SUBSCRIBED_EVENTS);
  }
  const parsed = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is AlertEventType => VALID_ALERT_EVENT_TYPES.has(s));
  return parsed.length > 0
    ? new Set<AlertEventType>(parsed)
    : new Set<AlertEventType>(DEFAULT_SUBSCRIBED_EVENTS);
}

function parseRetryAfterMs(retryAfterHeader: string | null | undefined): number | null {
  if (!retryAfterHeader) return null;
  const trimmed = retryAfterHeader.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - Date.now());
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Dispatches real-time alert notifications to Discord, Slack, Telegram, and/or
 * HMAC-SHA256 signed generic JSON webhooks when subscribed registry events occur.
 *
 * Webhook URLs are read from environment variables or constructor options.
 * All dispatch errors are logged but never thrown, ensuring indexer event
 * processing is never blocked by alert failures.
 */
const RECALL_SEVERITY_LABELS: Record<number, { header: string; label: string }> = {
  1: { header: "🚨 **CRITICAL: Product Batch Recalled** 🚨", label: "Critical" },
  2: { header: "⚠️ **HIGH: Product Batch Recalled** ⚠️", label: "High (Functional)" },
  3: { header: "ℹ️ **LOW: Product Batch Recalled** ℹ️", label: "Low (Cosmetic)" },
};

export class AlertService {
  private readonly discordUrl: string | undefined;
  private readonly slackUrl: string | undefined;
  private readonly telegramUrl: string | undefined;
  private readonly telegramChatId: string | undefined;
  private readonly webhookUrl: string | undefined;
  private readonly webhookSecret: string | undefined;
  private readonly subscribedEvents: Set<AlertEventType>;
  private readonly contractId: string;
  private readonly stellarExpertBase: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(options?: AlertServiceOptions) {
    this.discordUrl = options?.discordUrl ?? process.env.DISCORD_WEBHOOK_URL;
    this.slackUrl = options?.slackUrl ?? process.env.SLACK_WEBHOOK_URL;
    this.telegramUrl = options?.telegramUrl ?? process.env.TELEGRAM_WEBHOOK_URL;
    this.telegramChatId = options?.telegramChatId ?? process.env.TELEGRAM_CHAT_ID;
    this.webhookUrl = options?.webhookUrl ?? process.env.ALERT_WEBHOOK_URL;
    this.webhookSecret = options?.webhookSecret ?? process.env.ALERT_WEBHOOK_SECRET;
    this.subscribedEvents = options?.subscribedEvents
      ? new Set<AlertEventType>(options.subscribedEvents)
      : parseSubscribedEvents(process.env.ALERT_SUBSCRIBED_EVENTS);
    this.contractId = options?.contractId ?? process.env.REGISTRY_CONTRACT_ID ?? "";
    const network = options?.network ?? process.env.STELLAR_NETWORK ?? "testnet";
    this.stellarExpertBase = getStellarExpertBase(network);
    this.timeoutMs = options?.timeoutMs ?? 5000;
    this.maxRetries = options?.maxRetries ?? 3;
    this.retryBaseDelayMs = options?.retryBaseDelayMs ?? 500;
  }

  /** Returns true when at least one webhook destination is configured. */
  get configured(): boolean {
    return Boolean(
      this.discordUrl || this.slackUrl || this.telegramUrl || this.webhookUrl,
    );
  }

  /** Returns true when the given event type is enabled for alert dispatch. */
  isSubscribed(eventType: string): eventType is AlertEventType {
    return this.subscribedEvents.has(eventType as AlertEventType);
  }

  /**
   * Dispatches an alert for the given event if its type is subscribed.
   * Fire-and-forget: errors are caught and logged, never thrown.
   */
  async dispatchAlert(
    event: DecodedRegistryEvent,
    context?: AlertContext,
  ): Promise<void> {
    if (!this.isSubscribed(event.type)) {
      return;
    }

    const alertEvent = event as AlertableEvent;
    const message = this.buildMessage(alertEvent, context);
    const payload = this.buildWebhookPayload(alertEvent, context);
    await this.sendAll(message, payload);
  }

  private buildMessage(
    event: AlertableEvent,
    context?: AlertContext,
  ): string {
    const txUrl = `${this.stellarExpertBase}/tx/${event.txHash}`;
    const contractUrl = `${this.stellarExpertBase}/contract/${this.contractId}`;
    const brandDomain = context?.brandDomain ?? "Unknown";
    const severityInfo =
      (event.severity !== undefined ? RECALL_SEVERITY_LABELS[event.severity] : undefined) ??
      RECALL_SEVERITY_LABELS[1]!;

    switch (event.type) {
      case "batch_recalled":
        return [
          "🚨 **CRITICAL: Product Batch Recalled** 🚨",
          "",
          `**Severity:** Critical`,
          `**Contract ID:** \`${this.contractId}\``,
          `**Brand Domain:** ${brandDomain}`,
          `**Batch ID:** \`${event.batchId}\``,
          `**Reason Hash:** \`${event.reasonHash}\``,
          `**Ledger:** ${event.ledger}`,
          `**Timestamp:** ${event.createdAt}`,
          "",
          `[View Transaction →](${txUrl})`,
          `[View Contract →](${contractUrl})`,
        ].join("\n");

      case "unit_flagged":
        return [
          "⚠️ **HIGH: Unit Flagged by Manufacturer** ⚠️",
          "",
          `**Severity:** High`,
          `**Contract ID:** \`${this.contractId}\``,
          `**Brand Domain:** ${brandDomain}`,
          `**Unit ID:** \`${event.unitId}\``,
          `**Reason Hash:** \`${event.reasonHash}\``,
          `**Ledger:** ${event.ledger}`,
          `**Timestamp:** ${event.createdAt}`,
          "",
          `[View Transaction →](${txUrl})`,
          `[View Contract →](${contractUrl})`,
        ].join("\n");

      case "duplicate_attempt":
        return [
          "⚠️ **HIGH: Duplicate Activation Attempt Detected** ⚠️",
          "",
          `**Severity:** High`,
          `**Contract ID:** \`${this.contractId}\``,
          `**Brand Domain:** ${brandDomain}`,
          `**Unit ID:** \`${event.unitId}\``,
          `**Caller:** \`${event.caller}\``,
          `**Ledger:** ${event.ledger}`,
          `**Timestamp:** ${event.createdAt}`,
          "",
          `[View Transaction →](${txUrl})`,
          `[View Contract →](${contractUrl})`,
        ].join("\n");

      case "batch_frozen":
        return [
          "⚠️ **HIGH: Product Batch Frozen** ⚠️",
          "",
          `**Severity:** High`,
          `**Contract ID:** \`${this.contractId}\``,
          `**Brand Domain:** ${brandDomain}`,
          `**Batch ID:** \`${event.batchId}\``,
          `**Ledger:** ${event.ledger}`,
          `**Timestamp:** ${event.createdAt}`,
          "",
          `[View Transaction →](${txUrl})`,
          `[View Contract →](${contractUrl})`,
        ].join("\n");
    }
  }

  private buildWebhookPayload(
    event: AlertableEvent,
    context?: AlertContext,
  ): AlertWebhookPayload {
    const txUrl = `${this.stellarExpertBase}/tx/${event.txHash}`;
    const contractUrl = `${this.stellarExpertBase}/contract/${this.contractId}`;

    let severity: AlertSeverity;
    let data: Record<string, unknown>;

    switch (event.type) {
      case "batch_recalled":
        severity = "critical";
        data = {
          brand: event.brand,
          batchId: event.batchId,
          reasonHash: event.reasonHash,
        };
        break;
      case "unit_flagged":
        severity = "high";
        data = {
          unitId: event.unitId,
          reasonHash: event.reasonHash,
        };
        break;
      case "duplicate_attempt":
        severity = "high";
        data = {
          unitId: event.unitId,
          caller: event.caller,
        };
        break;
      case "batch_frozen":
        severity = "high";
        data = {
          brand: event.brand,
          batchId: event.batchId,
        };
        break;
    }

    return {
      event: event.type,
      severity,
      contractId: this.contractId,
      ...(context?.brandDomain ? { brandDomain: context.brandDomain } : {}),
      ledger: event.ledger,
      txHash: event.txHash,
      timestamp: event.createdAt,
      data,
      links: {
        tx: txUrl,
        contract: contractUrl,
      },
    };
  }

  private async postWithRetry(
    destination: string,
    url: string,
    body: string,
    extraHeaders?: Record<string, string>,
  ): Promise<void> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...extraHeaders,
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (res.ok) {
          return;
        }

        const responseText =
          typeof res.text === "function"
            ? await res.text().catch(() => "")
            : "";
        const statusDesc = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
        const err = new Error(
          `[${destination}] webhook failed with HTTP ${statusDesc}${responseText ? `: ${responseText}` : ""}`,
        );

        const retryableStatus = res.status === 429 || res.status >= 500;
        if (!retryableStatus || attempt >= this.maxRetries) {
          throw err;
        }

        lastError = err;
        const retryAfterHeader =
          typeof res.headers?.get === "function"
            ? res.headers.get("Retry-After")
            : null;
        const retryAfterMs =
          res.status === 429 ? parseRetryAfterMs(retryAfterHeader) : null;
        const backoffMs =
          retryAfterMs ?? this.retryBaseDelayMs * 2 ** attempt;
        await sleep(backoffMs);
      } catch (err) {
        // Non-retryable HTTP errors thrown above should propagate immediately.
        if (
          err instanceof Error &&
          err.message.startsWith(`[${destination}] webhook failed with HTTP `) &&
          !err.message.includes("HTTP 429") &&
          !/HTTP 5\d\d/.test(err.message)
        ) {
          throw err;
        }

        lastError = err;
        if (attempt >= this.maxRetries) {
          throw err;
        }

        await sleep(this.retryBaseDelayMs * 2 ** attempt);
      }
    }

    throw lastError;
  }

  private async sendToDiscord(message: string): Promise<void> {
    if (!this.discordUrl) return;
    await this.postWithRetry(
      "discord",
      this.discordUrl,
      JSON.stringify({ content: message }),
    );
  }

  private async sendToSlack(message: string): Promise<void> {
    if (!this.slackUrl) return;
    await this.postWithRetry(
      "slack",
      this.slackUrl,
      JSON.stringify({ text: message }),
    );
  }

  private async sendToTelegram(message: string): Promise<void> {
    if (!this.telegramUrl) return;
    const body: Record<string, string> = {
      text: message,
      parse_mode: "Markdown",
    };
    if (this.telegramChatId) {
      body.chat_id = this.telegramChatId;
    }
    await this.postWithRetry(
      "telegram",
      this.telegramUrl,
      JSON.stringify(body),
    );
  }

  private async sendToGenericWebhook(
    payload: AlertWebhookPayload,
  ): Promise<void> {
    if (!this.webhookUrl) return;
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      "X-Veritag-Timestamp": timestamp,
    };
    if (this.webhookSecret) {
      const sig = createHmac("sha256", this.webhookSecret)
        .update(`${timestamp}.${body}`)
        .digest("hex");
      headers["X-Veritag-Signature"] = `sha256=${sig}`;
    }
    await this.postWithRetry("webhook", this.webhookUrl, body, headers);
  }

  private async sendAll(
    message: string,
    payload: AlertWebhookPayload,
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.sendToDiscord(message),
      this.sendToSlack(message),
      this.sendToTelegram(message),
      this.sendToGenericWebhook(payload),
    ]);
    for (const r of results) {
      if (r.status === "rejected") {
        console.error("[alerts] webhook delivery failed:", r.reason);
      }
    }
  }
}
