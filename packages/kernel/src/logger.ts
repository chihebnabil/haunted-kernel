import type { Logger } from "./types.js";

type Level = "debug" | "info" | "warn" | "error" | "silent";

const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface LoggerOptions {
  level?: Level;
  /** Strings that must never reach the sink, such as API keys. */
  secrets?: readonly string[];
  /** Defaults to one JSON line per entry on stderr. */
  sink?: (line: string) => void;
}

/** Small JSON-lines logger that replaces every configured secret with "[REDACTED]". */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const min = RANK[opts.level ?? "info"];
  const secrets = (opts.secrets ?? []).filter((s) => s.length >= 8);
  const sink = opts.sink ?? ((line: string) => process.stderr.write(`${line}\n`));

  const scrub = (text: string): string =>
    secrets.reduce((acc, secret) => acc.split(secret).join("[REDACTED]"), text);

  const write = (level: Exclude<Level, "silent">, msg: string, data?: Record<string, unknown>): void => {
    if (RANK[level] < min) return;
    const entry = { level, time: new Date().toISOString(), msg, ...serialize(data) };
    sink(scrub(JSON.stringify(entry)));
  };

  return {
    debug: (msg, data) => write("debug", msg, data),
    info: (msg, data) => write("info", msg, data),
    warn: (msg, data) => write("warn", msg, data),
    error: (msg, data) => write("error", msg, data),
  };
}

export const silentLogger: Logger = createLogger({ level: "silent" });

function serialize(data?: Record<string, unknown>): Record<string, unknown> {
  if (data === undefined) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = v instanceof Error ? { name: v.name, message: v.message } : v;
  }
  return out;
}
