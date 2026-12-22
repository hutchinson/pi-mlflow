import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { ExportResultCode } from "@opentelemetry/core";
import { BatchSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { bindTelemetry } from "./index.ts";
import { mlflowProvider } from "./mlflow.ts";

function harness(createProvider: typeof mlflowProvider) {
  const hooks = new Map<string, (...args: any[]) => unknown>();
  const commands = new Map<string, { handler: (...args: any[]) => Promise<void> }>();
  bindTelemetry({
    on: (name: string, handler: (...args: any[]) => unknown) => hooks.set(name, handler),
    registerCommand: (name: string, command: { handler: (...args: any[]) => Promise<void> }) => commands.set(name, command),
  } as unknown as ExtensionAPI, createProvider);
  const ctx = {
    cwd: "/projects/example",
    sessionManager: { getSessionId: () => "pi-id" },
    model: { id: "example-model", provider: "provider" },
    ui: { notify: () => {} },
  };
  const emit = (name: string, fields = {}) => hooks.get(name)!({ type: name, ...fields }, ctx);
  const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
  const request = (prompt: string, withImage = false) => emit("context_with_system", { messages: [
    { role: "system", content: "system prompt" },
    { role: "user", content: "earlier prompt" },
    { role: "user", content: [{ type: "text", text: prompt }, { type: "text", text: "last block" }, ...(withImage ? [image] : [])] },
  ] });
  const reply = (text = "example reply", stopReason = "toolUse", errorMessage?: string) => emit("message_end", { message: {
    role: "assistant", model: "resolved-model", provider: "provider", stopReason, errorMessage,
    usage: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1 },
    content: [
      { type: "text", text }, { type: "toolCall" }, { type: "thinking", thinking: "provider reasoning" },
      { type: "thinking", thinking: "redacted", redacted: true, thinkingSignature: "opaque" },
    ],
  } });
  return {
    start: () => emit("session_start", { reason: "startup" }),
    // Pi's built-in /quit dispatches this event (the extension does not register /quit).
    quit: () => emit("session_shutdown", { reason: "quit" }),
    toggle: (value: string) => commands.get("telemetry")!.handler(value, ctx),
    request,
    reply,
    llm: (prompt = "example prompt") => { request(prompt); reply(); },
    finishTurn: () => emit("turn_end"),
    toolStart: (id: string, parentToolCallId?: string, input = "input") => emit("tool_execution_start", {
      toolCallId: id, toolName: id, parentToolCallId, args: { example: input },
    }),
    toolEnd: (id: string, isError = false, output = "output") => emit("tool_execution_end", {
      toolCallId: id, toolName: id, result: { content: [{ type: "text", text: output }] }, isError, durationMs: 12,
    }),
  };
}

