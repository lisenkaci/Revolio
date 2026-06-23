# Revolio architecture

Revolio is an embodied-AI agent runtime, not a robot OS. The same Node process can control any robot that meets a few substrate requirements; the robot's hardware is described declaratively in `robots/<name>/manifest.yaml` and loaded at boot.

## Substrate requirements

To run Revolio against a robot you need:

1. **A Pi-class single-board computer (or equivalent)** running a server reachable over WiFi.
2. **A control endpoint**: today, a WebSocket server that accepts text-frame commands and (optionally) emits JSON-shaped replies. (HTTP and others can be added; see `src/transports/`.)
3. **A vision endpoint**: an HTTP MJPEG (`multipart/x-mixed-replace`) stream URL.
4. **One or more "effectors"**: degrees of freedom you can put into a small set of discrete states (e.g. `forward / backward / idle`, `up / down / idle`). Servos with mechanical limits work well; so do tank tracks. Position control is optional — see the manifest's `position:` block to enable client-side dead-reckoning.

The reference robot (Adeept RaspTank Metal) is a tracked tank with a 3-DOF arm, 2-finger gripper, and a 2-DOF camera head, all driven by the stock Adeept Pi server. Its complete description fits in ~200 lines of YAML.

## Two-tier inference

Every robot inherits the same agent design:

```
  ┌────── Reflex tier (2 Hz) ─────────────────────┐
  │ frame ─► downscale ─► Gemini.generateContent  │
  │                       (function calls)        │
  │ ─► validate ─► Executor ─► EffectorBus ─► Driver
  └───────────────────────────────────────────────┘
              (Staggered Inference, stale-rejection)

  ┌────── Planner tier (on demand / 15 s) ────────┐
  │ frame + STM ─► Gemini (code execution on)     │
  │ ─► numbered subtasks + JSON [y,x] targets     │
  │ ─► STM.currentPlan                            │
  └───────────────────────────────────────────────┘
```

- **Reflex** is the only loop that produces motion. Each tick fires a non-streaming `generateContent` with `thinkingBudget=0`; an `AbortController` plus monotonic seq numbers cancel any older inflight call when a newer one arrives, so we always act on the freshest frame.
- **Planner** runs on demand (operator typed `/replan`, model called `request_replan`, or the periodic timer fires). It writes a numbered plan + targets into STM that the reflex tier sees on the next tick.
- **Watchdog** ticks every `watchdog_poll_ms`. If `watchdog_ms` elapses without a successful reflex tick AND any effector is non-idle, every effector is forced to `idle`. This is the only automatic stop.

## Continuous-state effectors

Each effector is a tiny state machine with one state per discrete command (`idle`, `forward`, `up`, `grab`, ...). The agent calls `set_<id>(state)`; the framework only sends a wire command on a real transition. Re-issuing the same state is a free hold, so a long traversal stays smooth across many ticks.

Tracked effectors carry a `position:` block. The framework dead-reckons the angle from boot rate × elapsed time and exposes `at_min`, `at_max`, and `blocked_states` to the prompt as a one-line `SERVO LIMITS:` hint, so the model knows when further motion in a direction is wasted.

## Layered runtime

```
src/
├── core/                      ← robot-agnostic agent runtime
│   ├── agent/                 dispatcher, executor, planner, watchdog, mission, loop
│   ├── effectors/             EffectorBus + PositionTracker (manifest-driven)
│   ├── llm/                   Gemini client, prompt, cache, toolGenerator
│   └── memory/                STM, LTM assembly
├── transports/                websocket (more pluggable)
├── sensors/                   MJPEG stream, telemetry poller, registry
├── manifest/                  schema (Zod), loader, env interpolation
├── driver/                    Driver interface + BuiltinDriver
├── config.ts                  generic env loader (manifest defaults + overrides)
└── index.ts                   boot wiring

robots/
└── <name>/
    ├── manifest.yaml          declarative robot description
    └── ltm.md                 robot-specific LTM (identity, hazards, grasp rules)

prompts/
└── ltm.template.md            generic LTM (continuous-state model, etc.)

docs/
├── ARCHITECTURE.md            this file
├── MANIFEST.md                full schema reference
└── ADD_A_ROBOT.md             walkthrough for a new robot
```

## Boot order

```
1. read ROBOT env var
2. load + validate manifest:    robots/<name>/manifest.yaml
3. compute Config:              manifest.defaults overlaid with env vars
4. assemble LTM:                prompts/ltm.template.md + robots/<name>/ltm.md
                                with {{AUTO_EFFECTORS_TABLE}} / {{AUTO_SERVO_LIMITS}}
                                expanded from the manifest
5. instantiate Driver:          BuiltinDriver from manifest.transport
6. transport.connect():         handshake + init commands
7. start image_stream sensors   (waitForFirstFrame)
8. generate tool catalog:       set_<id> + builtins
9. push LTM + tools to Gemini   (server-side context cache)
10. wire EffectorBus, Watchdog, Executor, Dispatcher, Planner
11. operator REPL prompts for the first mission
12. heartbeat loop starts ticking the dispatcher and the driver
```

## Lifecycle events

The driver emits four events the agent core wires to the dispatcher and STM:

- `ready` — first successful handshake
- `disconnected(downtimeMs, reason)` — the agent aborts inflight LLM calls
- `reconnected(downtimeMs)` — the agent issues `bus.idleAll()` and marks every tracked position estimate as best-effort until the next `home_servos`
- `stm_event(text)` — opaque text from a sensor (e.g. telemetry) that gets appended to STM as a system event

## Where robot specifics live

| Concern                        | Where                                          |
| ------------------------------ | ---------------------------------------------- |
| What sensors exist             | `manifest.sensors[]`                           |
| What effectors exist           | `manifest.effectors[]`                         |
| Wire protocol                  | `manifest.transport` (+ `src/transports/*`)    |
| State -> wire mapping          | `manifest.effectors[*].commands`               |
| Mechanical limits / rate       | `manifest.effectors[*].position`               |
| Auth handshake / init commands | `manifest.transport.handshake / init`          |
| Identity, hazards, grasp rules | `robots/<name>/ltm.md`                         |
| Effector tables in LTM         | auto-generated from manifest                   |

Anything that fits in YAML stays in YAML. The `BuiltinDriver` covers every robot expressible with the schema; the `manifest.driver.module` field is an escape hatch for robots that need bespoke TS code.
