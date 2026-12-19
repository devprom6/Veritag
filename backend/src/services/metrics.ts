import type { TtlSweepReport } from "./ttl-worker.js";

const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

interface HistogramState {
  buckets: number[];
  sum: number;
  count: number;
}

/**
 * Lightweight Prometheus text-exposition metrics registry.
 */
export class MetricsRegistry {
  private readonly httpRequests = new Map<string, number>();
  private readonly httpLatencies = new Map<string, HistogramState>();
  private readonly rateLimitRejections = new Map<string, number>();
  private sponsorStroopsSpentTotal = 0;

  private ttlSweepsTotal = 0;
  private ttlBatchesBumpedTotal = 0;
  private ttlUnitsBumpedTotal = 0;
  private ttlSkippedTotal = 0;
  private ttlErrorsTotal = 0;
  private ttlLastSweepDurationMs = 0;

  recordHttpRequest(method: string, path: string, status: number, durationMs: number): void {
    const reqKey = `method="${escapeLabel(method)}",path="${escapeLabel(path)}",status="${status}"`;
    this.httpRequests.set(reqKey, (this.httpRequests.get(reqKey) ?? 0) + 1);

    const histKey = `method="${escapeLabel(method)}",path="${escapeLabel(path)}"`;
    let hist = this.httpLatencies.get(histKey);
    if (!hist) {
      hist = {
        buckets: new Array<number>(LATENCY_BUCKETS_MS.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.httpLatencies.set(histKey, hist);
    }
    for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) {
      if (durationMs <= LATENCY_BUCKETS_MS[i]!) {
        hist.buckets[i]! += 1;
      }
    }
    hist.sum += durationMs;
    hist.count += 1;
  }

  recordRateLimitRejection(bucket: string): void {
    const key = `bucket="${escapeLabel(bucket)}"`;
    this.rateLimitRejections.set(key, (this.rateLimitRejections.get(key) ?? 0) + 1);
  }

  recordSponsorStroops(stroops: number): void {
    if (Number.isFinite(stroops) && stroops > 0) {
      this.sponsorStroopsSpentTotal += stroops;
    }
  }

  recordTtlSweep(report: TtlSweepReport): void {
    this.ttlSweepsTotal += 1;
    this.ttlBatchesBumpedTotal += report.batchesBumped;
    this.ttlUnitsBumpedTotal += report.unitsBumped;
    this.ttlSkippedTotal += report.skipped;
    this.ttlErrorsTotal += report.errors;
    this.ttlLastSweepDurationMs = report.durationMs;
  }

  renderPrometheus(): string {
    const lines: string[] = [];

    lines.push("# HELP veritag_http_requests_total Total HTTP requests processed.");
    lines.push("# TYPE veritag_http_requests_total counter");
    for (const [labels, count] of this.httpRequests.entries()) {
      lines.push(`veritag_http_requests_total{${labels}} ${count}`);
    }

    lines.push("# HELP veritag_http_request_duration_ms HTTP request duration in milliseconds.");
    lines.push("# TYPE veritag_http_request_duration_ms histogram");
    for (const [labels, hist] of this.httpLatencies.entries()) {
      for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) {
        lines.push(
          `veritag_http_request_duration_ms_bucket{${labels},le="${LATENCY_BUCKETS_MS[i]}"} ${hist.buckets[i]}`,
        );
      }
      lines.push(`veritag_http_request_duration_ms_bucket{${labels},le="+Inf"} ${hist.count}`);
      lines.push(`veritag_http_request_duration_ms_sum{${labels}} ${hist.sum}`);
      lines.push(`veritag_http_request_duration_ms_count{${labels}} ${hist.count}`);
    }

    lines.push("# HELP veritag_rate_limit_rejections_total Total requests rejected by rate limiter.");
    lines.push("# TYPE veritag_rate_limit_rejections_total counter");
    for (const [labels, count] of this.rateLimitRejections.entries()) {
      lines.push(`veritag_rate_limit_rejections_total{${labels}} ${count}`);
    }

    lines.push("# HELP veritag_sponsor_stroops_spent_total Total XLM stroops spent on fee sponsorship.");
    lines.push("# TYPE veritag_sponsor_stroops_spent_total counter");
    lines.push(`veritag_sponsor_stroops_spent_total ${this.sponsorStroopsSpentTotal}`);

    lines.push("# HELP veritag_ttl_sweeps_total Total TTL maintenance sweeps executed.");
    lines.push("# TYPE veritag_ttl_sweeps_total counter");
    lines.push(`veritag_ttl_sweeps_total ${this.ttlSweepsTotal}`);

    lines.push("# HELP veritag_ttl_batches_bumped_total Total batches bumped by TTL maintenance.");
    lines.push("# TYPE veritag_ttl_batches_bumped_total counter");
    lines.push(`veritag_ttl_batches_bumped_total ${this.ttlBatchesBumpedTotal}`);

    lines.push("# HELP veritag_ttl_units_bumped_total Total units bumped by TTL maintenance.");
    lines.push("# TYPE veritag_ttl_units_bumped_total counter");
    lines.push(`veritag_ttl_units_bumped_total ${this.ttlUnitsBumpedTotal}`);

    lines.push("# HELP veritag_ttl_skipped_total Total entries skipped due to TTL bump cooldown.");
    lines.push("# TYPE veritag_ttl_skipped_total counter");
    lines.push(`veritag_ttl_skipped_total ${this.ttlSkippedTotal}`);

    lines.push("# HELP veritag_ttl_errors_total Total errors encountered during TTL maintenance.");
    lines.push("# TYPE veritag_ttl_errors_total counter");
    lines.push(`veritag_ttl_errors_total ${this.ttlErrorsTotal}`);

    lines.push("# HELP veritag_ttl_last_sweep_duration_ms Duration of the last TTL sweep in milliseconds.");
    lines.push("# TYPE veritag_ttl_last_sweep_duration_ms gauge");
    lines.push(`veritag_ttl_last_sweep_duration_ms ${this.ttlLastSweepDurationMs}`);

    return `${lines.join("\n")}\n`;
  }
}
