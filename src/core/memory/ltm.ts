/**
 * Long-term memory assembly.
 *
 *   prompts/ltm.template.md         (generic, framework-level)
 * + robots/<name>/ltm.md            (robot-specific identity / hazards / grasp rules)
 *   with placeholders replaced from the manifest:
 *     {{AUTO_EFFECTORS_TABLE}}      effector list with semantics
 *     {{AUTO_SERVO_LIMITS}}         range table for tracked effectors
 *
 * The result is the single LTM string that gets cached server-side at the
 * start of the Gemini session.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { Manifest, ContinuousStateEffector } from "../../manifest/schema.js";

const here = dirname(fileURLToPath(import.meta.url));
/** Repo root: 3 levels up from src/core/memory/. */
const REPO_ROOT = resolve(here, "..", "..", "..");

export interface LtmAssemblyOpts {
  /** Robot directory containing `ltm.md` (typically `robots/<name>/`). */
  robotDir: string;
  /** Override path to the generic template. Defaults to `prompts/ltm.template.md`. */
  templatePath?: string;
}

/**
 * Read template + robot LTM, expand auto-blocks against the manifest, and
 * concatenate into the final LTM string.
 */
export async function assembleLTM(
  manifest: Manifest,
  opts: LtmAssemblyOpts,
): Promise<string> {
  const templatePath =
    opts.templatePath ?? resolve(REPO_ROOT, "prompts", "ltm.template.md");
  const robotLtmPath = resolve(opts.robotDir, "ltm.md");

  const [template, robotLtm] = await Promise.all([
    readFile(templatePath, "utf8"),
    readFile(robotLtmPath, "utf8"),
  ]);

  const expanded = expandPlaceholders(robotLtm, manifest);
  return `${template.trim()}\n\n---\n\n${expanded.trim()}\n`;
}

/**
 * Replace `{{AUTO_*}}` markers in text with manifest-derived markdown.
 * Unknown markers are left as-is (so robots can introduce their own).
 */
export function expandPlaceholders(text: string, manifest: Manifest): string {
  return text
    .replace(/\{\{AUTO_EFFECTORS_TABLE\}\}/g, () =>
      renderEffectorsTable(manifest),
    )
    .replace(/\{\{AUTO_SERVO_LIMITS\}\}/g, () => renderServoLimitsTable(manifest));
}

function renderEffectorsTable(manifest: Manifest): string {
  const rows: string[] = [
    "| Effector | Tool | States |",
    "| -------- | ---- | ------ |",
  ];
  for (const eff of manifest.effectors) {
    if (eff.kind !== "continuous_state") continue;
    const states = eff.states.map((s) => `\`${s}\``).join(", ");
    rows.push(`| ${eff.id} | \`set_${eff.id}\` | ${states} |`);
  }
  // If any effectors have semantics, append a "details" block for non-trivial states.
  const detail: string[] = [];
  for (const eff of manifest.effectors) {
    if (eff.kind !== "continuous_state") continue;
    if (!eff.semantics) continue;
    const lines: string[] = [];
    for (const s of eff.states) {
      if (s === "idle") continue;
      const sem = eff.semantics[s];
      if (sem) lines.push(`  - \`${s}\`: ${sem}`);
    }
    if (lines.length > 0) detail.push(`- **${eff.id}** —\n${lines.join("\n")}`);
  }
  if (detail.length === 0) return rows.join("\n");
  return `${rows.join("\n")}\n\n${detail.join("\n")}`;
}

function renderServoLimitsTable(manifest: Manifest): string {
  const rows: string[] = [
    "| Effector | Range (°) | Min-side state | Max-side state |",
    "| -------- | --------- | -------------- | -------------- |",
  ];
  let any = false;
  for (const eff of manifest.effectors) {
    if (eff.kind !== "continuous_state") continue;
    if (!eff.position) continue;
    any = true;
    const minState = pickStateForSign(eff, -1);
    const maxState = pickStateForSign(eff, +1);
    rows.push(
      `| ${eff.id} | ${eff.position.min_angle}..${eff.position.max_angle} | ${
        minState ? `\`${minState}\`` : "—"
      } halts here | ${maxState ? `\`${maxState}\`` : "—"} halts here |`,
    );
  }
  if (!any) return "_(no tracked servos)_";
  return rows.join("\n");
}

function pickStateForSign(
  eff: ContinuousStateEffector,
  sign: 1 | -1,
): string | null {
  if (!eff.position) return null;
  for (const [state, dir] of Object.entries(eff.position.direction)) {
    if (dir === sign) return state;
  }
  return null;
}
