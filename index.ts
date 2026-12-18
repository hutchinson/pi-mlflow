import { basename } from "node:path";
import { inspect } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ROOT_CONTEXT, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { mlflowProvider } from "./mlflow.ts";

// shortcut: Node caps inspect output around 128 MiB; use external storage if larger payloads are needed.
const formatToolContent = (value: unknown) => inspect(value, {
  depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false, getters: false,
});

export default function (pi: ExtensionAPI) {
  bindTelemetry(pi);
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
    return { provider, root, start, enabled: process.env.PI_MLFLOW_ENABLED !== "false" };
  }

  let captureTool = false;
  let capturePrompt = false;
  let llm: { span: Span; started: number; answered: boolean } | undefined;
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
    const prompt = typeof content === "string" ? content : content
      ?.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const span = session.start("llm_call", {
      "mlflow.spanType": "LLM",
      "gen_ai.request.model": ctx.model?.id,
      "gen_ai.provider.name": ctx.model?.provider,
      "pi.prompt.message_count": event.messages.length,
      "pi.prompt.text": prompt || undefined,
    }, session.root);
    llm = { span, started: performance.now(), answered: false };
  });

  pi.on("message_end", ({ message }) => {
    if (!llm || message.role !== "assistant") return;
    const { span, started } = llm;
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
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      span.setAttribute("error.type", message.stopReason).setStatus({ code: SpanStatusCode.ERROR });
    }
  });

  pi.on("tool_execution_start", (event) => {
    if (!session?.enabled) return;
    // Resolve the parent by Pi's call ID, never by ambient context or the last tool started.
    const caller = event.parentToolCallId ? tools.get(event.parentToolCallId) : undefined;
    const parent = caller ?? llm?.span ?? (turn ??= session.start("turn", {}, session.root));
    tools.set(event.toolCallId, session.start("tool_call", {
      "mlflow.spanType": "TOOL",
      "gen_ai.tool.name": event.toolName,
      "gen_ai.tool.call.id": event.toolCallId,
      "pi.tool.parent_call_id": event.parentToolCallId,
      "gen_ai.tool.call.arguments": captureTool ? formatToolContent(event.args) : undefined,
    }, parent));
  });

  pi.on("tool_execution_end", (event) => {
    const span = tools.get(event.toolCallId);
    if (!span) return;
    tools.delete(event.toolCallId);
    span.setAttributes({
      "pi.tool.duration_ms": event.durationMs,
      "gen_ai.tool.call.result": captureTool ? formatToolContent(event.result) : undefined,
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
