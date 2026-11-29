import { fileURLToPath } from "node:url";
import { aiFromEnv, createKernel, createLogger } from "@haunted/kernel";
import { LIMITS, pipelineHaunting } from "./haunting.js";
import { createPipelineServer } from "./server.js";
import { PipelineSimulator } from "./simulator.js";

const env = process.env;
const ai = aiFromEnv(env, { appName: "Haunted Pipeline" });
const logger = createLogger({ level: env.HAUNTED_LOG_LEVEL === "debug" ? "debug" : "info", secrets: ai.secrets });

const sim = new PipelineSimulator({ seed: Number(env.HAUNTED_SIM_SEED ?? 4242) });
const pollIntervalMs = Math.max(1000, Number(env.HAUNTED_POLL_INTERVAL_MS ?? 1000));
const kernel = createKernel({
  source: sim,
  ...pipelineHaunting(sim),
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

const server = createPipelineServer({
  kernel,
  sim,
  logger,
  publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
  info: { ...ai.summary, thresholds: LIMITS, pollIntervalMs },
  allowedOrigins,
});

server.listen(port, host, () => {
  kernel.start();
  logger.info("haunted pipeline is awake", {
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
