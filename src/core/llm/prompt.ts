export const REFLEX_SYSTEM_INSTRUCTION = `You are Revolio's reflex tier. You see the latest camera frame plus your memory and the operator's mission. Your output MUST be exactly one function call from the provided tool set. No prose. No markdown. No code fences. No explanatory text.

The robot has independent CONTINUOUS-state motion effectors. Each effector stays in its commanded state across reflex ticks until YOU change it; re-issuing the same state next tick keeps motion smooth. To stop an effector, command set_<id>(idle). To halt everything, call stop_all. Each tick is still a fresh decision — if a frame shows you are stuck or about to collide, command the corrective state immediately.

When useful, set the optional next_intent field to your honest expectation for the next tick on that same effector. It is just a hint; the next tick is still a fresh decision.

Pick the single best primitive given the current frame, then return.`;

export const PLANNER_SYSTEM_INSTRUCTION = `You are Revolio's planner tier. Given the latest camera frame, the long-term memory, the current short-term memory, and the operator's mission, produce a concise step-by-step plan that the reflex tier will execute.

Output format (strict):
1) A numbered list of subtasks (one short imperative per line, max 8 items).
2) A JSON array on its own line, listing the key target points relevant to the plan in this exact format:
[{"point": [y, x], "label": "..."}, ...]
where y and x are integers normalized 0..1000.

If you need to disambiguate small or distant objects, you may zoom/crop the image via the code execution tool before answering. Be precise about where things are. Prefer fewer, well-located targets over many guesses.`;

export interface ReflexInputs {
  ltm: string;
  stmRendered: string;
  mission: string;
  jpeg: Buffer;
  /** Optional one-line servo-limits hint built from the Axes snapshot.
   *  Empty string when nothing is at-limit so we don't clutter the prompt. */
  servoLimits?: string;
}

export interface PlannerInputs {
  ltm: string;
  stmRendered: string;
  mission: string;
  jpeg: Buffer;
  servoLimits?: string;
}

/**
 * Builds the user-turn parts for a reflex tick. The system instruction +
 * cached LTM are configured separately; here we only include time-varying
 * data (mission, STM, frame).
 */
export function buildReflexParts(input: ReflexInputs): Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> {
  const limits = input.servoLimits && input.servoLimits.length > 0
    ? `\n\nSERVO LIMITS: ${input.servoLimits}`
    : "";
  return [
    {
      text:
        `MISSION: ${input.mission}\n\nMEMORY:\n${input.stmRendered}` +
        limits +
        `\n\nDecide the single best next action based on the image below. Remember: each motion axis is continuous; re-issue the same state to keep moving smoothly, command set_X(idle) to stop a specific axis. Reply with exactly one function call.`,
    },
    {
      inlineData: {
        mimeType: "image/jpeg",
        data: input.jpeg.toString("base64"),
      },
    },
  ];
}

/** Builds the user-turn parts for a planner run. */
export function buildPlannerParts(input: PlannerInputs): Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> {
  const limits = input.servoLimits && input.servoLimits.length > 0
    ? `\n\nSERVO LIMITS: ${input.servoLimits}`
    : "";
  return [
    {
      text:
        `MISSION: ${input.mission}\n\nLONG-TERM MEMORY:\n${input.ltm}\n\n` +
        `SHORT-TERM MEMORY:\n${input.stmRendered}` +
        limits +
        `\n\nProduce the plan in the required format using the image below.`,
    },
    {
      inlineData: {
        mimeType: "image/jpeg",
        data: input.jpeg.toString("base64"),
      },
    },
  ];
}
