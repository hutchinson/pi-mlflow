# Pi → MLflow tracing

Send OpenTelemetry traces from Pi to MLflow. Tested with Pi **1.10.0** and MLflow **3.18.0**. You need Node **22.19+** to run the extension and Docker Compose if you're running MLflow locally.

## Quickstart

1. Start a local MLflow server. Skip this step if you already have one.

   ```sh
   mkdir -p pi-mlflow-server
   cd pi-mlflow-server
   curl -fsSLO https://raw.githubusercontent.com/hutchinson/pi-mlflow/main/docker-compose.yml
   docker compose up -d --wait
   ```

2. Export the MLflow base URL in the shell where you'll run Pi. Use your server's URL if you skipped step 1. See [Settings and behavior](#settings-and-behavior) for authentication and content capture.

   ```sh
   export PI_MLFLOW_ENDPOINT=http://127.0.0.1:5000
   ```

3. Install the extension, then run `pi` from the project you want to trace.

   ```sh
   pi install git:github.com/hutchinson/pi-mlflow
   ```

Send a prompt or run `/telemetry off` and `/telemetry on`, then `/quit` to flush the trace. In MLflow (<http://127.0.0.1:5000> for the local server), select the experiment named after your project directory and open **Traces**. The toggle commands work without a configured model.

To uninstall, run `pi remove git:github.com/hutchinson/pi-mlflow`.

## Install for development

If you installed the GitHub package first, remove it before switching to a local checkout. Also remove any old install pointing to the `extension/` subdirectory.

Clone this repository and run these commands from its root. If you're using an existing MLflow server, skip `docker compose up` and set its URL in `.env` before sourcing it.

```sh
docker compose up -d --wait
npm ci
cp .env.example .env
set -a; . ./.env; set +a
pi install "$PWD"
pi
```

To try your changes without installing the extension, run `pi -e ./index.ts` from the repository root. To remove the local install, run `pi remove /absolute/path/to/pi-mlflow`.

## Settings and behavior

- `PI_MLFLOW_ENDPOINT` is the MLflow **base URL**, not `/v1/traces`. If unset, the extension does not export anything. For a trusted remote server, use HTTPS and optionally set `MLFLOW_TRACKING_TOKEN` for bearer auth. The extension looks up or creates the cwd-named experiment via MLflow's REST API, then sends OTLP/HTTP protobuf to `/v1/traces` with `x-mlflow-experiment-id`.
- `/telemetry` shows status; `/telemetry on`, `/telemetry off`, and `/telemetry toggle` change it. Each change writes a marker under the same session trace. Turning off closes any in-flight spans at that point and suppresses new model and tool spans. `PI_MLFLOW_ENABLED=false` starts with activity tracing off; toggle markers and the root still export. Unset the endpoint for **no** telemetry.
- The root span stays open until Pi shuts down, even while tracing is off. Its `session.id` is the Pi session ID, which MLflow uses for session grouping. `/reload` and `/resume` start a new runtime trace; the Pi session ID still correlates them. The model span includes its tool calls. `pi.llm.latency_ms` stops at the assistant response. Parallel calls inside a codemode script share the codemode tool span as their parent.
- `PI_MLFLOW_CAPTURE` controls content capture without changing other telemetry. Use `full` for both prompt text and tool input/output, `tool_only` for tool input/output, or `prompt_only` for prompt text. Unset or unrecognized values capture no content. This replaces `PI_MLFLOW_CAPTURE_TOOL_IO`; use `tool_only` to opt back in to tool content.
- Prompt capture records the latest user message's text as `pi.prompt.text` on each `llm_call` span. It does not include system prompts, earlier messages, images, or model replies. Tool content appears as `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` on `tool_call` spans. The extension does not truncate this content. **It can contain secrets or file contents and make traces large**, so enable it only for a trusted destination. Tool and model errors are marked without exporting raw error text by default.
- Exports run in the background. Pi's `/quit` and signal shutdowns attempt a final flush for up to two seconds before continuing. An unavailable server can lose spans; there is no on-disk exporter queue. `docker compose down` stops MLflow without deleting `./mlflow_data/` (SQLite and artifacts). The server uses Docker host networking and binds only to `127.0.0.1:5000`, so that port must be free on the host. On Docker Desktop, enable host networking first. MLflow usage telemetry is disabled via `MLFLOW_DISABLE_TELEMETRY=true`.

## Checks

```sh
npm ci
make typecheck lint pack test
```

`make typecheck` checks TypeScript without emitting JavaScript. `make pack` writes the npm tarball locally without publishing it.

Tests cover overlapping tools and codemode calls, toggles within one trace, content capture, shutdown while off, OTLP routing, and the timeout against a slow server.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting bugs and submitting pull requests.

## Releasing

From a clean, up-to-date `main`, choose `major`, `minor`, or `patch`:

```sh
make bump VERSION=patch
make version/publish
```

`make bump` updates `package.json` and `package-lock.json`, commits them, and creates a `vX.Y.Z` tag locally. `make version/publish` pushes `main` and the matching tag to `origin` atomically, which starts CI. Once the tag matches the package version and all checks pass, GitHub Actions publishes a GitHub release with generated notes and the `.tgz` attached. Nothing is published to the npm registry.

## License

[MIT](LICENSE)
