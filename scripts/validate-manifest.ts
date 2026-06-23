/**
 * CLI: validate a robot manifest.
 *
 * Usage:  npm run validate-manifest [-- <robot-name>]
 *
 * Defaults to `adeept-rasptank-metal`. Loads robots/<name>/manifest.yaml,
 * runs env interpolation + Zod validation, prints a summary on success or
 * the validation errors on failure. Exits non-zero on failure so CI can
 * gate on it.
 */
import { loadManifest, ManifestLoadError } from "../src/manifest/loader.js";

async function main(): Promise<void> {
  const robotName = process.argv[2] ?? process.env.ROBOT ?? "adeept-rasptank-metal";

  try {
    const { manifest, manifestPath } = await loadManifest(robotName);
    console.log(`OK ${manifestPath}`);
    console.log(`  identity: ${manifest.identity.name}`);
    console.log(`  transport: ${manifest.transport.type}`);
    console.log(`  sensors: ${manifest.sensors.map((s) => s.id).join(", ")}`);
    console.log(`  effectors: ${manifest.effectors.map((e) => e.id).join(", ")}`);
    const tracked = manifest.effectors.filter(
      (e) => e.kind === "continuous_state" && e.position?.tracked,
    );
    console.log(`  position-tracked: ${tracked.map((e) => e.id).join(", ") || "(none)"}`);
    process.exit(0);
  } catch (err) {
    if (err instanceof ManifestLoadError) {
      console.error("FAIL", err.message);
    } else {
      console.error("FAIL (unexpected)", err);
    }
    process.exit(1);
  }
}

void main();
