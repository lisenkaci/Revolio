# Adeept RaspTank Metal — robot module

This is Revolio's reference robot. It's the most thoroughly exercised manifest in the repo and is meant to double as an example when you author your own.

## Hardware

- Tank-style tracks, 2 drive motors
- 3-DOF arm: shoulder, wrist, 2-finger gripper
- 2-DOF camera head: pan + tilt
- One forward-facing monocular RGB camera (640×480)
- ~1 kg, runs from a Pi over WiFi

## Pi setup (stock Adeept)

The stock Adeept `Adeept_RaspTank_Metal` server already provides everything the framework expects:

- `ws://<host>:8888` — text-frame command channel, auth `admin:123456`
- `http://<host>:5000/video_feed` — MJPEG stream

No modifications to the Pi are required. The framework handles the Pi-side `home` bug client-side (see top-level README and `manifest.yaml` notes).

## Files

- [`manifest.yaml`](manifest.yaml) — declarative robot description (transport, sensors, effectors, position model, builtin tool config). ~200 lines.
- [`ltm.md`](ltm.md) — robot-specific long-term memory (identity, hazards, grasp-approach rules). Uses `{{AUTO_EFFECTORS_TABLE}}` and `{{AUTO_SERVO_LIMITS}}` markers; the framework expands them at boot from the manifest.

## Running

From the repo root:

```bash
ROBOT=adeept-rasptank-metal npm start          # default ROBOT, can be omitted
ROBOT=adeept-rasptank-metal npm start -- --dry-run
```

Required env vars:

- `GEMINI_API_KEY`
- `ROBOT_HOST` — the Pi's IP/hostname

Optional overrides (defaults in `manifest.yaml`):

- `ROBOT_WS_PORT` (default 8888)
- `ROBOT_HTTP_PORT` (default 5000)
- `DEFAULT_DRIVE_SPEED` (default 30)
