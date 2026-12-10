// Keeps each agent under its own Unix user, apart from the worker.
//
// The worker runs as root and holds the GitHub token. Each agent (claude, codex, local) runs as its own
// unprivileged user, so nothing an agent starts can read the environment of the worker's git and gh processes
// (/proc/<pid>/environ needs the same uid) or write anything the worker later reads as trusted. One user per agent,
// not one shared user: the worker allows a claude and a codex job at the same time, and killing "everything the
// agent user still runs" after one job must not kill the other job's agent.
//
// Layout of one job, under the scratch volume:
//   <scratch>/<jobId>/            root, 0711: the agent can pass through but not list or write
//   <scratch>/<jobId>/work/       the agent's user, 0700: the clone and the PR summary
//   <scratch>/<jobId>/push.git    root, 0700: the bare repository the worker pushes from

import { spawn as nodeSpawn } from "node:child_process";
import { chmod, lchown, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AGENTS, type Agent } from "./contract.js";

export interface AgentUser {
  name: string;
  uid: number;
  gid: number;
  /** The user's HOME: where its CLI logins live. */
  home: string;
}

export interface AgentSandbox {
  /** The user `agent` runs as, or undefined when isolation is off (development only). */
  user(agent: Agent): AgentUser | undefined;
  /** Creates the job directory and the agent's empty work directory inside it. */
  prepare(jobDir: string, workDir: string): Promise<void>;
  /** Gives everything under `dir` to `user`, never following a symbolic link. */
  handOver(dir: string, user: AgentUser): Promise<void>;
  /** Kills every process running as `user`, including ones that left the agent's process group. */
  killAll(user: AgentUser): Promise<void>;
}

/** Agent users created in the image (Dockerfile.agent-worker). */
export const AGENT_USER_NAMES: Record<Agent, string> = {
  claude: "agent-claude",
  codex: "agent-codex",
  local: "agent-local",
};

/** Looks the agent users up in /etc/passwd. Throws if one is missing or is root. */
export function agentUsersFromPasswd(passwd: string): Record<Agent, AgentUser> {
  const byName = new Map<string, AgentUser>();
  for (const line of passwd.split("\n")) {
    const [name, , uid, gid, , home] = line.split(":");
    if (!name || uid === undefined || gid === undefined || home === undefined) continue;
    byName.set(name, { name, uid: Number(uid), gid: Number(gid), home });
  }
  const users = {} as Record<Agent, AgentUser>;
  for (const agent of AGENTS) {
    const user = byName.get(AGENT_USER_NAMES[agent]);
    if (!user || !Number.isInteger(user.uid) || !Number.isInteger(user.gid)) {
      throw new Error(`The user ${AGENT_USER_NAMES[agent]} does not exist; the image should create it`);
    }
    if (user.uid === 0 || user.gid === 0) throw new Error(`${user.name} must not be root`);
    users[agent] = user;
  }
  const uids = new Set(Object.values(users).map((u) => u.uid));
  if (uids.size !== AGENTS.length) throw new Error("Each agent needs its own uid");
  return users;
}

export interface UnixSandboxOptions {
  /** Agent → user. Empty or undefined turns isolation off (development on a machine without the users). */
  users?: Partial<Record<Agent, AgentUser>>;
  /** Replaceable in tests. */
  spawn?: typeof nodeSpawn;
  lchown?: (path: string, uid: number, gid: number) => Promise<void>;
  /** Process ids whose real uid is `uid`. Default: read from /proc. */
  pidsOf?: (uid: number) => Promise<number[]>;
  /** How many kill rounds before giving up on processes that keep reappearing. */
  killRounds?: number;
  /** Pause after each kill round. */
  settleMs?: number;
}

/** Run as the agent's user: kill(-1, SIGKILL), which signals every process that user owns except itself. */
export const KILL_ALL_SCRIPT = "try { process.kill(-1, 'SIGKILL') } catch {}";

export class UnixSandbox implements AgentSandbox {
  private readonly users: Partial<Record<Agent, AgentUser>>;
  private readonly spawn: typeof nodeSpawn;
  private readonly lchown: (path: string, uid: number, gid: number) => Promise<void>;
  private readonly pidsOf: (uid: number) => Promise<number[]>;
  private readonly killRounds: number;
  private readonly settleMs: number;

  constructor(options: UnixSandboxOptions = {}) {
    this.users = options.users ?? {};
    this.spawn = options.spawn ?? nodeSpawn;
    this.lchown = options.lchown ?? lchown;
    this.pidsOf = options.pidsOf ?? pidsFromProc;
    this.killRounds = options.killRounds ?? 5;
    this.settleMs = options.settleMs ?? 100;
  }

  user(agent: Agent): AgentUser | undefined {
    return this.users[agent];
  }

  async prepare(jobDir: string, workDir: string): Promise<void> {
    await mkdir(jobDir, { recursive: true, mode: 0o711 });
    // mkdir's mode is masked by the umask; set it outright.
    await chmod(jobDir, 0o711);
    await mkdir(workDir, { mode: 0o700 });
    await chmod(workDir, 0o700);
  }

  async handOver(dir: string, user: AgentUser): Promise<void> {
    await this.lchown(dir, user.uid, user.gid);
    // withFileTypes reports a symbolic link as a link, not as what it points to, so links are re-owned but never
    // followed. Nothing of the agent's runs yet: the tree is the worker's fresh clone.
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await this.handOver(path, user);
      else await this.lchown(path, user.uid, user.gid);
    }
  }

  async killAll(user: AgentUser): Promise<void> {
    for (let round = 0; round < this.killRounds; round += 1) {
      if ((await this.pidsOf(user.uid)).length === 0) return;
      // kill(-1, SIGKILL) sent *as the agent's user* reaches every process that user may signal, which is every
      // process with its uid, and nothing else. The kernel does it in one pass, so a fork during the kill is
      // caught too. Sent as root it would kill the whole container.
      // Node rather than kill(1): procps' kill reads "-1" as an option. ESRCH (nothing left) is not an error.
      await this.runAs(user, process.execPath, ["-e", KILL_ALL_SCRIPT]);
      // A killed process stays in /proc for a moment while the kernel tears it down.
      await delay(this.settleMs);
    }
    const left = await this.pidsOf(user.uid);
    if (left.length > 0) throw new Error(`Could not stop ${left.length} process(es) of ${user.name}`);
  }

  private runAs(user: AgentUser, bin: string, args: string[]): Promise<void> {
    return new Promise((resolve) => {
      const child = this.spawn(bin, args, {
        uid: user.uid,
        gid: user.gid,
        env: {},
        cwd: "/",
        stdio: "ignore",
      });
      // Whether it worked is decided by the /proc check after it, not by how this process ended.
      child.on("error", () => resolve());
      child.on("close", () => resolve());
    });
  }
}

/** Live (non-zombie) processes whose real uid is `uid`, from /proc. */
export async function pidsFromProc(uid: number): Promise<number[]> {
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const status = await readFile(join("/proc", name, "status"), "utf8").catch(() => "");
    const realUid = status.match(/^Uid:\s+(\d+)/m)?.[1];
    const state = status.match(/^State:\s+(\S)/m)?.[1];
    if (realUid === String(uid) && state !== "Z" && state !== "X") pids.push(Number(name));
  }
  return pids;
}
