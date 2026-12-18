import type { Snapshot } from './domain/types.js';
import { FrontlineAuthError, type Credentials } from './scraper/frontline-http.js';
import type { SnapshotStore } from './store/snapshot.js';

export interface RefresherOptions {
  staleMs: number;
  minGapMs: number;
  now?: () => number;
}

export interface RefreshState {
  snapshot: Snapshot | null;
  refreshing: boolean;
  error: string | null;
  authError: boolean;
}

/** Bounds outbound Frontline scrapes across all users so a traffic burst cannot overwhelm Frontline or memory. */
class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

interface SingleStore {
  load(): Promise<Snapshot | null>;
  save(s: Snapshot): Promise<void>;
}

/**
 * Per-account stale-while-revalidate controller: holds the latest snapshot in memory (never credentials),
 * scrapes at most one at a time, and enforces a minimum gap between scrapes.
 */
export class Refresher {
  private snapshot: Snapshot | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private lastStart = 0;
  private error: string | null = null;
  private authError = false;
  private now: () => number;

  constructor(
    private store: SingleStore,
    private scrape: (creds: Credentials) => Promise<Snapshot>,
    private opts: RefresherOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  private async ensureLoaded() {
    if (this.loaded) return;
    this.loading ??= this.store.load()
      .then((s) => {
        this.snapshot = s;
        this.loaded = true;
      })
      .finally(() => {
        this.loading = null;
      });
    await this.loading;
  }

  private isStale() {
    if (!this.snapshot) return true;
    const scrapedMs = Date.parse(this.snapshot.scrapedAt);
    return Number.isNaN(scrapedMs) || this.now() - scrapedMs > this.opts.staleMs;
  }

  /** Start a scrape unless one is running or one started within minGapMs. */
  private start(creds: Credentials, ignoreCooldown = false): boolean {
    if (this.running) return false;
    if (!ignoreCooldown && this.now() - this.lastStart < this.opts.minGapMs) return false;
    this.lastStart = this.now();
    this.running = this.scrape(creds)
      .then(async (s) => {
        this.snapshot = s;
        this.error = null;
        this.authError = false;
        await this.store.save(s).catch((e) => console.error('snapshot save failed', e));
      })
      .catch((e: unknown) => {
        this.authError = e instanceof FrontlineAuthError;
        this.error = e instanceof Error ? e.message : String(e);
        if (!this.authError) console.error('scrape failed', e);
      })
      .finally(() => {
        this.running = null;
      });
    return true;
  }

  /** Current state; kicks off a background scrape when the data is stale or missing. */
  async get(creds: Credentials): Promise<RefreshState> {
    await this.ensureLoaded();
    if (!this.authError && this.isStale()) this.start(creds);
    return this.state();
  }

  /** User pressed Reload. */
  async force(creds: Credentials): Promise<RefreshState> {
    await this.ensureLoaded();
    this.start(creds);
    return this.state();
  }

  /** Called right after a fresh login succeeds so any previous auth error is cleared and stale data refreshes immediately. */
  async onLogin(creds: Credentials): Promise<RefreshState> {
    this.authError = false;
    this.error = null;
    await this.ensureLoaded();
    if (this.isStale()) this.start(creds, true);
    return this.state();
  }

  get busy(): boolean {
    return this.running !== null;
  }

  /** Resolves when any in-flight scrape finishes (used by tests). */
  async idle() {
    await this.running;
  }

  private state(): RefreshState {
    return { snapshot: this.snapshot, refreshing: this.running !== null, error: this.error, authError: this.authError };
  }
}

export interface RefresherPoolOptions extends RefresherOptions {
  maxAccounts?: number;
  maxConcurrentScrapes?: number;
}

/** Bounded LRU pool of per-account Refreshers with a global cap on concurrent Frontline scrapes. */
export class RefresherPool {
  private entries = new Map<string, Refresher>();
  private semaphore: Semaphore;
  private maxAccounts: number;

  constructor(
    private store: SnapshotStore,
    private scrape: (creds: Credentials) => Promise<Snapshot>,
    private opts: RefresherPoolOptions,
  ) {
    this.maxAccounts = opts.maxAccounts ?? 200;
    this.semaphore = new Semaphore(opts.maxConcurrentScrapes ?? 4);
  }

  private entry(key: string): Refresher {
    let r = this.entries.get(key);
    if (r) {
      // refresh LRU order
      this.entries.delete(key);
      this.entries.set(key, r);
      return r;
    }
    r = new Refresher(
      { load: () => this.store.load(key), save: (s) => this.store.save(key, s) },
      (creds) => this.semaphore.run(() => this.scrape(creds)),
      this.opts,
    );
    this.entries.set(key, r);
    if (this.entries.size > this.maxAccounts) {
      for (const [k, candidate] of this.entries) {
        if (k !== key && !candidate.busy) {
          this.entries.delete(k);
          break;
        }
      }
    }
    return r;
  }

  get(key: string, creds: Credentials): Promise<RefreshState> {
    return this.entry(key).get(creds);
  }

  force(key: string, creds: Credentials): Promise<RefreshState> {
    return this.entry(key).force(creds);
  }

  onLogin(key: string, creds: Credentials): Promise<RefreshState> {
    return this.entry(key).onLogin(creds);
  }

  /** Clear in-memory and persisted cached snapshot for an account (called on sign-out). */
  async forget(key: string): Promise<void> {
    this.entries.delete(key);
    await this.store.delete(key);
  }

  /** Wait for in-flight scrape(s) to settle (used by tests). */
  async idle(key?: string): Promise<void> {
    if (key) {
      await this.entries.get(key)?.idle();
      return;
    }
    await Promise.all([...this.entries.values()].map((r) => r.idle()));
  }
}
