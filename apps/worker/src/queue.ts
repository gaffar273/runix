export type Job = { id: string; deploymentId: string };
/** busy: the project has another build running, so this one has to wait. */
export type Outcome = "done" | "busy";

/**
 * Runs up to `limit` jobs at a time. A job whose project is busy steps aside for the others and
 * is offered again when any job finishes, or after `retryMs` (its project may be building in
 * another worker).
 */
export class BuildQueue {
  private active = new Map<string, Promise<void>>();
  private waiting = new Map<string, { job: Job; retryAt: number }>();
  private stopped = false;
  private wake: (() => void)[] = [];

  constructor(readonly limit: number, private run: (job: Job) => Promise<Outcome>, private retryMs = 2000) {}

  /** Jobs this queue already has are ignored: Redis hands out a message again when it is not acknowledged for long. */
  add(job: Job) {
    if (this.active.has(job.id) || this.waiting.has(job.id)) return;
    this.waiting.set(job.id, { job, retryAt: 0 });
    this.pump();
  }

  /** Starts the jobs that are due, as far as there is room. */
  pump() {
    for (const [id, entry] of this.waiting) {
      if (this.stopped || this.active.size >= this.limit) return;
      if (entry.retryAt > Date.now()) continue;
      this.waiting.delete(id);
      this.active.set(id, this.work(entry.job));
    }
  }

  private async work(job: Job) {
    let outcome: Outcome = "busy";
    try {
      outcome = await this.run(job);
    } catch (error) {
      // Not even started, for example because Postgres is down: try again later.
      console.error(`Could not start deployment ${job.deploymentId}:`, (error as Error).message);
    }
    this.active.delete(job.id);
    if (outcome === "busy") this.waiting.set(job.id, { job, retryAt: Date.now() + this.retryMs });
    // What this job held up can go now.
    else for (const entry of this.waiting.values()) entry.retryAt = 0;
    this.pump();
    for (const wake of this.wake.splice(0)) wake();
  }

  /** Room for a job nobody has asked for yet. Waiting jobs do not take a place. */
  get free() { return this.active.size < this.limit && this.waiting.size < 100; }
  get idle() { return this.waiting.size === 0; }

  /** Resolves when a job finishes, or after `ms`. */
  async change(ms: number) {
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>(resolve => {
      this.wake.push(resolve);
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
    this.pump();
  }

  /** Starts nothing more, waits for the running jobs and returns those that never started. */
  async stop() {
    this.stopped = true;
    while (this.active.size) await Promise.all(this.active.values());
    return [...this.waiting.values()].map(entry => entry.job);
  }
}
