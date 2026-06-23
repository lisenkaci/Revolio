# Adding a robot

This guide walks through adding a hypothetical second robot — a small differential-drive rover with a 1-DOF arm, no gripper, and a fixed (non-pannable) camera. Pretend it runs a Python WebSocket server at `ws://<ip>:9000` that takes plain-text commands and replies with JSON-shaped frames.

## 0. Substrate check

Before writing any YAML, confirm:

- ✅ Pi-class SBC with WiFi
- ✅ A WebSocket (or HTTP) endpoint that takes text-frame motion commands
- ✅ A tagged-string MJPEG stream URL for vision
- ✅ Effectors that fit a small set of discrete states (`forward / idle`, `up / down / idle`, ...)

If any of these are missing you will need a custom `driver.ts` (escape hatch); see [`docs/MANIFEST.md`](MANIFEST.md#driver-override-escape-hatch).

## 1. Create the robot directory

```bash
mkdir -p robots/my-rover
touch robots/my-rover/manifest.yaml
touch robots/my-rover/ltm.md
```

## 2. Author `manifest.yaml`

Start from [`robots/adeept-rasptank-metal/manifest.yaml`](../robots/adeept-rasptank-metal/manifest.yaml) and trim. The minimum legal manifest looks like this:

```yaml
identity:
  name: my-rover
  display_name: "My Rover"
  description: "Differential-drive rover, 1-DOF arm, fixed camera."

transport:
  type: websocket
  url: "ws://${ROBOT_HOST}:${ROBOT_WS_PORT:-9000}"
  reply_format: json_with_title
  # No handshake / init needed; the server doesn't auth.

defaults:
  tick_ms: 500
  watchdog_ms: 3000
  planner_interval_ms: 15000

sensors:
  - id: front_camera
    kind: image_stream
    binding: reflex_vision
    transport:
      type: mjpeg_http
      url: "http://${ROBOT_HOST}:${ROBOT_HTTP_PORT:-8080}/stream.mjpg"

effectors:
  - id: drive
    kind: continuous_state
    states: [idle, forward, backward, turn_left, turn_right]
    semantics:
      forward: "both wheels forward"
      turn_left: "pivot left"
    commands:
      idle: "stop"
      forward: "fwd"
      backward: "rev"
      turn_left: "left"
      turn_right: "right"

  - id: arm
    kind: continuous_state
    states: [idle, up, down]
    commands:
      idle: "arm_stop"
      up: "arm_up"
      down: "arm_down"
    position:
      tracked: true
      init_angle: 0
      min_angle: 0
      max_angle: 90
      rate_deg_per_sec: 30
      direction:
        up: 1
        down: -1

builtin_tools:
  pursue_target:
    enabled: true
    drive_effector: drive
  home_servos:
    enabled: false   # no servos that need recentering on this robot
  stop_all:
    enabled: true
```

Validate it:

```bash
ROBOT_HOST=192.168.1.50 ROBOT=my-rover npm run validate-manifest
```

The script prints any path where the manifest is malformed.

## 3. Author `ltm.md`

Mirror [`robots/adeept-rasptank-metal/ltm.md`](../robots/adeept-rasptank-metal/ltm.md). Use the auto-blocks for tables; hand-write everything else.

```markdown
# My Rover — Robot LTM

## Identity

You inhabit **My Rover**: a small differential-drive rover with a 1-DOF arm and a fixed forward-facing monocular camera.

## Body — effectors

{{AUTO_EFFECTORS_TABLE}}

Hardware notes:

- **Drive base**: differential drive, 2 wheels, no encoders.
- **Arm**: single shoulder joint. The hand has no gripper — you can poke things, not pick them up.

## Servo ranges

{{AUTO_SERVO_LIMITS}}

## Hard constraints

- Never drive forward into a wall — stop and pivot if obstacles fill the lower half of the frame.
- The arm is fragile; don't push at full speed against the lower limit for more than a few seconds.

## Approach

This rover cannot pick things up. Use `pursue_target` to position yourself near an object, but never call `set_arm(down)` on top of the object — it will collide.
```

Boot in dry-run to confirm assembly:

```bash
ROBOT_HOST=192.168.1.50 ROBOT=my-rover npm run print-ltm
```

The `{{AUTO_*}}` markers should be replaced with manifest-derived tables.

## 4. Run it

```bash
ROBOT=my-rover npm start
```

The framework loads `robots/my-rover/`, generates `set_drive`, `set_arm`, plus the always-on tools, and runs the same agent loop you use for the Adeept.

## 5. Iterate

Common things to tune in the manifest as you watch the agent run:

- **Effector descriptions**: `semantics` strings appear in the tool description Gemini sees. Tighter wording = fewer wasted ticks.
- **Position rates**: if the agent thinks an arm is at-limit before it actually is (or vice versa), raise/lower `rate_deg_per_sec` to match observed motion. The framework's at-limit hint is only useful when the rate is roughly right.
- **`pursue_target` boundary**: if the agent runs over targets, edit your `ltm.md` to add grasp-phase guidance with the `y ≥ 700` threshold (see the Adeept LTM for the pattern).
- **Telemetry sensor**: if your server can report battery / temp, add a `telemetry_json` sensor and a `stm_format` so the agent sees it.

## When you need a custom driver

If your robot needs:

- A non-string protocol (binary frames, gRPC, ROS topics)
- State machines beyond `continuous_state`
- Sensor types beyond MJPEG / JSON telemetry

…then add `manifest.driver.module: ./driver.ts` and implement the `Driver` interface from [`src/driver/types.ts`](../src/driver/types.ts). The agent core is unchanged; you only override the wire layer.
