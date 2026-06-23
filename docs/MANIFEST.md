# Manifest reference

Every robot under `robots/<name>/` ships a `manifest.yaml` that fully describes the robot. The schema lives in [`src/manifest/schema.ts`](../src/manifest/schema.ts) (Zod). The framework loads it at boot, validates it, env-interpolates string leaves (`${VAR}` and `${VAR:-default}`), and uses it to drive every robot-specific code path.

## Top-level structure

```yaml
identity: { name, display_name?, description? }
transport: { ... }                # see "Transport"
driver: { module, config? }       # optional escape hatch
defaults: { ... }                 # framework tunables, env-overridable
sensors: [ ... ]                  # data flowing FROM robot TO agent
effectors: [ ... ]                # actions flowing FROM agent TO robot
builtin_tools: { ... }            # opt-in/out of framework tools
```

## Env interpolation

Anywhere you can write a string in YAML, you can use `${VAR}` (required) or `${VAR:-default}` (optional). Interpolation happens before validation, so the resolved value must satisfy the schema.

```yaml
url: "ws://${ROBOT_HOST}:${ROBOT_WS_PORT:-8888}"
init:
  - "wsB ${DEFAULT_DRIVE_SPEED:-30}"
```

If a required `${VAR}` is unset, the loader fails with the YAML path that referenced it.

## `identity`

| Field          | Required | Notes                                                                    |
| -------------- | -------- | ------------------------------------------------------------------------ |
| `name`         | yes      | Used to find the robot directory; lowercase + dashes                     |
| `display_name` | no       | Human-readable name                                                      |
| `description`  | no       | Free text describing the platform                                        |

## `transport`

The runtime supports one transport per robot today (`websocket`). HTTP/serial slots exist in the schema for future expansion.

### `type: websocket`

```yaml
transport:
  type: websocket
  url: "ws://${ROBOT_HOST}:8888"
  reply_format: json_with_title    # or "raw_lines"
  handshake:
    - send: "admin:123456"
      wait_for_regex: "^congratulation"
      timeout_ms: 3000
  init:
    - "wsB 30"                     # one-shots after handshake completes
```

| Field          | Required | Notes                                                                                                                |
| -------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `url`          | yes      | Full `ws://` or `wss://` URL                                                                                         |
| `handshake`    | no       | Sequence of `send + wait_for_regex` steps; each step's `timeout_ms` defaults to 3000. Run on every (re)connect.      |
| `init`         | no       | Wire strings sent once after the last handshake step succeeds                                                        |
| `reply_format` | no       | `json_with_title` (default) routes replies via a `title` field; `raw_lines` matches against the title substring      |

## `defaults`

Framework tunables. Every key has a baked-in default; the manifest can override per robot, and env vars override the manifest. Names match the env vars (uppercased).

| Key                       | Default | Env var                  | Notes                                              |
| ------------------------- | ------- | ------------------------ | -------------------------------------------------- |
| `tick_ms`                 | 500     | `TICK_MS`                | reflex cadence                                     |
| `watchdog_ms`             | 3000    | `WATCHDOG_MS`            | force-idle if no tick completes within            |
| `watchdog_poll_ms`        | 100     | `WATCHDOG_POLL_MS`       | watchdog poll cadence                              |
| `planner_interval_ms`     | 15000   | `PLANNER_INTERVAL_MS`    | 0 disables periodic re-plan                        |
| `axis_reverse_pause_ms`   | 0       | `AXIS_REVERSE_PAUSE_MS`  | pause before flipping non-idle->non-idle           |
| `default_drive_speed`     | 30      | `DEFAULT_DRIVE_SPEED`    | available as `${DEFAULT_DRIVE_SPEED}` in YAML      |
| `stagger_budget_ms`       | 2500    | `STAGGER_BUDGET_MS`      | abort an LLM call older than this                  |
| `max_inflight`            | 3       | `MAX_INFLIGHT`           | concurrent LLM calls before evicting oldest        |
| `frame_max_edge`          | 512     | `FRAME_MAX_EDGE`         | downscale max edge in pixels                       |
| `jpeg_quality`            | 80      | `JPEG_QUALITY`           | downscaled frame quality                           |
| `telemetry_every_n_ticks` | 20      | `TELEMETRY_EVERY_N_TICKS`| 0 disables periodic telemetry                      |
| `planner_thinking_budget` | 2048    | `PLANNER_THINKING_BUDGET`| Gemini thinking budget for planner tier            |

## `sensors[]`

Sensors stream data FROM the robot TO the agent. Each entry binds a kind (image_stream / telemetry_json) to where its data lands in the agent prompt.

### `kind: image_stream`

