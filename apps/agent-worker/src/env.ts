// The environment an agent subprocess gets. It is built from an allowlist, not by deleting known secrets, so a token
// added to the worker's environment later does not leak into the agent by default.

/** Variables copied from the worker's environment into every agent's environment. */
const ALLOWED = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "TMPDIR",
  // Where the CLIs keep their logins, when they are not the default ~/.claude and ~/.codex.
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
] as const;

/** Never passed to an agent, even if a caller adds them. Checked last. */
export const FORBIDDEN = [
  "ANTHROPIC_API_KEY",
  "GITLIB_AGENT_GITHUB_TOKEN",
  "GITLIB_GITHUB_TOKEN",
  "GITLIB_GITLAB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
] as const;

export type Env = Record<string, string>;

/**
 * The agent's environment: the allowlisted variables from `base`, then `extra` (for example the local agent's
 * Ollama settings), minus everything in FORBIDDEN.
 */
export function agentEnv(base: NodeJS.ProcessEnv, extra: Env = {}): Env {
  const env: Env = {};
  for (const key of ALLOWED) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, extra);
  for (const key of FORBIDDEN) delete env[key];
  // Never let git or a CLI stop and wait for a password on the terminal.
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/**
 * The worker refuses to start with ANTHROPIC_API_KEY in its environment: headless Claude Code would bill the API
 * instead of the subscription, and the key would be within reach of the agent.
 */
export function assertNoApiKey(env: NodeJS.ProcessEnv): void {
  if (Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_API_KEY")) {
    throw new Error(
      "ANTHROPIC_API_KEY is set in the agent worker's environment. Remove it: the worker uses the Claude " +
        "subscription login in ~/.claude, and with an API key set Claude Code would bill the API instead.",
    );
  }
}

/** Replace every occurrence of each secret in `text` with a placeholder. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out;
}
