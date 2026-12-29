import { parentPort } from "node:worker_threads";
import { analyzeRepoSource } from "./analyzer.ts";
import type { SourceInput } from "./model.ts";

parentPort?.on("message", (sources: readonly SourceInput[]) => {
  const modules = sources.map(analyzeRepoSource);
  parentPort?.postMessage(modules);
});
