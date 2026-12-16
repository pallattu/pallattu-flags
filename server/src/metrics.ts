/**
 * Lightweight Prometheus text exposition metrics registry.
 */
export class MetricsRegistry {
  private readonly httpRequests = new Map<string, number>();
  private ofrepEvaluations = 0;

  recordHttpRequest(route: string, statusCode: number): void {
    const key = `${route}|${statusCode}`;
    this.httpRequests.set(key, (this.httpRequests.get(key) ?? 0) + 1);
  }

  recordOfrepEvaluations(count: number): void {
    this.ofrepEvaluations += count;
  }

  renderPrometheus(sseConnections: number): string {
    const lines: string[] = [
      "# HELP pallattu_flags_http_requests_total Total HTTP requests handled by route and status.",
      "# TYPE pallattu_flags_http_requests_total counter",
    ];
    for (const [key, count] of this.httpRequests.entries()) {
      const [route, status] = key.split("|");
      lines.push(
        `pallattu_flags_http_requests_total{route="${route}",status="${status}"} ${count}`
      );
    }
    lines.push(
      "# HELP pallattu_flags_ofrep_evaluations_total Total OFREP flag evaluations.",
      "# TYPE pallattu_flags_ofrep_evaluations_total counter",
      `pallattu_flags_ofrep_evaluations_total ${this.ofrepEvaluations}`,
      "# HELP pallattu_flags_sse_connections Active SSE stream connections.",
      "# TYPE pallattu_flags_sse_connections gauge",
      `pallattu_flags_sse_connections ${sseConnections}`
    );
    return `${lines.join("\n")}\n`;
  }
}
