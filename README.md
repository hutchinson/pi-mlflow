# Pi → MLflow tracing

Run a local MLflow tracking server and send it OpenTelemetry traces from Pi. Tested with Pi **1.10.0** and MLflow **3.18.0**. Requires Node **22.19+** and Docker Compose.

## Quickstart

From this repository:

```sh
docker compose up -d --wait
npm ci
cp .env.example .env
set -a; . ./.env; set +a
pi install "$PWD"
pi
```

In Pi, send a prompt with a configured model, try `/telemetry off` and `/telemetry on`, then `/quit`. Open <http://127.0.0.1:5000>, select the experiment named after your working directory, and open **Traces**. You can also test the toggle and quit without a model: they record spans on their own.

The repository root is the Pi package. Start Pi from any project you want to trace, with the same environment exported. To try the extension once without installing it, use `pi -e ./index.ts` from this repository. To remove the install, run `pi remove /absolute/path/to/pi-mlflow`. If you previously installed the `extension/` subdirectory, remove that old path from Pi before installing the root.

## Settings and behavior

- `PI_MLFLOW_ENDPOINT` is the MLflow **base URL**, not `/v1/traces`. If unset, the extension does not export anything. For a trusted remote server, use HTTPS and optionally set `MLFLOW_TRACKING_TOKEN` for bearer auth. The extension looks up or creates the cwd-named experiment via MLflow's REST API, then sends OTLP/HTTP protobuf to `/v1/traces` with `x-mlflow-experiment-id`.
- `/telemetry` shows status; `/telemetry on`, `/telemetry off`, and `/telemetry toggle` change it. Each change writes a marker under the same session trace. Turning off closes any in-flight spans at that point and suppresses new model and tool spans. `PI_MLFLOW_ENABLED=false` starts with activity tracing off; toggle markers and the root still export. Unset the endpoint for **no** telemetry.
- The root span stays open until Pi shuts down, even while tracing is off. Its `session.id` is the Pi session ID, which MLflow uses for session grouping. `/reload` and `/resume` start a new runtime trace; the Pi session ID still correlates them. Model span duration includes its tool calls so they fit under it; `pi.llm.latency_ms` measures only through the assistant response. Parallel calls inside a codemode script share the codemode tool span as their parent.
- Prompts and completions export metadata, not text. Set `PI_MLFLOW_CAPTURE_TOOL_IO=true` to record bounded tool input/output previews. **Previews can contain secrets or file contents**; only enable this for a trusted destination. Tool and model errors are marked without exporting raw error text by default.
- Exports run in the background. Pi's `/quit` and signal shutdowns attempt a final flush for up to two seconds before continuing. An unavailable server can lose spans; there is no on-disk exporter queue. `docker compose down` stops MLflow without deleting `./mlflow_data/` (SQLite and artifacts). The server uses Docker host networking and binds only to `127.0.0.1:5000`, so that port must be free on the host. On Docker Desktop, enable host networking first. MLflow usage telemetry is disabled via `MLFLOW_DISABLE_TELEMETRY=true`.

## Tests

```sh
npm test
```

Tests cover overlapping tools and codemode calls, toggles within one trace, shutdown while off, OTLP routing, and the timeout against a slow server.
