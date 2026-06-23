/**
 * Shell-style env interpolation for manifest strings.
 *
 * Supports two forms:
 *   ${VAR}              - replaced with process.env.VAR. Throws if unset.
 *   ${VAR:-default}     - replaced with process.env.VAR, or `default` if unset.
 *
 * Applied to every string-typed leaf in a parsed YAML tree before validation.
 */

const VAR_RE = /\$\{([A-Z_][A-Z0-9_]*)(?::-([^}]*))?\}/g;

export class InterpolationError extends Error {
  constructor(public readonly varName: string, public readonly path: string) {
    super(
      `Required env var \${${varName}} is not set (referenced from manifest path "${path}")`,
    );
    this.name = "InterpolationError";
  }
}

export function interpolateString(
  input: string,
  env: NodeJS.ProcessEnv,
  path: string,
): string {
  return input.replace(VAR_RE, (_match, varName: string, fallback?: string) => {
    const value = env[varName];
    if (value !== undefined && value !== "") return value;
    if (fallback !== undefined) return fallback;
    throw new InterpolationError(varName, path);
  });
}

/**
 * Walk a parsed YAML tree, interpolating every string leaf. Returns a new
 * tree (does not mutate the input).
 */
export function interpolateTree(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  path = "$",
): unknown {
  if (typeof value === "string") {
    return interpolateString(value, env, path);
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => interpolateTree(v, env, `${path}[${i}]`));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateTree(v, env, `${path}.${k}`);
    }
    return out;
  }
  return value;
}
