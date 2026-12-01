#!/usr/bin/env node
import { runCli } from "../src/cli.ts";
import { runBoot } from "./boot.ts";

const argv = process.argv.slice(2);
const command = argv[0] === "boot" ? runBoot(argv.slice(1)) : runCli();

command.catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[phoebe] ${message}`);
  process.exit(1);
});
