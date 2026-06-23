/**
 * CLI: print the assembled LTM for a robot. Useful for quickly seeing what
 * the model receives at boot.
 *
 *   ROBOT_HOST=10.0.0.205 npm run print-ltm [-- <robot-name>]
 */
import { loadManifest } from "../src/manifest/loader.js";
import { assembleLTM } from "../src/core/memory/ltm.js";

async function main(): Promise<void> {
  const robotName =
    process.argv[2] ?? process.env.ROBOT ?? "adeept-rasptank-metal";
  const { manifest, robotDir } = await loadManifest(robotName);
  const ltm = await assembleLTM(manifest, { robotDir });
  process.stdout.write(ltm);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