```yaml
- id: front_camera
  kind: image_stream
  binding: reflex_vision           # required: this sensor feeds the reflex prompt
  transport:
    type: mjpeg_http
    url: "http://${ROBOT_HOST}:5000/video_feed"
  options:
    max_edge_px: 512               # optional override of defaults
    jpeg_quality: 80
```

The framework expects exactly one `image_stream` with `binding: reflex_vision`.

### `kind: telemetry_json`

```yaml
- id: telemetry
  kind: telemetry_json
  binding: stm_event
  request:
    send: "get_info"
    response_title: "get_info"
    every_n_ticks: 20
    stm_format: "sys: cpu {0}, {1}%, ram {2}, bat {3}"
```

The driver sends `request.send` every `every_n_ticks` ticks, then routes any reply with `title == response_title` through `stm_format` (positional `{0}, {1}, ...` placeholders against the reply's `data` array). The result lands in STM as a system event.

## `effectors[]`

Effectors are independent state machines. The framework generates one `set_<id>` LLM tool per effector.

### `kind: continuous_state`

```yaml
- id: drive
  kind: continuous_state
  states: [idle, forward, backward, turn_left, turn_right]
  semantics:
    idle: "tracks stopped"
    forward: "both tracks +speed (translate forward)"
    turn_left: "pivot left in place"
  commands:
    idle: ["DS", "TS"]             # array = send each in order
    forward: "forward"
    backward: "backward"
    turn_left: "left"
    turn_right: "right"
```

Rules:

- The first state must be `idle`.
- Every state must have an entry in `commands`. A `string` value sends one wire frame; an array sends each element in order (used here because the Adeept needs both `DS`+`TS` to fully halt).
- `semantics` is optional; entries are surfaced into the model's tool description and the auto-generated LTM table.

### Optional `position:` block (client-side dead-reckoning)

```yaml
- id: arm
  kind: continuous_state
  states: [idle, up, down]
  commands: { idle: armStop, up: armUp, down: armDown }
  position:
    tracked: true
    init_angle: 90
    min_angle: 0
    max_angle: 180
    rate_deg_per_sec: 22.222       # 2 / 0.09 from RPIservo.py
    direction:
      up: -1                       # 'up' decreases angle toward 0°
      down: 1                      # 'down' increases angle toward 180°
```

| Field             | Required | Notes                                                                                |
| ----------------- | -------- | ------------------------------------------------------------------------------------ |
| `tracked`         | yes (true) | Enables the position model                                                         |
| `init_angle`      | yes      | Angle on boot / after `home_servos`                                                  |
| `min_angle`       | yes      | Hard lower limit (servo auto-stops at the wire level)                                |
| `max_angle`       | yes      | Hard upper limit                                                                     |
| `rate_deg_per_sec`| yes      | Approximate motion rate; framework integrates `direction × rate × elapsed`           |
| `direction[state]`| yes      | `+1` (state increases angle) or `-1` (state decreases angle), per non-idle state     |

The framework computes `at_min`, `at_max`, and `blocked_states` from this and injects a one-line `SERVO LIMITS:` hint into the reflex prompt, so the model knows when further motion in that direction is wasted.

## `builtin_tools`

Opt in/out of framework-provided tools.

```yaml
builtin_tools:
  pursue_target:
    enabled: true
    drive_effector: drive          # which effector this tool drives
  home_servos:
    enabled: true
    via: client_side_recenter      # or wire_command (+ wire_command field) or disabled
  stop_all:
    enabled: true
```

- `pursue_target` expects the named drive effector to declare states `forward`, `turn_left`, and `turn_right`. If those are missing, `pursue_target` is silently skipped.
- `home_servos.via`:
  - `client_side_recenter` — recenter every tracked effector by issuing per-axis wiggle states (used by the Adeept because the Pi's `home` command crashes the WS).
  - `wire_command` — send a literal wire string set under `home_servos.wire_command`.
  - `disabled` — tool is not exposed to the model.
- The always-on tools (`report_observation`, `remember`, `request_replan`, `task_complete`) are not configurable; they're part of the framework contract.

## Driver override (escape hatch)

```yaml
driver:
  module: ./driver.ts
  config:
    foo: bar
```

When set, the framework loads `<robotDir>/driver.ts` (which must export `createDriver(manifest, config)`) instead of the BuiltinDriver. No bundled robot uses this; document it as the path for protocols that don't fit the declarative schema (e.g. ROS, gRPC, custom binary).

## Validation

```bash
ROBOT_HOST=10.0.0.205 npm run validate-manifest
```

Prints a one-line summary on success or the validation errors with full YAML paths on failure. Use it as a pre-commit check or in CI.
