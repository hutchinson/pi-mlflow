# Pi > mlflow tracing

Send OpenTelemetry traces from Pi to mlflow. 

## Quickstart

1. Start a local MLflow server. Skip this step if you already have one.

   ```sh
   mkdir -p pi-mlflow-server
   cd pi-mlflow-server
   curl -fsSLO https://raw.githubusercontent.com/hutchinson/pi-mlflow/main/docker-compose.yml
   docker compose up -d --wait
   ```

2. Export the mlflow base URL in the shell where you'll run Pi. Use your server's URL if you skipped step 1. See [Settings and behavior](#settings-and-behavior) for authentication and content capture.

   ```sh
   export PI_MLFLOW_ENDPOINT=http://127.0.0.1:5000
   ```

3. Install the extension, then run `pi` from the project you want to trace.

   ```sh
   pi install npm:pi-mlflow
   ```

Send a prompt or run `/telemetry off` and `/telemetry on`, then `/quit` to flush the trace. In mlflow (<http://127.0.0.1:5000> for the local server), select the experiment named after your project directory and open **Traces**. The toggle commands work without a configured model.

To install from GitHub instead, use `pi install git:github.com/hutchinson/pi-mlflow`. Both sources load the same extension; install only one. To uninstall, use `pi remove` with the same source you installed.

## Query traces from Pi with MCP

Trace queries are off by default. To enable them, use Pi 1.10.0 (or a newer version with `registerMcpServer`) and install `uv` on your `PATH`. Pi uses `uv` to run the experimental MLflow MCP server from `mlflow[mcp]>=3.5.1`; you don't need to install the Python package separately.

```sh
export PI_MLFLOW_ENDPOINT=http://127.0.0.1:5000
export PI_MLFLOW_MCP=true
```

Use the same trusted MLflow base URL as for telemetry. For a remote server, use HTTPS and set any required authentication variables, such as `MLFLOW_TRACKING_TOKEN`, in the shell that launches Pi. Start or restart Pi, then run `/mcp` to check that `mlflow` is connected and its source is the extension. If Pi already has the updated environment, `/reload` also works. `pi mcp list` does not load extensions, so it will not show this registration.

For example, ask: “Find up to five failed traces in MLflow experiment `1`. Fetch only `info.trace_id`, `info.state`, and `info.execution_duration`.” Replace `1` with the ID of your project's experiment. To find a trace from a previous Pi session, quit that session first so it can flush its trace.

By default, only the read-only `get_experiment`, `search_traces`, and `get_trace` tools are exposed to the model. This is a Pi tool allowlist, not a substitute for server-side permissions. An `mlflow` entry in `mcp.json` takes precedence over the extension's registration. To turn off the extension's MCP registration, unset `PI_MLFLOW_MCP` and restart Pi. `/telemetry` controls recording, not query access.

**Trace contents can contain secrets.** Retrieved data is sent to the model, and `PI_MLFLOW_CAPTURE=full` or `tool_only` can write the tool results back into a new trace. Request only the fields you need.

## Review recent sessions with `optimize-harness`

With MLflow MCP enabled, run the bundled skill from your project:

```text
/skill:optimize-harness
/skill:optimize-harness 48h
```

The default window is `24h`; you can also use `48h` or `72h`. The skill looks up the experiment named exactly after the directory Pi started in. If lookup fails or your MCP server doesn't expose `get_experiment`, you can pass the ID from the MLflow UI, for example `/skill:optimize-harness 48h 1`. Projects with the same directory name can share an experiment, so the name alone doesn't distinguish their traces.

The skill reviews up to 20 of the newest traces in the window and reports what Pi tried, what the traces show about the outcome, and which harness changes to test. It doesn't apply changes or write to MLflow.

The review requests selected telemetry and, when needed, captured prompts and replies. Run it only against data you’re allowed to send to your model provider. With prompt capture off, the skill can still review timings, token usage, and tool activity, but it may not be able to identify the goal or verify the outcome. See the content-capture warning above before reviewing sensitive projects.

The report lists the observed model and tool span counts. **Open** describes the MLflow state; **root-only** means MLflow returned just the session span. If Pi clips a projected response, the bundled `skills/optimize-harness/scripts/summarize_spans.py` reads Pi’s local full-output file and returns only counts and metrics. Run it with `python3 -I <script> <spill-file>` or `uv run --no-project --no-python-downloads python -I <script> <spill-file>` if `uv` can find an installed Python. No Python packages are needed. If the full response can’t be recovered, coverage remains unknown.

## Install for development

Remove any existing npm or GitHub install before switching to a local checkout. Also remove any old install pointing to the `extension/` subdirectory.

Clone this repository and run these commands from its root. If you're using an existing MLflow server, skip `docker compose up` and set its URL in `.env` before sourcing it.

```sh
docker compose up -d --wait
npm ci
cp .env.example .env
set -a; . ./.env; set +a
pi install "$PWD"
pi
```

Use `/reload` after source changes. To try the extension without installing it, run `pi -e ./index.ts` from the repository root. To remove the local install, run `pi remove /absolute/path/to/pi-mlflow`.

## Settings and behavior

- `PI_MLFLOW_ENDPOINT` is the MLflow **base URL**, not `/v1/traces`. If unset, the extension does not export anything. For a trusted remote server, use HTTPS and optionally set `MLFLOW_TRACKING_TOKEN` for bearer auth. The extension looks up or creates the cwd-named experiment via MLflow's REST API, then sends OTLP/HTTP protobuf to `/v1/traces` with `x-mlflow-experiment-id`.
- `/telemetry` shows status; `/telemetry on`, `/telemetry off`, and `/telemetry toggle` change it. Each change writes a marker under the same session trace. Turning off closes any in-flight spans at that point and suppresses new model and tool spans. `PI_MLFLOW_ENABLED=false` starts with activity tracing off; toggle markers and the root still export. Unset the endpoint for **no** telemetry.
- The root span stays open until Pi shuts down, even while tracing is off. Its `session.id` is the Pi session ID, which MLflow uses for session grouping. `/reload` and `/resume` start a new runtime trace; the Pi session ID still correlates them. The model span includes its tool calls. `pi.llm.latency_ms` stops at the assistant response. Parallel calls inside a codemode script share the codemode tool span as their parent.
- `PI_MLFLOW_CAPTURE` controls content capture without changing other telemetry. Use `full` for model and tool content, `tool_only` for tool input/output, or `prompt_only` for model content without tool payloads. Unset or unrecognized values capture no content. **Upgrading from 0.2:** `full` and `prompt_only` now capture replies, images, reasoning, and raw model errors as well as user prompt text. Unset capture or switch to `tool_only` before upgrading if you don't want model content exported.
- Model capture records text and images from the latest user message as native MLflow input on `llm_call` spans, and assistant text as native output. It also records provider-exposed reasoning as `pi.completion.reasoning` and raw model errors as `error.message`. System prompts, earlier messages, and redacted reasoning aren't exported. `pi.prompt.text` still records just the prompt text. Tool capture records arguments and results as native span inputs and outputs, while keeping `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. Child span content is not truncated. **Prompts, replies, images, reasoning, tool payloads, and raw errors can contain secrets or make traces large**, so enable capture only for a trusted destination.
- On MLflow 3.18, the trace-list **Input** and **Output** previews appear after the session root is exported on shutdown. They show the latest completed prompt/reply pair, or just the latest prompt until a pair is available. Previews are text only (image-only prompts show `[Image]`) and are capped at 1,000 characters each. Tool-only capture leaves both columns blank. Existing traces are not backfilled.
- MLflow displays `service.name` as a trace tag. It defaults to `pi-mlflow`; set `OTEL_SERVICE_NAME` to override it. MLflow derives token totals from the model spans and can calculate cost for recognized models.
- Exports run in the background. Pi's `/quit` and signal shutdowns attempt a final flush for up to two seconds before continuing. An unavailable server can lose spans; there is no on-disk exporter queue. `docker compose down` stops MLflow without deleting `./mlflow_data/` (SQLite and artifacts). The server uses Docker host networking and binds only to `127.0.0.1:5000`, so that port must be free on the host. On Docker Desktop, enable host networking first. MLflow usage telemetry is disabled via `MLFLOW_DISABLE_TELEMETRY=true`.

## Checks

```sh
npm ci
make typecheck lint pack test
python3 -I test_summarize_spans.py
```

`make typecheck` checks the source and tests without emitting JavaScript. `make pack` builds the extension and writes the npm tarball locally without publishing it.

Tests cover overlapping tools and codemode calls, capture modes and native span inputs and outputs, session previews across interrupted requests and toggles, shutdown while off, the exported service name, OTLP routing, and the timeout against a slow server.

## Contributing

See [CONTRIBUTING.md](https://github.com/hutchinson/pi-mlflow/blob/main/CONTRIBUTING.md) for reporting bugs and submitting pull requests.

## Releasing

Before the first automated release, publish the package manually with `npm publish --access public` from a clean checkout after `npm ci` and `npm test`. npm lists `pi-mlflow` as previously unpublished; confirm your account can publish under that name or choose a public scope you control.

On npmjs.com, under the package's **Settings → Trusted Publisher**, select **GitHub Actions** and enter owner `hutchinson`, repository `pi-mlflow`, and workflow filename `ci.yml`. Leave the environment blank. No npm token is needed in GitHub Actions.

For subsequent releases, start from a clean, up-to-date `main` and choose `major`, `minor`, or `patch`:

```sh
make bump VERSION=patch
make version/publish
```

`make bump` updates `package.json` and `package-lock.json`, commits them, and creates a `vX.Y.Z` tag locally. `make version/publish` pushes `main` and the matching tag to `origin` atomically, which starts CI. Once the tag matches the package version and all checks pass, GitHub Actions publishes to npm via OIDC and creates a GitHub release with generated notes and the `.tgz` attached. Use a new version for each release; npm does not let you overwrite a published version.

The `pi-package` keyword makes the public npm package eligible for automatic discovery at [pi.dev/packages](https://pi.dev/packages). To add catalog previews, set `pi.image` or `pi.video` in `package.json` to public URLs before a release.

## License

[MIT](LICENSE)
