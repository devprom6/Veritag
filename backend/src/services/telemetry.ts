import { NodeSDK } from "@opentelemetry/sdk-node";
import { logger } from "./logger.js";

export interface TelemetryHandle {
  shutdown(): Promise<void>;
}

/**
 * Bootstraps the OpenTelemetry NodeSDK when `OTEL_EXPORTER_OTLP_ENDPOINT` is configured.
 */
export function initTelemetry(env: NodeJS.ProcessEnv = process.env): TelemetryHandle | null {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) {
    return null;
  }

  try {
    const sdk = new NodeSDK({
      serviceName: env.OTEL_SERVICE_NAME ?? "veritag-backend",
    });
    sdk.start();
    logger.info({ endpoint }, "OpenTelemetry SDK started");
    return {
      shutdown: () => sdk.shutdown(),
    };
  } catch (err) {
    logger.warn({ err }, "Failed to initialize OpenTelemetry SDK");
    return null;
  }
}
