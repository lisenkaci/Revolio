/**
 * Load a robot manifest from disk.
 *
 *   <repo>/robots/<robot>/manifest.yaml -> validated typed `Manifest` object
 *
 * Pipeline:
 *   1. read YAML into a JS tree
 *   2. interpolate `${VAR}` and `${VAR:-default}` against process.env
 *   3. Zod-validate against `ManifestSchema`
 *
 * Failures throw a single error with a friendly message naming the offending
 * field and the YAML file.
 */
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load as parseYaml } from "js-yaml";
import { ZodError } from "zod";
import { ManifestSchema, type Manifest } from "./schema.js";
import { interpolateTree, InterpolationError } from "./interpolate.js";

const here = dirname(fileURLToPath(import.meta.url));
/** repo root: 2 levels up from src/manifest/. */
const REPO_ROOT = resolve(here, "..", "..");

export interface LoadedManifest {
  /** Validated, env-interpolated manifest. */
  manifest: Manifest;
  /** Robot directory (`robots/<name>/`). */
  robotDir: string;
  /** Source YAML path, useful for error messages. */
  manifestPath: string;
}

export class ManifestLoadError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "ManifestLoadError";
  }
}

export function robotDirFor(robotName: string): string {
  return resolve(REPO_ROOT, "robots", robotName);
}

export async function loadManifest(
  robotName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedManifest> {
  const robotDir = robotDirFor(robotName);
  const manifestPath = resolve(robotDir, "manifest.yaml");

  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (err) {
    throw new ManifestLoadError(
      `Could not read robot manifest at ${manifestPath}: ${(err as Error).message}`,
      err,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new ManifestLoadError(
      `Failed to parse YAML at ${manifestPath}: ${(err as Error).message}`,
      err,
    );
  }

  let interpolated: unknown;
  try {
    interpolated = interpolateTree(parsed, env);
  } catch (err) {
    if (err instanceof InterpolationError) {
      throw new ManifestLoadError(
        `Manifest ${manifestPath}: ${err.message}`,
        err,
      );
    }
    throw err;
  }

  let manifest: Manifest;
  try {
    manifest = ManifestSchema.parse(interpolated);
  } catch (err) {
    if (err instanceof ZodError) {
      const lines = err.issues.map(
        (i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`,
      );
      throw new ManifestLoadError(
        `Manifest ${manifestPath} failed validation:\n${lines.join("\n")}`,
        err,
      );
    }
    throw err;
  }

  return { manifest, robotDir, manifestPath };
}
