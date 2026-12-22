import { basename } from "node:path";
import { inspect } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ROOT_CONTEXT, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { mlflowProvider } from "./mlflow.ts";

// shortcut: Node caps inspect output around 128 MiB; use external storage if larger payloads are needed.
const formatToolContent = (value: unknown) => inspect(value, {
  depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false, getters: false,
});

const spanInputs = "mlflow.spanInputs";
const spanOutputs = "mlflow.spanOutputs";
const chat = (role: "user" | "assistant", content: string | (
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
)[]) => [{ role, content }];
function preview(role: "user" | "assistant", text: string) {
  const content = text.length > 1000 ? `${text.slice(0, 997).toWellFormed()}...` : text;
  // MLflow 3.18 extracts plain text from this wrapper for the trace-list preview.
  return JSON.stringify({ messages: chat(role, content) });
}

export default function (pi: ExtensionAPI) {
  bindTelemetry(pi);
  if (process.env.PI_MLFLOW_MCP !== "true") return;

  const endpoint = process.env.PI_MLFLOW_ENDPOINT;
  if (!endpoint) {
    console.warn("[pi-mlflow] Set PI_MLFLOW_ENDPOINT to enable MLflow MCP.");
    return;
  }
  if (typeof pi.registerMcpServer !== "function") {
    console.warn("[pi-mlflow] MLflow MCP requires a Pi version with registerMcpServer.");
    return;
  }

  pi.registerMcpServer("mlflow", {
    command: "uv",
    args: ["run", "--no-project", "--with", "mlflow[mcp]>=3.5.1", "mlflow", "mcp", "run"],
    env: { MLFLOW_TRACKING_URI: endpoint, MLFLOW_MCP_TOOLS: "traces,experiments" },
    description: "Look up MLflow experiments and inspect traces.",
    exposure: "hidden",
    toolExposure: { get_experiment: "direct", search_traces: "direct", get_trace: "direct" },
  });
}

