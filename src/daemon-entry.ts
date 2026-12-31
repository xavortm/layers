#!/usr/bin/env node
import { LayersDaemon } from "./daemon.js";

const rootDir = process.argv[2] ?? process.cwd();
const daemon = new LayersDaemon(rootDir);

process.on("SIGINT", () => {
  void daemon.stop().then(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void daemon.stop().then(() => process.exit(0));
});

daemon.start().catch((err) => {
  console.error("[layersd] Failed to start:", err);
  process.exit(1);
});
