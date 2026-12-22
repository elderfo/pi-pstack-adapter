import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";

export interface OrcaDelegateParams {
  readonly task: string;
  readonly model?: string;
  readonly effort?: string;
  readonly worktree?: string;
  readonly name?: string;
  readonly repo?: string;
  readonly taskTitle?: string;
}

export interface OrcaDelegateOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export interface OrcaWorktreeContext {
  readonly rootSelector?: string;
  readonly folderWorkspace?: boolean;
}

/** Resolve the Orca CLI the same way Orca's own agent skills do. */
export function orcaCliCommand(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ORCA_CLI_COMMAND?.trim();
  if (configured) return configured;
  if (env.ORCA_DEV_REPO_ROOT?.trim()) return "orca-dev";
  return "orca";
}

export function orcaWorktreeSelector(value: string | undefined, context: OrcaWorktreeContext = {}): string {
  const requested = value?.trim();
  if (requested === "root") return context.rootSelector ?? "current";
  if (requested) return requested;
  return context.folderWorkspace ? "current" : "new-child";
}

export function orcaWorkerStartArgs(params: OrcaDelegateParams, context: OrcaWorktreeContext = {}): string[] {
  const worktree = orcaWorktreeSelector(params.worktree, context);
  const createsWorktree = worktree === "new-child" || worktree === "new-top-level";
  if (!createsWorktree && (params.name?.trim() || params.repo?.trim())) {
    throw new Error("Orca accepts `name` and `repo` only with worktree `new-child` or `new-top-level`.");
  }
  const args = [
    "orchestration",
    "worker-start",
    "--environment",
    "local",
    "--agent",
    "pi",
    `--worktree=${worktree}`,
    "--spec-file=-",
    "--json",
  ];
  const add = (flag: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) args.push(`${flag}=${trimmed}`);
  };
  add("--model", params.model);
  add("--effort", params.effort);
  add("--name", params.name);
  add("--repo", params.repo);
  add("--task-title", params.taskTitle);
  return args;
}

export function formatOrcaStartReceipt(stdout: string): string {
  const parsed = parseObject(stdout);
  const result = parsed && parsed.ok === true && isRecord(parsed.result) ? parsed.result : undefined;
  if (!result || typeof result.dispatchId !== "string" || result.dispatchId === "") {
    const detail = stdout.trim();
    throw new Error(
      `Orca returned no recognizable start receipt${detail ? `: ${detail}` : ""}. The worker outcome is unknown; inspect Orca before starting another worker.`,
    );
  }
  const run = isRecord(result.run) && typeof result.run.id === "string" ? result.run.id : result.runId;
  const fields: Array<[string, unknown]> = [
    ["dispatch", result.dispatchId],
    ["task", result.taskId],
    ["run", run],
    ["state", result.state],
    ["agent", result.agent],
    ["model", result.model],
    ["effort", result.effort],
    ["terminal", result.terminal],
    ["workspace", result.workspace],
    ["failedStage", result.failedStage],
    ["lastError", result.lastError],
    ["warning", result.warning],
    ["next", result.next],
  ];
  const lines = [result.state === "ready" ? "Orca worker started." : "Orca worker start recorded."];
  for (const [label, value] of fields) {
    if (value === undefined || value === null || value === "") continue;
    lines.push(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

export async function runOrcaDelegate(params: OrcaDelegateParams, options: OrcaDelegateOptions): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const worktree = await worktreeContext(params.worktree, options.cwd, env, options.signal);
  const command = orcaCliCommand(env);
  const args = orcaWorkerStartArgs(params, worktree);
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      action();
    };
    const child = startProcess(command, args, {
      cwd: options.cwd,
      env,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(() => {
        if (error.code === "ENOENT") {
          reject(
            new Error(
              `Could not find the Orca CLI ${command}. Run \`orca_delegate\` inside an Orca-managed session with its CLI on PATH, or set ORCA_CLI_COMMAND.`,
            ),
          );
          return;
        }
        reject(new Error(`Could not run the Orca CLI ${command}: ${error.message}`));
      });
    });
    child.on("close", (code, signal) => {
      finish(() => {
        const parsed = parseObject(stdout);
        if (code !== 0 || (parsed && parsed.ok === false)) {
          reject(new Error(describeOrcaFailure(parsed, stderr, code, signal)));
          return;
        }
        try {
          const receipt = formatOrcaStartReceipt(stdout);
          const note = stderr.trim();
          resolvePromise(note ? `${receipt}\n${note}` : receipt);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(params.task, "utf8");
  });
}

async function worktreeContext(
  requested: string | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<OrcaWorktreeContext> {
  const value = requested?.trim();
  if (value && value !== "root") return {};
  const git = await inspectGitWorktree(cwd, env, signal);
  if (git.kind === "repo") {
    const root = dirname(resolve(cwd, git.commonDir));
    return { rootSelector: `path:${root}` };
  }
  if (git.kind === "unavailable") {
    if (value === "root") {
      throw new Error(
        `Could not resolve \`worktree: "root"\` because git is unavailable (${git.reason}). Pass an explicit \`path:<dir>\` or \`current\` instead.`,
      );
    }
    return {};
  }
  return { folderWorkspace: true };
}

type GitWorktreeInfo =
  | { readonly kind: "repo"; readonly commonDir: string }
  | { readonly kind: "not-repo" }
  | { readonly kind: "unavailable"; readonly reason: string };

function inspectGitWorktree(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): Promise<GitWorktreeInfo> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (info: GitWorktreeInfo) => {
      if (settled) return;
      settled = true;
      resolvePromise(info);
    };
    let child;
    try {
      child = spawn("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      finish({ kind: "unavailable", reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        kind: "unavailable",
        reason: error.code === "ENOENT" ? "git is not on PATH" : error.message,
      });
    });
    child.on("close", (code) => {
      const commonDir = stdout.trim();
      if (code === 0 && commonDir !== "") {
        finish({ kind: "repo", commonDir });
        return;
      }
      if (code === 128) {
        finish({ kind: "not-repo" });
        return;
      }
      finish({ kind: "unavailable", reason: code === null ? "git was terminated" : `git exited ${code}` });
    });
  });
}

function startProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly signal?: AbortSignal;
  },
): ChildProcessWithoutNullStreams {
  const stdio: ["pipe", "pipe", "pipe"] = ["pipe", "pipe", "pipe"];
  const common = {
    cwd: options.cwd,
    env: options.env,
    stdio,
    windowsHide: true,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  if (options.platform === "win32" && isBatchLauncher(command)) {
    return spawn(windowsBatchCommandLine(command, args), [], { ...common, shell: true }) as ChildProcessWithoutNullStreams;
  }
  return spawn(command, [...args], common) as ChildProcessWithoutNullStreams;
}

function isBatchLauncher(command: string): boolean {
  return !/\.(?:exe|com)$/i.test(command);
}

/**
 * Orca's Windows CLI is a `.cmd` launcher, so it must run through cmd.exe. cmd.exe still expands
 * `%` and `!` (and quotes end an argument), so refuse values that cannot be passed literally
 * instead of interpolating them into a shell command line. Other values are quoted when needed.
 */
export function windowsBatchCommandLine(command: string, args: readonly string[]): string {
  const tokens = [command, ...args];
  for (const token of tokens) {
    if (/["%!\r\n]/.test(token)) {
      throw new Error(
        `Cannot pass ${JSON.stringify(token)} to the Orca CLI Windows batch launcher because cmd.exe would expand it. Set ORCA_CLI_COMMAND to a native executable or remove that character.`,
      );
    }
  }
  return tokens.map((token) => (token === "" || /[\s&|<>^()]/.test(token) ? `"${token}"` : token)).join(" ");
}

function describeOrcaFailure(
  parsed: Record<string, unknown> | undefined,
  stderr: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  const result = parsed && isRecord(parsed.result) ? parsed.result : undefined;
  const error = parsed && isRecord(parsed.error) ? parsed.error : undefined;
  const errorData = error && isRecord(error.data) ? error.data : undefined;
  const message =
    stringValue(result?.lastError) ??
    stringValue(result?.message) ??
    stringValue(error?.message) ??
    stringValue(parsed?.message) ??
    stderr.trim();
  const stage = stringValue(result?.failedStage) ?? stringValue(result?.stage);
  const ids = [
    ["dispatch", result?.dispatchId ?? errorData?.dispatchId],
    ["task", result?.taskId ?? errorData?.taskId],
    ["run", result?.runId ?? (isRecord(result?.run) ? result.run.id : undefined) ?? errorData?.runId],
  ].flatMap(([label, value]) => (typeof value === "string" && value !== "" ? [`${label} ${value}`] : []));
  const next = stringValue(result?.next) ?? stringValue(errorData?.next);
  const recovery = [
    ...stringList(result?.recovery),
    ...stringList(result?.nextCommands),
    ...stringList(errorData?.nextCommands),
  ].filter((value) => value !== next);
  const status = signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
  const lines = [`Orca could not start the worker (${stage ? `${stage}, ` : ""}${status})${message ? `: ${message}` : ""}`];
  if (ids.length > 0) lines.push(`Ids: ${ids.join(", ")}`);
  if (next) lines.push(next);
  for (const entry of recovery) lines.push(`Recovery: ${entry}`);
  return lines.join("\n");
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      if (typeof entry === "string") return entry.trim() === "" ? [] : [entry.trim()];
      return typeof entry === "object" && entry !== null ? [JSON.stringify(entry)] : [];
    });
  }
  if (isRecord(value)) return [JSON.stringify(value)];
  return [];
}

function parseObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
