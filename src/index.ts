/**
 * Revolio framework entrypoint.
 *
 * Boot order:
 *   1. resolve robot name (ROBOT env var)
 *   2. load + validate manifest -> derived runtime Config
 *   3. assemble LTM from generic template + robot-specific LTM + manifest auto-blocks
 *   4. instantiate Driver (BuiltinDriver by default; manifest may override)
 *   5. wait for transport ready + first sensor frame
 *   6. generate tool catalog from manifest
 *   7. wire EffectorBus, Executor, Dispatcher, Planner, Watchdog
 *   8. start the reflex loop and operator REPL
 */
import { loadConfig, readRobotName } from "./config.js";
import { createLogger } from "./log.js";
import { loadManifest } from "./manifest/loader.js";
import { assembleLTM } from "./core/memory/ltm.js";
import { ShortTermMemory } from "./core/memory/stm.js";
import { GeminiClient } from "./core/llm/gemini.js";
import { maybeCreateLtmCache } from "./core/llm/cache.js";
import { generateToolCatalog } from "./core/llm/toolGenerator.js";
import { BuiltinDriver } from "./driver/builtinDriver.js";
import { EffectorBus } from "./core/effectors/bus.js";
import { Planner } from "./core/agent/planner.js";
import { Executor } from "./core/agent/executor.js";
import { Dispatcher } from "./core/agent/dispatcher.js";
import { HeartbeatLoop } from "./core/agent/loop.js";
import { MissionConsole } from "./core/agent/mission.js";
import { Watchdog } from "./core/agent/watchdog.js";
import { findReflexVisionSensor } from "./manifest/schema.js";
import type { ImageStreamHandle } from "./driver/types.js";

