import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

export interface OrcaDelegateParams {
  readonly task: string;
  readonly model?: string;
  readonly effort?: string;
  readonly worktree?: string;
  readonly name?: string;
  readonly taskTitle?: string;
}

export interface OrcaDelegateOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

/** Resolve the Orca CLI the same way Orca's own agent skills do. */
export function orcaCliCommand(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ORCA_CLI_COMMAND?.trim();
  if (configured) return configured;
  if (env.ORCA_DEV_REPO_ROOT?.trim()) return "orca-dev";
  return "orca";
}

export function orcaWorktreeSelector(value: string | undefined): string {
  const worktree = value?.trim() || "new-child";
  return worktree === "root" ? "current" : worktree;
}

export function orcaWorkerStartArgs(params: OrcaDelegateParams): string[] {
  const worktree = orcaWorktreeSelector(params.worktree);
  const args = [
    "orchestration",
    "worker-start",
    "--environment",
    "local",
    "--agent",
    "pi",
    "--worktree",
    worktree,
    "--spec-file",
    "-",
    "--json",
  ];
  if (params.model?.trim()) args.push("--model", params.model.trim());
  if (params.effort?.trim()) args.push("--effort", params.effort.trim());
  if (params.name?.trim()) args.push("--name", params.name.trim());
  if (params.taskTitle?.trim()) args.push("--task-title", params.taskTitle.trim());
  return args;
}

export function formatOrcaStartReceipt(stdout: string): string {
  const parsed = parseObject(stdout);
  const result = parsed && isRecord(parsed.result) ? parsed.result : undefined;
  if (!result) return stdout.trim() || "Orca worker started.";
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
    ["warning", result.warning],
    ["next", result.next],
  ];
  const lines = ["Orca worker started."];
  for (const [label, value] of fields) {
    if (value === undefined || value === null || value === "") continue;
    lines.push(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

export function runOrcaDelegate(params: OrcaDelegateParams, options: OrcaDelegateOptions): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const command = orcaCliCommand(env);
  const args = orcaWorkerStartArgs(params);
  return new Promise((resolve, reject) => {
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
        const ok = code === 0 && (!parsed || parsed.ok !== false);
        if (!ok) {
          reject(new Error(describeOrcaFailure(parsed, stderr, code, signal)));
          return;
        }
        const receipt = formatOrcaStartReceipt(stdout);
        const note = stderr.trim();
        resolve(note ? `${receipt}\n${note}` : receipt);
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(params.task, "utf8");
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
  const message =
    (result && typeof result.lastError === "string" ? result.lastError : undefined) ??
    (result && typeof result.message === "string" ? result.message : undefined) ??
    (parsed && typeof parsed.message === "string" ? parsed.message : undefined);
  const stage = result && typeof result.failedStage === "string" ? result.failedStage : undefined;
  const next = result && typeof result.next === "string" ? result.next : undefined;
  const detail = message ?? stderr.trim() ?? "";
  const status = signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
  const parts = [`Orca could not start the worker (${stage ? `${stage}, ` : ""}${status})`];
  if (detail) parts[0] += `: ${detail}`;
  if (next) parts.push(next);
  return parts.join("\n");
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
