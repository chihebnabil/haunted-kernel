import { fileURLToPath } from "node:url";
import { aiFromEnv, createKernel, createLogger } from "@haunted/kernel";
import { homelabHaunting, THRESHOLDS } from "./haunting.js";
import { createHomelabServer } from "./server.js";
import { HomelabSimulator } from "./simulator.js";

const env = process.env;
const ai = aiFromEnv(env, { appName: "Haunted Homelab" });
const logger = createLogger({ level: env.HAUNTED_LOG_LEVEL === "debug" ? "debug" : "info", secrets: ai.secrets });

const sim = new HomelabSimulator({ seed: Number(env.HAUNTED_SIM_SEED ?? 1337) });
const pollIntervalMs = Math.max(1000, Number(env.HAUNTED_POLL_INTERVAL_MS ?? 5000));
const kernel = createKernel({
  source: sim,
  ...homelabHaunting(sim),
  ...(ai.llm ? { llm: ai.llm } : {}),
  ...(ai.speech ? { speech: ai.speech } : {}),
  pollIntervalMs,
  logger,
});

const host = env.HAUNTED_HOST ?? (env.RENDER === "true" ? "0.0.0.0" : "127.0.0.1");
const port = Number(env.HAUNTED_PORT ?? env.PORT ?? 3000);
const allowedOrigins = (env.HAUNTED_ALLOWED_ORIGINS ?? env.RENDER_EXTERNAL_URL ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const server = createHomelabServer({
  kernel,
  sim,
  logger,
  publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
  info: { ...ai.summary, thresholds: THRESHOLDS, pollIntervalMs },
  allowedOrigins,
});

server.listen(port, host, () => {
  kernel.start();
  logger.info("haunted homelab is awake", {
    url: `http://${host}:${port}`,
    llm: ai.summary.llmModel ?? "templates only (set HAUNTED_OPENROUTER_API_KEY)",
  });
});

const shutdown = (): void => {
  kernel.stop();
  server.close();
  server.closeAllConnections();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
