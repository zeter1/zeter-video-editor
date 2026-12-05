import { chromium, type Browser, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureProcessIdentity, stopOwnedProcessTree } from "./windows-processes";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.resolve(HERE, "../../../target/task19-e2e/state.json");

export interface E2EState {
  pid: number;
  createdAt: string;
  port: number;
  app: string;
  runtimeDir: string;
  fixtureWorker: string;
  projectPath: string;
  importProjectPath: string;
  workflowProjectPath: string;
  recoveryProjectPath: string;
  mediaDir: string;
  stallControlPath: string;
  modelPath: string;
  modelManifestPath: string;
}

export function readE2EState(): E2EState {
  return JSON.parse(readFileSync(STATE_PATH, "utf8")) as E2EState;
}

let sharedConnection:
  | { browser: Browser; page: Page; state: E2EState }
  | null = null;

export async function connectTauri(): Promise<{
  browser: Browser;
  page: Page;
  state: E2EState;
}> {
  const state = readE2EState();
  if (
    sharedConnection &&
    sharedConnection.state.pid === state.pid &&
    sharedConnection.state.createdAt === state.createdAt &&
    sharedConnection.browser.isConnected() &&
    !sharedConnection.page.isClosed()
  ) {
    return sharedConnection;
  }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${state.port}`);
  // CDP /json/version can respond before Tauri's actual WebView2 page target
  // exists. Wait for a real, live page rather than sampling contexts() once.
  const deadline = Date.now() + 15_000;
  let page: Page | undefined;
  while (Date.now() < deadline) {
    page = browser.contexts().flatMap((context) => context.pages())
      .find((candidate) => !candidate.isClosed() && candidate.url() !== "about:blank");
    if (page) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!page) {
    const urls = browser.contexts().flatMap((context) => context.pages())
      .map((candidate) => candidate.url());
    throw new Error(`Tauri WebView2 page did not appear within 15 s (targets: ${JSON.stringify(urls)})`);
  }
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(
    () =>
      Boolean(
        (
          globalThis as typeof globalThis & {
            __TAURI_INTERNALS__?: { invoke?: unknown };
          }
        ).__TAURI_INTERNALS__?.invoke,
      ),
    undefined,
    { timeout: 15_000 },
  );
  sharedConnection = { browser, page, state };
  return sharedConnection;
}



async function cdpEndpoint(port: number): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    const body = await response.json() as { webSocketDebuggerUrl?: string };
    return body.webSocketDebuggerUrl ?? null;
  } catch { return null; }
}

async function waitForCdp(port: number, child: ChildProcess, previous: string | null, diagnostics: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Restarted Tauri exited (code ${child.exitCode}, signal ${child.signalCode}): ${diagnostics()}`);
    const endpoint = await cdpEndpoint(port);
    if (endpoint && endpoint !== previous) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for restarted Tauri WebView2; pid=${child.pid}, port=${port}; ${diagnostics()}`);
}

export async function restartTauri(
  state: E2EState,
): Promise<{ browser: Browser; page: Page; state: E2EState }> {
  const previous = await cdpEndpoint(state.port);
  // Use process identities, not numeric PIDs, to avoid following stale
  // ParentProcessId links or killing another application's recycled PID.
  const owned = await stopOwnedProcessTree(state);
  // A stale endpoint must never satisfy the restarted-process assertion.
  const shutdownDeadline = Date.now() + 10_000;
  while (await cdpEndpoint(state.port)) {
    if (Date.now() >= shutdownDeadline) throw new Error("Old Tauri CDP endpoint did not shut down");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  sharedConnection = null;
  const child = spawn(state.app, [], {
    cwd: path.dirname(state.app),
    env: {
      ...process.env,
      ZETER_MANAGED_RUNTIME_DIR: state.runtimeDir,
      ZETER_E2E_MEDIA_STALL_CONTROL: state.stallControlPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
    detached: false,
  });
  const log = path.join(path.dirname(state.runtimeDir), "restart-diagnostics.log");
  let diagnosticTail = "";
  const record = (line: string) => {
    diagnosticTail = (diagnosticTail + line + "\n").slice(-16000);
    appendFileSync(log, line + "\n", "utf8");
  };
  record(`Restart from pid=${state.pid}; child=${child.pid}; port=${state.port}; previous=${previous}; old tree released=${owned.join(",")}`);
  child.stdout?.on("data", bytes => record("stdout: " + bytes.toString()));
  child.stderr?.on("data", bytes => record("stderr: " + bytes.toString()));
  child.on("error", error => record("spawn: " + error.message));
  child.on("exit", (code, signal) => record(`exit: ${code}, ${signal}`));
  if (!child.pid) throw new Error("restarted Tauri process has no pid");
  let identity;
  try { identity = captureProcessIdentity(child.pid, state.app); }
  catch (error) { child.kill(); throw error; }
  const nextState = { ...state, ...identity };
  writeFileSync(STATE_PATH, JSON.stringify(nextState, null, 2));
  await waitForCdp(state.port, child, previous, () => diagnosticTail);
  record("Fresh CDP endpoint confirmed");
  return connectTauri();
}

export type FixtureAnalysisTask =
  | "Transcription"
  | "SilenceAnalysis"
  | "HighlightAnalysis";

export function runFixtureAnalysis<T>(
  state: E2EState,
  task: FixtureAnalysisTask,
  sourceRevision: number,
  mediaIdentity = "task19-fixture-media",
): T {
  const jobId = randomUUID();
  const input = [
    JSON.stringify({ Hello: { protocol_version: 1 } }),
    JSON.stringify({
      Analyze: {
        job_id: jobId,
        project_id: "11111111-1111-4111-8111-111111111111",
        sequence_id: "22222222-2222-4222-8222-222222222222",
        source_revision: sourceRevision,
        media_identity: mediaIdentity,
        task,
        parameters: {},
      },
    }),
  ].join("\n") + "\n";

  const output = execFileSync(state.fixtureWorker, [], {
    input,
    encoding: "utf8",
    windowsHide: true,
  });
  const responses = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  if (responses.length !== 2 || !("Hello" in responses[0])) {
    throw new Error("fixture worker handshake did not return the expected response");
  }

  const analysis = responses[1].Analysis as
    | { Completed?: { job_id: string; task: FixtureAnalysisTask; payload: T } }
    | undefined;
  const completed = analysis?.Completed;
  if (!completed || completed.job_id !== jobId || completed.task !== task) {
    throw new Error(
      "fixture worker analysis did not complete: " + JSON.stringify(responses[1]),
    );
  }
  return completed.payload;
}

export async function invokeTauri<T>(
  page: Page,
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  return page.evaluate(
    async ({ command: commandName, args: commandArgs }) => {
      const internals = (
        globalThis as typeof globalThis & {
          __TAURI_INTERNALS__?: {
            invoke: (
              command: string,
              args?: Record<string, unknown>,
            ) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      if (!internals?.invoke) {
        throw new Error("Tauri invoke bridge is unavailable in the real WebView2 page");
      }
      try {
        return (await internals.invoke(commandName, commandArgs)) as T;
      } catch (error) {
        const detail =
          typeof error === "string"
            ? error
            : JSON.stringify(error, null, 2) || String(error);
        throw new Error(`Tauri invoke ${commandName} rejected: ${detail}`);
      }
    },
    { command, args },
  );
}