async function main(): Promise<void> {
  // ---- 1. Load manifest ---------------------------------------------------
  const robotName = readRobotName();
  const { manifest, robotDir, manifestPath } = await loadManifest(robotName);

  // ---- 2. Build runtime config from manifest defaults + env overrides ----
  const cfg = loadConfig(manifest.defaults);
  const log = createLogger(cfg.logLevel);
  log.info(
    {
      robot: manifest.identity.name,
      manifest: manifestPath,
      transport: manifest.transport.type,
      tickMs: cfg.tickMs,
      dryRun: cfg.dryRun,
      model: cfg.modelId,
    },
    "[boot] Revolio starting",
  );

  // ---- 3. Assemble LTM ----------------------------------------------------
  const ltm = await assembleLTM(manifest, { robotDir });

  // ---- 4. Instantiate driver ---------------------------------------------
  const driver = new BuiltinDriver(
    manifest,
    {
      maxDisconnectMs: cfg.maxDisconnectMs,
      dryRun: cfg.dryRun,
    },
    log.child({ module: "driver" }),
  );

  // ---- 5. Connect transport + wait for first frame -----------------------
  await driver.connect();

  const visionSensor = findReflexVisionSensor(manifest);
  if (!visionSensor) {
    throw new Error("manifest must declare exactly one image_stream sensor with binding=reflex_vision");
  }
  const visionHandle = driver.getSensorHandle(visionSensor.id) as ImageStreamHandle;
  if (!cfg.dryRun) {
    await visionHandle.waitForFirstFrame(15_000);
    log.info({ sensor: visionSensor.id }, "[boot] first frame received");
  }

  // The vision sensor handle satisfies VisionSource (getLatestFrame +
  // latestFrameAgeMs) directly; no adapter required.
  const visionSource = visionHandle;

  // ---- 6. Memory + Gemini -------------------------------------------------
  const stm = new ShortTermMemory(cfg);
  const catalog = generateToolCatalog(manifest);
  const gemini = new GeminiClient(cfg, log);
  gemini.setFunctionDeclarations(catalog.declarations);
  const cacheName = await maybeCreateLtmCache(
    gemini.raw(),
    cfg.modelId,
    ltm,
    catalog.declarations,
    log,
  );
  gemini.setCachedContent(cacheName);

  // ---- 7. Operator mission ------------------------------------------------
  const console_ = new MissionConsole(log);
  const initialMission = await console_.promptInitialMission();
  log.info({ mission: initialMission }, "[boot] initial mission");

  const getLtm = (): string => ltm;
  const getMission = (): string => console_.getMission();

  // ---- 8. EffectorBus + Watchdog + Executor + Dispatcher + Planner -------
  const bus = new EffectorBus(
    manifest,
    driver,
    { axisReversePauseMs: cfg.axisReversePauseMs },
    log.child({ module: "effectors" }),
  );

  const watchdog = new Watchdog(cfg, log, bus);

  const planner = new Planner(
    cfg,
    log,
    gemini,
    stm,
    visionSource,
    getLtm,
    getMission,
    bus,
  );

  let dispatcher: Dispatcher | undefined;
  const executor = new Executor({
    bus,
    driver,
    catalog,
    stm,
    planner,
    log,
    getMission,
    sendRaw: (cmd) => driver.sendRaw(cmd),
    onTaskComplete: async (summary) => {
      log.info(
        { summary },
        "[task_complete] mission accomplished — pausing reflex loop until next mission",
      );
      stm.append({ kind: "system", text: `task_complete: ${summary}` });
      console_.clearMission();
      dispatcher?.abortAll();
    },
  });

  dispatcher = new Dispatcher(
    cfg,
    log,
    gemini,
    stm,
    visionSource,
    executor,
    getLtm,
    getMission,
    { onTickComplete: () => watchdog.noteTick(), bus },
  );
  const dispatcherRef: Dispatcher = dispatcher;

  // ---- 9. Driver lifecycle wiring ----------------------------------------
  driver.on("disconnected", (downtime, reason) => {
    log.warn({ downtime, reason }, "[driver] disconnected");
    stm.append({ kind: "disconnected", text: `lost link: ${reason}` });
    dispatcherRef.abortAll();
  });
  driver.on("reconnected", async (downtime) => {
    log.info({ downtime }, "[driver] reconnected; idling all effectors");
    stm.append({ kind: "reconnected", text: `link restored after ${downtime}ms` });
    await bus.idleAll("driver:reconnected");
    bus.markPositionsUnknown("driver:reconnected");
  });
  driver.on("stm_event", (text: string) => {
    stm.append({ kind: "system", text });
  });

  // ---- 10. Periodic planner cadence --------------------------------------
  log.info("[boot] running initial planner...");
  await planner.run("mission start");
  if (cfg.plannerIntervalMs > 0) {
    setInterval(() => {
      void planner.run("periodic");
    }, cfg.plannerIntervalMs).unref();
  }

  // ---- 11. Tick loop (drives dispatcher + driver sensor schedule) --------
  const tickFn = async (): Promise<void> => {
    driver.tick();
    await dispatcherRef.tick();
  };

  const heartbeat = new HeartbeatLoop(cfg.tickMs, tickFn, log);

  // ---- 12. Graceful shutdown ---------------------------------------------
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.warn({ signal }, "[shutdown] starting");
    heartbeat.stop();
    watchdog.stop();
    dispatcherRef.abortAll();
    try {
      await bus.idleAll("shutdown");
    } catch (err) {
      log.warn({ err: (err as Error).message }, "[shutdown] idleAll failed");
    }
    await driver.close();
    console_.stopRepl();
    log.info("[shutdown] done");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // ---- 13. Start ---------------------------------------------------------
  watchdog.start();
  heartbeat.start();
  log.info({ tickMs: cfg.tickMs }, "[boot] reflex loop started");

  // ---- 14. REPL (returns when /quit) -------------------------------------
  await console_.startRepl({
    onClear: () => {
      stm.clear();
    },
    onReplan: async (reason) => {
      await planner.run(reason);
    },
    onQuit: async () => {
      await shutdown("REPL");
    },
  });
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
