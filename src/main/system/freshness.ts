import { PARSER_VERSION } from "../../shared/system-graph";
import type { RepoRecord } from "../db";
import { runArgv } from "../../tools/process";

export type GitSnap = {
  head: string | null;
  dirty: boolean;
  git: boolean;
};

const CHECK_MS = 5_000;
const POLL_MS = 60_000;

export async function gitSnapshot(root: string): Promise<GitSnap> {
  try {
    const head = await runArgv("git", ["rev-parse", "HEAD"], root, 5000);
    if (head.code !== 0) return { head: null, dirty: false, git: false };
    const sha = head.stdout.trim();
    if (!sha) return { head: null, dirty: false, git: false };
    const status = await runArgv("git", ["status", "--porcelain", "--untracked-files=no"], root, 5000);
    return { head: sha, dirty: status.code === 0 && status.stdout.trim().length > 0, git: true };
  } catch {
    return { head: null, dirty: false, git: false };
  }
}

/**
 * Git checks are cached for five seconds. A change waits for the debounce, then the service
 * reparses that repository. The timer is unref'd so a test process can exit.
 */
export class FreshnessQueue {
  private readonly cache = new Map<string, { at: number; snap: GitSnap }>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private poll: NodeJS.Timeout | null = null;

  constructor(
    private readonly debounceMs: number,
    private readonly repos: () => RepoRecord[],
    private readonly onIndex: (repoId: string) => void,
  ) {}

  start(): void {
    if (this.poll) return;
    this.poll = setInterval(() => {
      void this.checkAll();
    }, POLL_MS);
    this.poll.unref?.();
  }

  stop(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  noteFocus(): void {
    void this.checkAll();
  }

  async snapshot(root: string, fresh = false): Promise<GitSnap> {
    const hit = this.cache.get(root);
    if (!fresh && hit && Date.now() - hit.at < CHECK_MS) return hit.snap;
    const snap = await gitSnapshot(root);
    this.cache.set(root, { at: Date.now(), snap });
    return snap;
  }

  async checkAll(): Promise<void> {
    for (const repo of this.repos()) {
      const snap = await this.snapshot(repo.root);
      const changed =
        Boolean(repo.indexedAt) &&
        (snap.head !== repo.headSha || snap.dirty !== repo.dirty || repo.parserVersion !== PARSER_VERSION);
      if (changed && repo.indexStatus !== "indexing") this.schedule(repo.id);
    }
  }

  /** Index soon. Repeated calls for the same repository share one timer. */
  schedule(repoId: string): void {
    const existing = this.timers.get(repoId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(repoId);
      this.onIndex(repoId);
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(repoId, timer);
  }
}