export function bindTelemetry(pi: ExtensionAPI, createProvider = mlflowProvider) {
  let session: ReturnType<typeof startSession> | undefined;
  let shutdown: Promise<void> | undefined;

  function startSession(provider: ReturnType<typeof mlflowProvider>, id: string, reason: string) {
    const tracer = provider.getTracer("pi-mlflow");
    const start = (name: string, attributes: Attributes, parent?: Span) => tracer.startSpan(name, {
      attributes: { ...attributes, "session.id": id, "pi.session.id": id },
    }, parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT);
    const root = start("session", { "pi.session.start_reason": reason, "mlflow.spanType": "CHAIN" });
    return { provider, root, start, enabled: process.env.PI_MLFLOW_ENABLED !== "false", hasExchange: false };
  }

  let captureTool = false;
  let capturePrompt = false;
  let llm: { span: Span; started: number; answered: boolean; prompt?: string } | undefined;
  let turn: Span | undefined;
  const tools = new Map<string, Span>();

  function endTurn(interrupted: string) {
    for (const span of [...tools.values()].reverse()) {
      span.setAttribute("pi.interrupted", interrupted).end();
    }
    tools.clear();
    turn?.end();
    turn = undefined;
    if (llm && !llm.answered) llm.span.setAttribute("pi.interrupted", interrupted);
    llm?.span.end();
    llm = undefined;
  }

  let signalReason: "SIGINT" | "SIGTERM" | undefined;
  const beforeExit = () => void close("beforeExit");
  const onTerm = () => {
    signalReason ??= "SIGTERM";
    // Pi handles SIGTERM natively. Only take over if no host handler is installed.
    if (process.listenerCount("SIGTERM") === 1) {
      const signal = signalReason;
      void close(signal).then(() => process.kill(process.pid, signal));
    }
  };
  const onInt = () => {
    signalReason = "SIGINT";
    // An OS SIGINT is not the TUI's Ctrl+C keypress. Use Pi's graceful signal path.
    process.kill(process.pid, "SIGTERM");
  };

  let warned = false;
  function warn(message: string) {
    if (warned) return;
    warned = true;
    console.warn(`[pi-mlflow] ${message}`);
  }

  async function close(reason: string): Promise<void> {
    if (!session) return shutdown;
    const { root, provider } = session;
    session = undefined;
    endTurn(reason);
    const attributes = { "pi.session.shutdown_reason": reason };
    root.setAttributes(attributes).addEvent("session.end", attributes).end();
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("beforeExit", beforeExit);

    let timer: ReturnType<typeof setTimeout>;
    const drain = provider.forceFlush().finally(() => provider.shutdown());
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Telemetry shutdown timed out")), 2000);
    });
    return shutdown = Promise.race([drain, deadline])
      .catch(() => warn("Could not finish exporting traces before shutdown."))
      .finally(() => clearTimeout(timer));
  }

  pi.on("session_start", (event, ctx) => {
    const endpoint = process.env.PI_MLFLOW_ENDPOINT;
    if (!endpoint) return;
    const experiment = basename(ctx.cwd) || process.env.PI_MLFLOW_FALLBACK_EXPERIMENT || "Pi";
    try {
      session = startSession(createProvider(endpoint, experiment, warn), ctx.sessionManager.getSessionId(), event.reason);
      const capture = process.env.PI_MLFLOW_CAPTURE;
      captureTool = capture === "full" || capture === "tool_only";
      capturePrompt = capture === "full" || capture === "prompt_only";
      process.on("SIGINT", onInt);
      process.prependListener("SIGTERM", onTerm);
      process.once("beforeExit", beforeExit);
    } catch {
      warn("Could not configure telemetry; check PI_MLFLOW_ENDPOINT.");
    }
  });

  pi.on("context_with_system", (event, ctx) => {
    if (!session?.enabled) return;
    if (llm || turn) endTurn("next_request");
    const content = capturePrompt ? event.messages.findLast((message) => message.role === "user")?.content : undefined;
    const text = typeof content === "string" ? content : content
      ?.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const hasImage = Array.isArray(content) && content.some((block) => block.type === "image");
    const input = hasImage ? content.map((block) => block.type === "image"
      ? { type: "image_url" as const, image_url: { url: `data:${block.mimeType};base64,${block.data}` } }
      : { type: "text" as const, text: block.text }) : text;
    const prompt = text || (hasImage ? "[Image]" : undefined);
    const span = session.start("llm_call", {
      "mlflow.spanType": "LLM",
      "gen_ai.request.model": ctx.model?.id,
      "gen_ai.provider.name": ctx.model?.provider,
      "pi.prompt.message_count": event.messages.length,
      "pi.prompt.text": text || undefined,
      [spanInputs]: input ? JSON.stringify(chat("user", input)) : undefined,
    }, session.root);
    if (prompt && !session.hasExchange) session.root.setAttribute(spanInputs, preview("user", prompt));
    llm = { span, started: performance.now(), answered: false, prompt };
  });

  pi.on("message_end", ({ message }) => {
    if (!session?.enabled || !llm || message.role !== "assistant") return;
    const { span, started, prompt } = llm;
    llm.answered = true;
    span.setAttributes({
      "gen_ai.response.model": message.model,
      "gen_ai.provider.name": message.provider,
      "gen_ai.response.finish_reasons": [message.stopReason],
      "gen_ai.usage.input_tokens": message.usage.input + message.usage.cacheRead + message.usage.cacheWrite,
      "gen_ai.usage.output_tokens": message.usage.output,
      "gen_ai.usage.cache_read.input_tokens": message.usage.cacheRead,
      "gen_ai.usage.cache_creation.input_tokens": message.usage.cacheWrite,
      "pi.llm.latency_ms": performance.now() - started,
      "pi.completion.block_types": message.content.map((block) => block.type),
    });
    if (capturePrompt) {
      const reasoning = message.content.flatMap((block) =>
        block.type === "thinking" && !block.redacted && block.thinking ? [block.thinking] : []);
      if (reasoning.length) span.setAttribute("pi.completion.reasoning", reasoning);
      const reply = message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
      if (reply.trim()) {
        span.setAttribute(spanOutputs, JSON.stringify(chat("assistant", reply)));
        if (prompt && message.stopReason === "stop") {
          session.root.setAttributes({
            [spanInputs]: preview("user", prompt),
            [spanOutputs]: preview("assistant", reply),
          });
          session.hasExchange = true;
        }
      }
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      span.setAttribute("error.type", message.stopReason).setStatus({ code: SpanStatusCode.ERROR });
      if (capturePrompt && message.errorMessage) span.setAttribute("error.message", message.errorMessage);
    }
  });

  pi.on("tool_execution_start", (event) => {
    if (!session?.enabled) return;
    // Resolve the parent by Pi's call ID, never by ambient context or the last tool started.
    const caller = event.parentToolCallId ? tools.get(event.parentToolCallId) : undefined;
    const parent = caller ?? llm?.span ?? (turn ??= session.start("turn", {}, session.root));
    const args = captureTool ? formatToolContent(event.args) : undefined;
    tools.set(event.toolCallId, session.start("tool_call", {
      "mlflow.spanType": "TOOL",
      "gen_ai.tool.name": event.toolName,
      "gen_ai.tool.call.id": event.toolCallId,
      "pi.tool.parent_call_id": event.parentToolCallId,
      "gen_ai.tool.call.arguments": args,
      [spanInputs]: JSON.stringify(args),
    }, parent));
  });

  pi.on("tool_execution_end", (event) => {
    const span = tools.get(event.toolCallId);
    if (!span) return;
    tools.delete(event.toolCallId);
    const result = captureTool ? formatToolContent(event.result) : undefined;
    span.setAttributes({
      "pi.tool.duration_ms": event.durationMs,
      "gen_ai.tool.call.result": result,
      [spanOutputs]: JSON.stringify(result),
    });
    if (event.isError) span.setAttribute("error.type", "tool_error").setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });

  pi.on("turn_end", () => endTurn("turn_end"));
  pi.on("agent_end", () => endTurn("agent_end"));
  // Pi 1.10's built-in /quit emits this hook; do not shadow the command.
  pi.on("session_shutdown", async (event) => {
    await close(event.reason === "quit" ? signalReason ?? event.reason : event.reason);
  });

  pi.registerCommand("telemetry", {
    description: "Control MLflow tracing: /telemetry on|off|toggle",
    handler: async (args, ctx) => {
      const action = args.trim();
      if (!session) {
        ctx.ui.notify("MLflow tracing is not configured. Set PI_MLFLOW_ENDPOINT before starting Pi.", "warning");
        return;
      }
      if (action === "on" || action === "off" || action === "toggle") {
        const enabled = action === "toggle" ? !session.enabled : action === "on";
        if (enabled !== session.enabled) {
          if (!enabled) endTurn("telemetry.off");
          session.enabled = enabled;
          session.start(enabled ? "telemetry.enabled" : "telemetry.disabled", {}, session.root).end();
        }
      } else if (action) {
        ctx.ui.notify("Usage: /telemetry on|off|toggle", "warning");
        return;
      }
      ctx.ui.notify(`MLflow telemetry is ${session.enabled ? "on" : "off"}.`, "info");
    },
  });
}
