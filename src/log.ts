import pino, { type Logger } from "pino";

export function createLogger(level: pino.LevelWithSilent = "info"): Logger {
  return pino({
    level,
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "SYS:HH:MM:ss.l",
        ignore: "pid,hostname",
        singleLine: false,
      },
    },
  });
}

export type { Logger };
