import { ExportResultCode } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";

export function mlflowProvider(endpoint: string, experiment: string, warn: (message: string) => void) {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected an HTTP(S) MLflow base URL without credentials, query, or fragment");
  }
  const base = url.href.replace(/\/+$/, "");
  const token = process.env.MLFLOW_TRACKING_TOKEN;
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

  async function resolveExperiment() {
    const path = `${base}/api/2.0/mlflow/experiments`;
    const signal = AbortSignal.timeout(800);
    const lookup = () => fetch(`${path}/get-by-name?${new URLSearchParams({ experiment_name: experiment })}`, {
      headers: auth, signal, redirect: "error",
    });
    let response = await lookup();
    let id: unknown;
    if (response.status === 404) {
      await response.body?.cancel();
      const created = await fetch(`${path}/create`, {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ name: experiment }), signal, redirect: "error",
      });
      const body = await created.json() as { experiment_id?: unknown; error_code?: unknown } | null;
      if (created.ok) id = body?.experiment_id;
      else if (body?.error_code === "RESOURCE_ALREADY_EXISTS") {
        // Another Pi process created the experiment after our lookup.
        response = await lookup();
      }
    }
    if (response.ok) {
      const body = await response.json() as { experiment?: { experiment_id?: unknown } } | null;
      id = body?.experiment?.experiment_id;
    } else await response.body?.cancel();
    if (typeof id !== "string" || !id) throw new Error("MLflow experiment lookup/create failed");
    return id;
  }

  let experimentId: Promise<string> | undefined;
  const otlp = new OTLPTraceExporter({
    url: `${base}/v1/traces`,
    timeoutMillis: 800,
    concurrencyLimit: 8,
    headers: async () => ({
      ...auth,
      "x-mlflow-experiment-id": await (experimentId ??= resolveExperiment().catch((error) => {
        experimentId = undefined;
        throw error;
      })),
    }),
  });
  const exporter: SpanExporter = {
    export: (spans, done) => otlp.export(spans, (result) => {
      if (result.code !== ExportResultCode.SUCCESS) warn("MLflow export failed; check the endpoint and experiment access.");
      done(result);
    }),
    shutdown: () => otlp.shutdown(),
  };
  return new TracerProvider({
    resource: defaultResource().merge(resourceFromAttributes({
      "service.name": process.env.OTEL_SERVICE_NAME?.trim() || "pi-mlflow",
    })),
    spanProcessors: [new BatchSpanProcessor({ exporter, scheduledDelayMillis: 1000, exportTimeoutMillis: 1800 })],
    forceFlushTimeoutMillis: 1850,
  });
}
