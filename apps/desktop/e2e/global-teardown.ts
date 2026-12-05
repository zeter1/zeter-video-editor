import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stopOwnedProcessTree } from "./windows-processes";
import type { ProcessIdentity } from "./process-ownership";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.resolve(HERE, "../../../target/task19-e2e/state.json");

export default async function globalTeardown(): Promise<void> {
  if (!existsSync(STATE)) return;
  const state = JSON.parse(readFileSync(STATE, "utf8")) as ProcessIdentity;
  if (!state.pid) return;
  await stopOwnedProcessTree(state);
}
