# Revolio

[![CI](https://github.com/lisenkaci/Revolio/actions/workflows/ci.yml/badge.svg)](https://github.com/lisenkaci/Revolio/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](package.json)

> Open-source embodied-AI agent runtime for any Pi-class robot, driven by **Gemini Robotics-ER 1.6**.
> **Describe your robot in YAML. Run one Node process. Watch it act.**

Revolio is robot-agnostic: the agent loop, two-tier inference, continuous-state motion, watchdog, memory model, and tool generation are all framework code in `src/core/`. Robot-specific knowledge — what sensors exist, what effectors exist, how to talk to the hardware — lives entirely in `robots/<name>/`. The bundled reference robot is the **Adeept RaspTank Metal**, expressed entirely declaratively in ~200 lines of YAML.

> If you have a robot with a Pi, WiFi, a WebSocket server, and an MJPEG camera, this README will walk you through getting it running with Revolio without modifying the framework code.

---

## Table of contents

1. [Will my robot work?](#1-will-my-robot-work)
2. [Quickstart with the reference robot](#2-quickstart-with-the-reference-robot)
3. [How it works (10-minute mental model)](#3-how-it-works-10-minute-mental-model)
4. [Adding your own robot — the full walkthrough](#4-adding-your-own-robot--the-full-walkthrough)
5. [Tuning, debugging, and watching logs](#5-tuning-debugging-and-watching-logs)
6. [Troubleshooting](#6-troubleshooting)
7. [Project layout](#7-project-layout)
8. [Reference docs](#8-reference-docs)

---

## 1. Will my robot work?

You need:

| Requirement                | What it means                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Pi-class SBC on WiFi**   | Or any computer reachable from your laptop. Revolio runs on your laptop; the robot runs the server.        |
| **Control endpoint**       | A WebSocket server that accepts text-frame commands (e.g. `forward`, `armUp`, `LRstop`).                   |
| **Vision endpoint**        | An HTTP MJPEG (`multipart/x-mixed-replace`) stream URL.                                                    |
| **Discrete-state effectors** | Each motor/servo can be put into a small set of states like `idle / forward / backward / turn_left / turn_right` or `idle / up / down`. |

If your robot meets all four, you can be running in under an hour by writing one YAML file and one markdown file.

If your robot needs binary protocols, ROS topics, gRPC, or state machines beyond simple `continuous_state`, you write a custom `driver.ts` (escape hatch); the agent core is unchanged. See [`docs/MANIFEST.md`](docs/MANIFEST.md#driver-override-escape-hatch).

---

## 2. Quickstart with the reference robot

This validates that everything works end-to-end before you invest in your own robot's manifest.

### 2.1 Prerequisites

- Node 20+ (tested on 22)
- A Google AI Studio API key for Gemini ([get one here](https://aistudio.google.com/app/apikey))
- Optional: an actual Adeept RaspTank Metal on your LAN (if not, you can dry-run)

### 2.2 Install

```bash
git clone <this repo>
cd Revolio
cp .env.example .env
# edit .env: at minimum set GEMINI_API_KEY
# if you have an Adeept on your LAN, also set ROBOT_HOST to its IP
npm install
```

### 2.3 Verify the manifest

```bash
ROBOT_HOST=10.0.0.205 npm run validate-manifest
```

You should see:

```
OK robots/adeept-rasptank-metal/manifest.yaml
  identity: adeept-rasptank-metal
  transport: websocket
  sensors: front_camera, telemetry
  effectors: drive, arm, wrist, pan, tilt, claw
  position-tracked: arm, wrist, pan, tilt, claw
```

### 2.4 (Optional) Inspect the assembled LTM

```bash
ROBOT_HOST=10.0.0.205 npm run print-ltm
```

This is the long-term memory string Gemini will see. Confirms the `{{AUTO_EFFECTORS_TABLE}}` and `{{AUTO_SERVO_LIMITS}}` markers expanded correctly.

### 2.5 Boot

```bash
# Real Adeept hardware:
npm start

# No hardware (boots, opens Gemini, validates everything, but never sends wire frames):
npm start -- --dry-run
```

You'll see `Mission > ` once boot finishes. Type a goal and press Enter:

```
Mission > look around the room and tell me what you see
```

### 2.6 REPL commands

While the agent is running, type any of:

| Input              | Effect                                                            |
| ------------------ | ----------------------------------------------------------------- |
| `<free-form text>` | Sets a new mission (also triggers a replan).                      |
| `/replan [reason]` | Run the planner now.                                              |
| `/clear`           | Wipe short-term memory.                                           |
| `/quit`            | Graceful shutdown — idles every effector, closes transport.       |
| `Ctrl-C`           | Same as `/quit`.                                                  |

---

## 3. How it works (10-minute mental model)

### 3.1 Two tiers

```
  ┌────── Reflex tier (every 500 ms) ─────────────┐
  │ frame ─► downscale ─► Gemini.generateContent  │
  │           (function calls, thinkingBudget=0)  │
  │ ─► validate ─► Executor ─► EffectorBus ─► Driver
  └───────────────────────────────────────────────┘
              (stale-rejection via AbortController)

  ┌────── Planner tier (on demand / 15 s) ────────┐
  │ frame + STM ─► Gemini (code execution on)     │
  │ ─► numbered subtasks + JSON [y,x] targets     │
  │ ─► STM.currentPlan                            │
  └───────────────────────────────────────────────┘

  ┌────── Watchdog (continuous) ──────────────────┐
  │ if no successful tick in `watchdog_ms`        │
  │ AND any effector is non-idle:                 │
  │ force-idle every effector.                    │
  └───────────────────────────────────────────────┘
```

### 3.2 Continuous-state effectors

Every effector is a tiny state machine: `idle` plus directional states. The model calls `set_<id>(state)` and the effector stays in that state across reflex ticks. Re-issuing the same state next tick is a free hold (no stop-and-restart on the wire).

A long forward traversal looks like five ticks of `set_drive(forward)` followed by one `set_drive(idle)`. A pivot to a new heading is `set_drive(turn_left)`, `set_drive(turn_left)`, ..., `set_drive(forward)`. Each tick is still a fresh decision.

### 3.3 Auto-generated tool catalog

The framework reads `manifest.effectors[]` and emits one `set_<id>(state, next_intent?)` LLM tool per effector, with `state` enumerated over the manifest's declared states. Tool descriptions are built from the manifest's `semantics:` map. Built-in tools (`stop_all`, `home_servos`, `pursue_target`, `report_observation`, `remember`, `request_replan`, `task_complete`) are added by `manifest.builtin_tools` configuration.

This is why most robots need zero TypeScript code: the manifest *is* the tool definition.

### 3.4 Position dead-reckoning

For each effector with a `position:` block, the framework integrates `direction × rate × elapsed_time` to estimate the angle. When the estimate hits `min_angle` or `max_angle`, the dispatcher injects a one-line `SERVO LIMITS:` hint into the reflex prompt:

```
SERVO LIMITS: arm at MIN ~0° (cannot 'up'); claw at MIN ~85° (cannot 'grab')
```

The model sees this every tick and stops wasting commands on already-stalled axes. After a transport reconnect the estimate flips to "best-effort" until the next `home_servos`.

Full architecture writeup: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## 4. Adding your own robot — the full walkthrough

We'll build a manifest for a hypothetical robot called `my-rover`: a differential-drive rover with a 1-DOF arm, no gripper, fixed camera, running a stock Python WebSocket server at `ws://<ip>:9000` and serving MJPEG at `http://<ip>:8080/stream.mjpg`.

You'll do this for your own robot — substitute your hostnames, ports, and command names.

### 4.1 Inventory your robot

Before writing YAML, answer these questions on paper:

1. **What's the WebSocket URL and port?** `ws://<ip>:9000`
2. **Is there an auth handshake?** If yes, what's the exchange? (e.g. send `password`, expect `accepted`)
3. **What's the MJPEG URL?** `http://<ip>:8080/stream.mjpg`
4. **What text command(s) does the server speak?** List every wire string you'll need. For each motor/servo, you need at least:
   - the *start moving* command(s) (one per direction)
   - the *stop* command
5. **For each servo, what's the angle range and approximate motion rate (deg/sec)?** Probe by issuing `armUp` for 1 second and seeing how far it moves. You only need rough numbers — the dead-reckoning estimate is a hint, not ground truth.
6. **Any platform-specific quirks?** (e.g. server crashes on a certain command, two stop commands needed for a two-channel motor, ...)

### 4.2 Create the robot directory

```bash
mkdir -p robots/my-rover
```

You'll create two files: `manifest.yaml` (declarative description) and `ltm.md` (identity + hazards + behavioral rules).

### 4.3 Author `robots/my-rover/manifest.yaml`

A minimal but complete manifest. **Read all the comments — they explain every decision.**

```yaml
# =============================================================================
# robots/my-rover/manifest.yaml
# =============================================================================

identity:
  name: my-rover
  display_name: "My Rover"
  description: "Differential-drive rover, 1-DOF arm, fixed monocular camera."

# -----------------------------------------------------------------------------
# Wire transport: how the framework talks to the robot.
# -----------------------------------------------------------------------------
transport:
  type: websocket
  url: "ws://${ROBOT_HOST}:${ROBOT_WS_PORT:-9000}"
  reply_format: json_with_title    # or "raw_lines" if your server replies in plain text

  # Optional: handshake sequence (omitted for servers without auth).
  # Each step sends a string then waits for a regex match in the reply.
  # handshake:
  #   - send: "password"
  #     wait_for_regex: "^accepted"
  #     timeout_ms: 3000

  # Optional: one-shots run after the (optional) handshake completes.
  # Used here to set the drive speed at boot.
  # init:
  #   - "set_speed 30"

# -----------------------------------------------------------------------------
# Framework tunables. Every value is overridable via env var (uppercased name).
# -----------------------------------------------------------------------------
defaults:
  tick_ms: 500                  # reflex cadence
  watchdog_ms: 3000             # force-idle if no tick completes within
  planner_interval_ms: 15000    # 0 disables periodic re-plan
  default_drive_speed: 30       # available as ${DEFAULT_DRIVE_SPEED} in YAML

# -----------------------------------------------------------------------------
# Sensors: data flowing FROM the robot TO the agent.
# -----------------------------------------------------------------------------
sensors:
  # The reflex tier needs exactly one image_stream sensor with binding=reflex_vision.
  - id: front_camera
    kind: image_stream
    binding: reflex_vision
    transport:
      type: mjpeg_http
      url: "http://${ROBOT_HOST}:${ROBOT_HTTP_PORT:-8080}/stream.mjpg"
    options:
      max_edge_px: 512          # downscale before sending to Gemini
      jpeg_quality: 80

  # Optional: telemetry the framework polls and dumps into STM.
  # The Adeept exposes battery/cpu/ram via the "get_info" command; if your
  # robot has anything similar, add it here. Otherwise omit this block.
  # - id: telemetry
  #   kind: telemetry_json
  #   binding: stm_event
  #   request:
  #     send: "get_info"
  #     response_title: "get_info"
  #     every_n_ticks: 20
  #     stm_format: "sys: cpu {0}, ram {1}, bat {2}"

# -----------------------------------------------------------------------------
# Effectors: actions flowing FROM the agent TO the robot.
#
# Naming convention: the first state must be `idle`. The framework will
# generate a `set_<id>(state, next_intent?)` LLM tool for each effector,
# enumerated over the declared states.
#
# `commands` is the wire string (or array) sent on each transition. Use an
# array when stopping requires multiple commands (e.g. the Adeept's
# drive base needs both DS+TS to fully halt).
# -----------------------------------------------------------------------------
effectors:
  # ---- Drive base (differential drive) -----------------------------------
  - id: drive
    kind: continuous_state
    states: [idle, forward, backward, turn_left, turn_right]
    semantics:
      idle: "wheels stopped"
      forward: "both wheels forward"
      backward: "both wheels backward"
      turn_left: "pivot left in place"
      turn_right: "pivot right in place"
    commands:
      idle: "stop"
      forward: "fwd"
      backward: "rev"
      turn_left: "left"
      turn_right: "right"

  # ---- Arm (single shoulder joint) ---------------------------------------
  - id: arm
    kind: continuous_state
    states: [idle, up, down]
    semantics:
      up: "raise the arm"
      down: "lower the arm"
    commands:
      idle: "arm_stop"
      up: "arm_up"
      down: "arm_down"
    # Position dead-reckoning. Optional, but greatly improves agent quality
    # because the model knows when it's already at the limit. Approximate
    # rate is fine; 30 deg/sec means a full sweep takes ~3 seconds.
    position:
      tracked: true
      init_angle: 0          # position on boot / after home_servos
      min_angle: 0
      max_angle: 90
      rate_deg_per_sec: 30
      direction:
        up: 1                # `up` increases angle toward 90°
        down: -1             # `down` decreases angle toward 0°

# -----------------------------------------------------------------------------
# Built-in tools.
# -----------------------------------------------------------------------------
builtin_tools:
  pursue_target:
    enabled: true
    drive_effector: drive          # which effector this tool drives
    # The tool expects this effector to declare states `forward`, `turn_left`,
    # and `turn_right`. The framework picks one based on target [y,x].

  home_servos:
    # This rover has only one servo and the server's arm_stop+arm_down
    # combo can recenter it. Use client_side_recenter to dead-reckon
    # back to init_angle via wiggle states; the framework figures out
    # the timing from your `position` block.
    enabled: true
    via: client_side_recenter

    # Alternative if your server has a working "home all servos" command:
    # via: wire_command
    # wire_command: "home_all"

    # Or disable entirely:
    # enabled: false
    # via: disabled

  stop_all:
    enabled: true
```

**Key authoring tips:**

- **Multi-command stops.** If your stop requires more than one wire frame, use a YAML array: `idle: ["DS", "TS"]`. The framework sends them in order.
- **`semantics` is read by Gemini.** It becomes part of the tool description. Tighter wording = fewer wasted ticks.
- **Direction signs encode physical reality.** `direction: { up: 1, down: -1 }` means the wire command `arm_up` increases the angle. Get this right or the at-limit hint will be wrong.
- **`position` is optional.** Skip it for unbounded effectors like a tank base, or any effector you don't care to track. Servos with hard limits benefit most.
- **Defaults are inherited.** Anything you don't put in `defaults:` falls back to the framework default (see [`docs/MANIFEST.md`](docs/MANIFEST.md#defaults) for the full table).

### 4.4 Author `robots/my-rover/ltm.md`

This is the robot-specific long-term memory. The framework concatenates it with `prompts/ltm.template.md` (which contains the generic continuous-state model, replan rule, etc.) and expands `{{AUTO_EFFECTORS_TABLE}}` and `{{AUTO_SERVO_LIMITS}}` from the manifest.

```markdown
# My Rover — Robot LTM

## Identity

You inhabit **My Rover**: a small differential-drive rover with a 1-DOF arm
and a fixed forward-facing monocular RGB camera.

## Body — effectors

{{AUTO_EFFECTORS_TABLE}}

Hardware notes:

- **Drive base**: differential drive, 2 wheels, no encoders or IMU. You
  cannot measure distance or angle exactly.
- **Arm**: a single shoulder joint. The hand has no gripper — you can
  poke things, not pick them up.
- No depth sensor. All spatial reasoning comes from the single RGB image.

## Servo ranges

{{AUTO_SERVO_LIMITS}}

After `home_servos` (or `task_complete`), every tracked servo is reset to
its init angle and known accurate.

## Hard constraints

- Never drive forward into obstacles that fill the lower half of the frame.
- The arm is not strong; do not drive the arm down onto an object — it will
  collide rather than push it.
- If the floor in front of you appears to drop or you see a table edge,
  immediately `set_drive(idle)` and `report_observation`.

## Behavioral rules

This rover cannot pick things up. Use `pursue_target` to position yourself
near an object of interest, then use `report_observation` to log what you
see. Do not call `set_arm(down)` on top of an object — there is no claw to
grasp it; you'll just push it.
```

**Authoring tips for `ltm.md`:**

- **Keep `{{AUTO_*}}` markers.** They auto-update if you change the manifest.
- **Put physics-and-shape rules here**, not in the framework. "Don't drive over the sock" goes in `ltm.md`. "Continuous state semantics" stays in `prompts/ltm.template.md`.
- **Be terse.** Every word is an LLM token. Most robots fit in 30-60 lines.

### 4.5 Validate

```bash
ROBOT_HOST=192.168.1.50 ROBOT=my-rover npm run validate-manifest
ROBOT_HOST=192.168.1.50 ROBOT=my-rover npm run print-ltm
```

The first prints a one-line summary on success or the validation errors with full YAML paths on failure.

The second prints the assembled LTM string. Sanity-check that the auto-generated tables look right.

### 4.6 Set env vars

In `.env`:

```bash
GEMINI_API_KEY=AIzaSy...
ROBOT=my-rover
ROBOT_HOST=192.168.1.50
ROBOT_WS_PORT=9000
ROBOT_HTTP_PORT=8080
```

### 4.7 Boot

```bash
npm start -- --dry-run    # validate the pipeline first
npm start                 # then for real
```

If the boot logs end with `[boot] reflex loop started`, you're done. Type a mission at `Mission > ` and watch the agent.

---

## 5. Tuning, debugging, and watching logs

### 5.1 What to watch in the logs

```
[boot] Revolio starting                  → manifest loaded, runtime config built
[boot] first frame received              → MJPEG sensor handle live
[cache] LTM context cache created        → Gemini cached our LTM + tool catalog
[boot] reflex loop started               → ticks now firing every tick_ms
[effectors] transition  id: drive, from: idle, to: forward
                                         → real wire command sent
[effectors] hold        id: drive        → continuous hold (no wire command)
[do] set                effector: drive, state: forward
                                         → executor dispatched a `set_<id>`
[dispatcher] stale; drop                 → an older tick's response arrived
                                           after a newer one already won
[watchdog] tick stale; idling all effectors
                                         → safety triggered (rare in healthy ops)
```

Set `LOG_LEVEL=debug` for `[effectors] hold` lines (continuous-state holds), or `LOG_LEVEL=trace` to see every dispatcher and bus internal step.

### 5.2 Tuning rates and limits

If the agent thinks an arm is at-limit before it actually is, your `rate_deg_per_sec` is too high. Lower it.

If the agent runs an effector past its real limit and never sees a `SERVO LIMITS:` hint, your `rate_deg_per_sec` is too low or your `direction:` signs are reversed.

The Adeept's rate is `2 / 0.09 ≈ 22.2 deg/sec` (servo speed 2, framework loop delay 0.09 s). Yours will be different; probe empirically.

### 5.3 Tuning the watchdog

```bash
WATCHDOG_MS=3000        # default; force-idle if no tick completes within this
STAGGER_BUDGET_MS=2500  # default; abort an LLM call older than this
```

If your network or LLM is slow, raise `WATCHDOG_MS` first, then `STAGGER_BUDGET_MS`. If they're fast, lower both for tighter safety.

### 5.4 Tuning the planner cadence

```bash
PLANNER_INTERVAL_MS=15000   # default; 0 disables periodic replan
```

The planner is expensive (3-8 s, code execution enabled). Long missions benefit from periodic replans; short ones don't.

### 5.5 Reducing token spend

- `FRAME_MAX_EDGE=384` (default 512) — smaller frames, fewer tokens.
- Trim your `ltm.md` — every word counts.
- Set `PLANNER_INTERVAL_MS=0` to disable periodic replans; the model can still call `request_replan` itself.
- Server-side context caching is on by default; if your `ltm.md` is unstable across boots you'll get cache misses. Make it stable.

---

## 6. Troubleshooting

### "Required env var ${ROBOT_HOST} is not set"

Set `ROBOT_HOST` in `.env` (or export it). The manifest references it via `${ROBOT_HOST}`.

### Boot hangs at "first frame received"

Your MJPEG URL is wrong, or the camera server isn't running. Test independently:

```bash
curl -I http://<your-host>:<your-port>/<your-path>
```

You want `Content-Type: multipart/x-mixed-replace; boundary=<something>`. If you get JPEG or HTML, your URL is wrong. If you get a connection error, the server isn't running.

### WebSocket handshake times out

Check the manifest's `transport.handshake[].wait_for_regex` matches what your server actually replies. Test independently:

```bash
npx -y wscat -c ws://<your-host>:<your-port>
> <your auth string>
< <reply from server>
```

If the server's reply doesn't match your regex, fix the regex.

### The agent does nothing (no tool calls)

Check the dispatcher logs. If you see `[dispatcher] no function call returned`, Gemini ignored the tool catalog. This usually means:

- Your tool descriptions are confusing (check `semantics:` in the manifest).
- The model genuinely thinks no action is best (in which case set a clearer mission).
- The frame is corrupt — `LOG_LEVEL=debug` and inspect `[mjpeg]` lines.

### "SERVO LIMITS:" appears for an effector that's clearly NOT at the limit

Your `direction:` signs are wrong. Verify by hand: when you send `arm_up`, does the angle increase or decrease? Match the sign.

### The robot keeps overshooting / running over targets

This is a behavioral issue, not a framework bug. Add grasp-phase guidance in `robots/<name>/ltm.md`:

```markdown
## Approach phases

1. **Far phase (`y < 600`)**: use `pursue_target` freely.
2. **Near phase (`600 ≤ y < 700`)**: still pursue but be ready to stop.
3. **Grasp phase (`y ≥ 700`)**: STOP DRIVING. Issue `set_drive(idle)` and
   transition to manipulation tools. Do NOT call `pursue_target` again.
```

### Watchdog fires constantly

Your `WATCHDOG_MS` is shorter than your typical reflex tick latency. Raise it. If reflex ticks are taking >2 seconds, your `STAGGER_BUDGET_MS` is too short or your network to Gemini is slow.

### Disconnect, then on reconnect the agent thinks every servo is at the wrong angle

After a transport reconnect, the framework marks every tracked position as `knownAccurate=false` and the prompt gets a `[estimate may be stale; trust vision over this]` hint. Tell the model to call `home_servos` to resync.

---

## 7. Project layout

```
src/
├── core/                         # robot-agnostic agent runtime
│   ├── agent/                    dispatcher, executor, planner, watchdog, mission, loop
│   ├── effectors/                EffectorBus + PositionTracker (manifest-driven)
│   ├── llm/                      Gemini client, prompt, cache, toolGenerator
│   └── memory/                   STM + LTM assembly
├── transports/                   websocket (handshake, init, reconnect)
├── sensors/                      mjpegStream, registry (image_stream + telemetry_json)
├── manifest/                     Zod schema, YAML loader, env interpolation
├── driver/                       Driver interface + BuiltinDriver
├── config.ts                     manifest defaults + env overrides
└── index.ts                      boot wiring

robots/
└── adeept-rasptank-metal/        the reference robot
    ├── manifest.yaml             ~200 lines, fully declarative
    ├── ltm.md                    identity + hazards + grasp rules
    └── README.md                 robot-specific notes

prompts/
└── ltm.template.md               generic LTM (continuous-state, replan rule, etc.)

docs/
├── ARCHITECTURE.md               framework overview
├── MANIFEST.md                   full manifest schema reference
└── ADD_A_ROBOT.md                walkthrough for a new robot
```

---

## 8. Reference docs

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — full framework writeup, tier diagram, lifecycle.
- [`docs/MANIFEST.md`](docs/MANIFEST.md) — every field in the manifest schema with examples.
- [`docs/ADD_A_ROBOT.md`](docs/ADD_A_ROBOT.md) — same walkthrough as Section 4 above with extra commentary on tuning.
- [`robots/adeept-rasptank-metal/manifest.yaml`](robots/adeept-rasptank-metal/manifest.yaml) — the canonical worked example. Copy it as a starting point for any tracked-base + arm robot.

---

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Lisen Kaci.

> **Note:** The bundled Adeept RaspTank Metal kit materials (tutorials, datasheets,
> firmware, and the stock Pi server code) are the property of their respective
> owners and are **not** covered by this license. They are not redistributed with
> this repository.
