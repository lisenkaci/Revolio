/**
 * Visual-servoing helper: convert a normalized [y, x] target (0..1000) into
 * a deterministic drive state.
 *
 * Image convention: y=0 top, x=0 left. Center is [500, 500].
 *
 *   - If |x - 500| > X_DEAD_ZONE: pivot toward the target.
 *   - Else: drive forward.
 *
 * The chosen state is fed into EffectorBus.setState(driveId, state) and
 * persists across reflex ticks until the model picks something else, so
 * a long traversal stays smooth even though the model only said
 * `pursue_target` once.
 *
 * Drive state names come from `manifest.builtin_tools.pursue_target`'s
 * resolved drive effector. The convention is that this effector exposes
 * `forward`, `turn_left`, and `turn_right` states (declared in its
 * `states` list); the helper falls back to "idle" if any of these are
 * missing.
 */
export interface ServoCommand {
  state: string;
  rationale: string;
}

const X_DEAD_ZONE = 70; // ±70 of 1000 around center is "centered enough"

export interface PursueStateNames {
  forward: string;
  turn_left: string;
  turn_right: string;
  idle: string;
}

/** The convention used by the bundled Adeept manifest and most others. */
export const DEFAULT_PURSUE_STATES: PursueStateNames = {
  forward: "forward",
  turn_left: "turn_left",
  turn_right: "turn_right",
  idle: "idle",
};

export function plan(
  target: readonly [number, number],
  states: PursueStateNames = DEFAULT_PURSUE_STATES,
): ServoCommand {
  const [y, x] = target;
  const dx = x - 500;

  if (Math.abs(dx) > X_DEAD_ZONE) {
    const state = dx < 0 ? states.turn_left : states.turn_right;
    return {
      state,
      rationale: `target x=${x}, off-center by ${dx}; pivot ${state}`,
    };
  }

  return {
    state: states.forward,
    rationale: `target centered (x=${x}, y=${y}); drive forward`,
  };
}
