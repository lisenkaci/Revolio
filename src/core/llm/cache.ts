import { type FunctionDeclaration, type GoogleGenAI } from "@google/genai";
import { type Logger } from "../../log.js";
import { REFLEX_SYSTEM_INSTRUCTION } from "./prompt.js";

/**
 * Create a server-side context cache holding the LTM (as a system
 * instruction) plus the reflex tool schema. Subsequent reflex calls reference
 * this cache by name to avoid re-tokenizing stable prompt regions every tick.
 *
 * Returns the cache resource name, or null if caching isn't supported / fails
 * — in which case the caller falls back to inlining the LTM each call.
 */
export async function maybeCreateLtmCache(
  ai: GoogleGenAI,
  modelId: string,
  ltm: string,
  declarations: FunctionDeclaration[],
  log: Logger,
  ttlSeconds = 3600,
): Promise<string | null> {
  try {
    const res = await ai.caches.create({
      model: modelId,
      config: {
        ttl: `${ttlSeconds}s`,
        displayName: "revolio-ltm-and-tools",
        systemInstruction: `${REFLEX_SYSTEM_INSTRUCTION}\n\n--- LONG TERM MEMORY ---\n${ltm}`,
        tools: [{ functionDeclarations: declarations }],
      },
    });
    if (res.name) {
      log.info({ cache: res.name, ttlSeconds }, "[cache] LTM context cache created");
      return res.name;
    }
    return null;
  } catch (err) {
    log.warn(
      { err: (err as Error).message },
      "[cache] could not create context cache; falling back to inline prompts",
    );
    return null;
  }
}
