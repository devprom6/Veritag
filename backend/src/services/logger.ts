import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import pino from "pino";
import { pinoHttp } from "pino-http";
import type { MetricsRegistry } from "./metrics.js";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: ["req.headers.authorization", "headers.authorization", "authorization"],
    censor: "[REDACTED]",
  },
});

export const httpLogger = pinoHttp({
  logger,
});

export function createRequestLogger(metrics?: MetricsRegistry): MiddlewareHandler {
  return async (c, next) => {
    const requestId = c.req.header("x-request-id")?.trim() || randomUUID();
    const startedAt = Date.now();
    c.header("X-Request-Id", requestId);

    try {
      await next();
    } finally {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const status = c.res.status;
      const method = c.req.method;
      const path = c.req.path;

      metrics?.recordHttpRequest(method, path, status, durationMs);

      const logPayload = {
        requestId,
        method,
        path,
        status,
        durationMs,
        headers: {
          authorization: c.req.header("authorization"),
          "user-agent": c.req.header("user-agent"),
        },
      };

      if (status >= 500) {
        logger.error(logPayload, "HTTP request failed");
      } else if (status >= 400) {
        logger.warn(logPayload, "HTTP request client error");
      } else {
        logger.info(logPayload, "HTTP request completed");
      }
    }
  };
}
