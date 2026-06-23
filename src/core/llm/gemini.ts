import { GoogleGenAI, type FunctionCall, type FunctionDeclaration, type GenerateContentResponse, type Part } from "@google/genai";
import { Agent, setGlobalDispatcher } from "undici";
import { type Logger } from "../../log.js";
import { type Config } from "../../config.js";
import {
  REFLEX_SYSTEM_INSTRUCTION,
  PLANNER_SYSTEM_INSTRUCTION,
  buildReflexParts,
  buildPlannerParts,
  type ReflexInputs,
  type PlannerInputs,
} from "./prompt.js";

let keepAliveInstalled = false;

function installKeepAliveAgent(): void {
  if (keepAliveInstalled) return;
  setGlobalDispatcher(
    new Agent({
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 60_000,
      connections: 16,
    }),
  );
  keepAliveInstalled = true;
}

export interface ReflexResult {
  functionCalls: FunctionCall[];
  rawText: string;
  durationMs: number;
}

export interface PlannerResult {
  text: string;
  durationMs: number;
}

export class GeminiClient {
  private ai: GoogleGenAI;
  private cachedContent: string | null = null;
  private functionDeclarations: FunctionDeclaration[] = [];

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
  ) {
    installKeepAliveAgent();
    this.ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
  }

  setCachedContent(name: string | null): void {
    this.cachedContent = name;
  }

  /** Set the reflex-tier function declarations. Required before reflexCall. */
  setFunctionDeclarations(decls: FunctionDeclaration[]): void {
    this.functionDeclarations = decls;
  }

  raw(): GoogleGenAI {
    return this.ai;
  }

  /**
   * Reflex-tier call. Non-streaming generateContent with thinkingBudget=0.
   * Returns any function calls produced. Honours signal for stale-rejection.
   */
  async reflexCall(input: ReflexInputs, signal: AbortSignal): Promise<ReflexResult> {
    const start = Date.now();
    const parts = buildReflexParts(input);

    const baseConfig = {
      abortSignal: signal,
      temperature: 0.4,
      thinkingConfig: { thinkingBudget: 0 },
      automaticFunctionCalling: { disable: true },
    } as const;

    const config = this.cachedContent
      ? { ...baseConfig, cachedContent: this.cachedContent }
      : {
          ...baseConfig,
          systemInstruction: `${REFLEX_SYSTEM_INSTRUCTION}\n\n--- LONG TERM MEMORY ---\n${input.ltm}`,
          tools: [{ functionDeclarations: this.functionDeclarations }],
        };

    const res: GenerateContentResponse = await this.ai.models.generateContent({
      model: this.cfg.modelId,
      contents: [{ role: "user", parts }],
      config,
    });

    const calls = res.functionCalls ?? [];
    // Use extractText() instead of res.text to avoid the SDK's
    // "non-text parts ... in the response" console.warn that fires
    // every time a response contains function calls (i.e. every reflex
    // tick). The text we want here is just for debug logging when there
    // is NO function call.
    const text = calls.length === 0 ? extractText(res) : "";
    return { functionCalls: calls, rawText: text, durationMs: Date.now() - start };
  }

  /**
   * Planner-tier call. Higher thinking budget, code execution enabled, returns
   * free-form text (a numbered subtask list + JSON array of points).
   */
  async planOnce(input: PlannerInputs, signal?: AbortSignal): Promise<PlannerResult> {
    const start = Date.now();
    const parts = buildPlannerParts(input);

    const res: GenerateContentResponse = await this.ai.models.generateContent({
      model: this.cfg.modelId,
      contents: [{ role: "user", parts }],
      config: {
        ...(signal ? { abortSignal: signal } : {}),
        temperature: 0.6,
        systemInstruction: PLANNER_SYSTEM_INSTRUCTION,
        thinkingConfig: { thinkingBudget: this.cfg.plannerThinkingBudget },
        tools: [{ codeExecution: {} }],
      },
    });

    // Same reason as reflexCall: skip res.text to avoid the SDK warning.
    // Planner responses commonly include code-execution parts alongside text.
    const text = extractText(res);
    return { text, durationMs: Date.now() - start };
  }
}

/**
 * Pull concatenated text out of the first candidate without going through
 * `response.text`, which calls console.warn whenever non-text parts exist
 * (function calls, code execution, inline data). We only want the text and
 * we know what we're doing — so we walk the parts ourselves.
 */
function extractText(res: GenerateContentResponse): string {
  const parts = res.candidates?.[0]?.content?.parts ?? [];
  let out = "";
  for (const part of parts as Part[]) {
    if (typeof part.text === "string") out += part.text;
  }
  return out;
}