function setEnv(t: TestContext, name: string, value: string | undefined) {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

test("MLflow MCP is opt-in and exposes only experiment lookup and trace queries", (t) => {
  const endpoint = "http://127.0.0.1:5000";
  setEnv(t, "PI_MLFLOW_ENDPOINT", endpoint);
  setEnv(t, "PI_MLFLOW_MCP", undefined);
  const register = t.mock.fn<ExtensionAPI["registerMcpServer"]>();
  const pi = { on() {}, registerCommand() {}, registerMcpServer: register } as unknown as ExtensionAPI;

  extension(pi);
  assert.equal(register.mock.callCount(), 0);

  process.env.PI_MLFLOW_MCP = "true";
  extension(pi);
  assert.equal(register.mock.callCount(), 1);
  assert.deepEqual(register.mock.calls[0].arguments, ["mlflow", {
    command: "uv",
    args: ["run", "--no-project", "--with", "mlflow[mcp]>=3.5.1", "mlflow", "mcp", "run"],
    env: { MLFLOW_TRACKING_URI: endpoint, MLFLOW_MCP_TOOLS: "traces,experiments" },
    description: "Look up MLflow experiments and inspect traces.",
    exposure: "hidden",
    toolExposure: { get_experiment: "direct", search_traces: "direct", get_trace: "direct" },
  }]);
});

test("missing MCP prerequisites warn without preventing telemetry registration", (t) => {
  setEnv(t, "PI_MLFLOW_MCP", "true");
  setEnv(t, "PI_MLFLOW_ENDPOINT", undefined);
  const warn = t.mock.method(console, "warn", () => {});
  const on = t.mock.fn();
  const pi = { on, registerCommand() {} };
  const register = t.mock.fn();

  extension({ ...pi, registerMcpServer: register } as unknown as ExtensionAPI);
  assert.equal(register.mock.callCount(), 0);
  assert.match(warn.mock.calls[0].arguments[0], /PI_MLFLOW_ENDPOINT/);
  assert.equal(on.mock.calls[0].arguments[0], "session_start");

  process.env.PI_MLFLOW_ENDPOINT = "http://127.0.0.1:5000";
  on.mock.resetCalls();
  extension(pi as unknown as ExtensionAPI);
  assert.match(warn.mock.calls[1].arguments[0], /registerMcpServer/);
  assert.equal(on.mock.calls[0].arguments[0], "session_start");
});

function memory(t: TestContext, capture?: string) {
  t.mock.method(console, "warn", (message: string) => assert.fail(message));
  setEnv(t, "PI_MLFLOW_ENDPOINT", "http://127.0.0.1:5000");
  setEnv(t, "PI_MLFLOW_ENABLED", "true");
  setEnv(t, "PI_MLFLOW_CAPTURE", capture);
  const spans: ReadableSpan[] = [];
  const order: string[] = [];
  const pi = harness((_endpoint, experiment) => {
    assert.equal(experiment, "example");
    return new TracerProvider({ spanProcessors: [new BatchSpanProcessor({
      scheduledDelayMillis: 60_000,
      exporter: {
        export(batch, done) {
          order.push("export");
          spans.push(...batch);
          done({ code: ExportResultCode.SUCCESS });
        },
        async shutdown() { order.push("shutdown"); },
      },
    })] });
  });
  pi.start();
  t.after(() => pi.quit());
  return { pi, spans, order };
}

const find = (spans: ReadableSpan[], name: string) => spans.find((span) => span.name === name)!;
const tool = (spans: ReadableSpan[], id: string) => spans.find((span) => span.attributes["gen_ai.tool.call.id"] === id)!;

test("parallel top-level and codemode calls have stable parents even when results interleave", async (t) => {
  const { pi, spans } = memory(t);
  pi.llm();
  pi.toolStart("codemode");
  pi.toolStart("other");
  await Promise.all(["codemode/1", "codemode/2"].map(async (id) => {
    await Promise.resolve();
    pi.toolStart(id, "codemode");
  }));
  pi.toolEnd("codemode/2", true);
  pi.toolEnd("other");
  pi.toolEnd("codemode/1");
  pi.toolEnd("codemode");
  pi.finishTurn();
  await pi.quit();

  const llm = find(spans, "llm_call");
  assert.equal(llm.parentSpanContext?.spanId, find(spans, "session").spanContext().spanId);
  assert.equal(llm.attributes["gen_ai.usage.input_tokens"], 7);
  assert.equal(llm.attributes["gen_ai.usage.cache_read.input_tokens"], 2);
  assert.equal(llm.attributes["gen_ai.usage.cache_creation.input_tokens"], 1);
  assert.ok(Number(llm.attributes["pi.llm.latency_ms"]) >= 0);
  for (const id of ["codemode", "other"]) {
    assert.equal(tool(spans, id).parentSpanContext?.spanId, llm.spanContext().spanId);
  }
  for (const id of ["codemode/1", "codemode/2"]) {
    assert.equal(tool(spans, id).parentSpanContext?.spanId, tool(spans, "codemode").spanContext().spanId);
  }
  assert.equal(tool(spans, "codemode/2").attributes["error.type"], "tool_error");
});

const nativeInput = "mlflow.spanInputs";
const nativeOutput = "mlflow.spanOutputs";
const chat = (role: string, content: unknown) => [{ role, content }];
const preview = (role: string, content: string) => JSON.stringify({ messages: chat(role, content) });

for (const [mode, prompt, toolIO] of [
  [undefined, false, false],
  ["invalid", false, false],
  ["full", true, true],
  ["tool_only", false, true],
  ["prompt_only", true, false],
] as const) {
  test(`content capture: ${mode ?? "unset"}`, async (t) => {
    const { pi, spans } = memory(t, mode);
    const text = "a".repeat(6000);
    pi.request(text, true);
    pi.reply("hello \"world\"", "stop");
    pi.finishTurn();
    pi.request("request that fails");
    pi.reply("", "error", "raw provider error");
    pi.toolStart("example", undefined, text);
    pi.toolEnd("example", false, text);
    await pi.quit();

    const llm = find(spans, "llm_call").attributes;
    const call = tool(spans, "example").attributes;
    assert.equal(llm["pi.prompt.message_count"], 3);
    assert.equal(call["pi.tool.duration_ms"], 12);
    assert.equal(llm["pi.prompt.text"], prompt ? `${text}\nlast block` : undefined);
    const root = find(spans, "session").attributes;
    assert.equal(llm[nativeInput], prompt ? JSON.stringify(chat("user", [
      { type: "text", text }, { type: "text", text: "last block" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
    ])) : undefined);
    assert.deepEqual(llm["pi.completion.reasoning"], prompt ? ["provider reasoning"] : undefined);
    const failed = spans.find(({ attributes }) => attributes["error.type"] === "error")!;
    assert.equal(failed.attributes["error.message"], prompt ? "raw provider error" : undefined);
    assert.equal(root[nativeInput], prompt ? preview("user", `${text.slice(0, 997)}...`) : undefined);
    assert.equal(llm[nativeOutput], prompt ? JSON.stringify(chat("assistant", 'hello "world"')) : undefined);
    assert.equal(root[nativeOutput], prompt ? preview("assistant", 'hello "world"') : undefined);
    for (const [key, native] of [["gen_ai.tool.call.arguments", nativeInput], ["gen_ai.tool.call.result", nativeOutput]]) {
      const value = call[key];
      if (toolIO) assert.ok(typeof value === "string" && value.includes(text), `${key} contains the full text`);
      else assert.equal(value, undefined);
      assert.equal(call[native], JSON.stringify(value));
    }
  });
}

test("session keeps the latest matched exchange across interrupted requests and toggles", async (t) => {
  const { pi, spans } = memory(t, "prompt_only");
  pi.request("first request");
  pi.reply("first reply", "stop");
  pi.request("second request");
  const text = "b".repeat(1050);
  pi.reply(text, "stop");
  pi.request("tool request");
  pi.reply("working on it", "toolUse");
  pi.request("errored request");
  pi.reply("private error", "error");
  pi.request("interrupted request");
  await pi.toggle("off");
  pi.reply("late reply", "stop");
  pi.llm("disabled request");
  await pi.quit();

  const root = find(spans, "session").attributes;
  assert.equal(root[nativeInput], preview("user", "second request\nlast block"));
  assert.equal(root[nativeOutput], preview("assistant", `${text.slice(0, 997)}...`));
  assert.deepEqual(spans.filter(({ name }) => name === "llm_call").map(({ attributes }) => attributes[nativeOutput]), [
    "first reply", text, "working on it", "private error", undefined,
  ].map((reply) => reply && JSON.stringify(chat("assistant", reply))));
});

test("session without a completed exchange previews the latest captured prompt", async (t) => {
  const { pi, spans } = memory(t, "prompt_only");
  pi.llm("first request");
  pi.request("latest request");
  await pi.quit();
  const root = find(spans, "session").attributes;
  assert.equal(root[nativeInput], preview("user", "latest request\nlast block"));
  assert.equal(root[nativeOutput], undefined);
});

test("off then on exports both markers on the original trace and skips disabled work", async (t) => {
  const { pi, spans } = memory(t);
  pi.llm();
  pi.finishTurn();
  await pi.toggle("off");
  pi.llm();
  pi.toolStart("disabled");
  await pi.toggle("on");
  pi.toolEnd("disabled");
  pi.finishTurn();
  pi.llm();
  pi.toolStart("resumed");
  pi.toolEnd("resumed");
  pi.finishTurn();
  await pi.quit();

  const root = find(spans, "session");
  assert.deepEqual(spans.map((span) => span.name), [
    "llm_call", "telemetry.disabled", "telemetry.enabled", "tool_call", "llm_call", "session",
  ]);
  assert.equal(tool(spans, "resumed").attributes["pi.session.id"], "pi-id");
  for (const span of spans) assert.equal(span.spanContext().traceId, root.spanContext().traceId);
  for (const name of ["telemetry.disabled", "telemetry.enabled"]) {
    assert.equal(find(spans, name).parentSpanContext?.spanId, root.spanContext().spanId);
  }
});

test("/quit while off ends the root, force-flushes, and shuts down once", async (t) => {
  const { pi, spans, order } = memory(t);
  await pi.toggle("off");
  assert.deepEqual(order, []);
  await Promise.all([pi.quit(), pi.quit()]);
  assert.deepEqual(order, ["export", "shutdown"]);
  const root = find(spans, "session");
  assert.equal(root.attributes["pi.session.shutdown_reason"], "quit");
  assert.ok(root.ended);
  assert.deepEqual(root.events.map(({ name }) => name), ["session.end"]);
});

test("looks up or creates the cwd experiment and sends protobuf to the MLflow route", async (t) => {
  setEnv(t, "MLFLOW_TRACKING_TOKEN", "example-token");
  setEnv(t, "OTEL_SERVICE_NAME", "  pi-test-service  ");
  const received: { path: string; method: string; headers: Record<string, unknown>; body: Buffer }[] = [];
  const server = createServer(async (req, res) => {
    const body = await Array.fromAsync(req);
    received.push({ path: req.url!, method: req.method!, headers: req.headers, body: Buffer.concat(body) });
    if (req.method === "GET") res.writeHead(404).end();
    else if (req.url?.endsWith("/create")) res.end(JSON.stringify({ experiment_id: "7" }));
    else res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
  }).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const provider = mlflowProvider(`http://127.0.0.1:${address.port}`, "example project", (message) => assert.fail(message));
  provider.getTracer("test").startSpan("session").end();
  try { await provider.forceFlush(); } finally { await provider.shutdown(); }
  assert.deepEqual(received.map(({ method, path }) => `${method} ${path}`), [
    "GET /api/2.0/mlflow/experiments/get-by-name?experiment_name=example+project",
    "POST /api/2.0/mlflow/experiments/create",
    "POST /v1/traces",
  ]);
  assert.deepEqual(JSON.parse(received[1].body.toString()), { name: "example project" });
  assert.equal(received[2].headers["x-mlflow-experiment-id"], "7");
  assert.equal(received[2].headers["content-type"], "application/x-protobuf");
  assert.ok(received[2].body.includes("service.name"));
  assert.ok(received[2].body.includes("pi-test-service"));
  assert.ok(received[2].body.includes("telemetry.sdk.name"));
  for (const { headers } of received) assert.equal(headers.authorization, "Bearer example-token");
});

test("a slow MLflow server warns once and does not hang Pi on quit", { timeout: 3000 }, async (t) => {
  const server = createServer((_req, _res) => {}).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  setEnv(t, "PI_MLFLOW_ENDPOINT", `http://127.0.0.1:${address.port}`);
  const warnings = t.mock.method(console, "warn", () => {});
  const pi = harness(mlflowProvider);
  pi.start();
  await pi.quit();
  assert.equal(warnings.mock.callCount(), 1);
});
