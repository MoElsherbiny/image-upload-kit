import { createHash, randomUUID } from 'node:crypto';
import type { Asset, Catalog } from './catalog';

export interface SyncIdentity {
  owner: string;
  destination: string;
  jobId: string;
  digest: string;
  signal: AbortSignal;
}
export interface Receipt { url: string }
export interface SyncTransport {
  /** Stable, non-secret destination identifier. Credentials must be fetched per attempt. */
  destination: string;
  send(input: SyncIdentity & { bytes: Uint8Array; type: string }): Promise<Receipt>;
  /** Return null only if the backend confirms it is safe to replay this job. */
  lookup?(input: SyncIdentity): Promise<Receipt | null>;
}
export class TransferError extends Error {
  constructor(readonly kind: 'retry' | 'reject' | 'auth', readonly retryAfterMs = 0) { super(kind); }
}
export const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function enqueue(asset: Asset, transport: SyncTransport, auto: boolean) {
  if (asset.state === 'synced') return;
  if (asset.job && asset.job.destination !== transport.destination) throw new Error('DESTINATION_CHANGED');
  if (asset.job && !auto) asset.job.auto = false;
  if (asset.state === 'sending' || asset.state === 'queued') return;
  if (asset.state === 'unconfirmed' && !transport.lookup) throw new Error('UPLOAD_UNCONFIRMED');
  asset.job ??= { id: randomUUID(), destination: transport.destination, auto, attempts: 0, next: 0 };
  asset.job.attempts = 0;
  asset.job.next = 0;
  asset.state = asset.state === 'unconfirmed' ? 'sending' : 'queued';
}

export class SyncQueue {
  private active?: { asset: Asset; controller: AbortController };
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private stopped = false;
  private paused?: string;
  constructor(
    private catalog: Catalog,
    private setup: { owner(): string | undefined; automatic(): boolean; sync?: SyncTransport; changed(): void },
  ) {}
  wake = () => {
    if (this.stopped || !this.setup.sync || this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.drain(), 0);
  };
  refresh() {
    this.paused = undefined;
    if (this.active && !this.allowed(this.active.asset)) this.active.controller.abort();
    this.wake();
  }
  cancel(id: string) {
    if (this.active?.asset.id === id) this.active.controller.abort();
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.active?.controller.abort();
  }
  private allowed(asset: Asset) {
    return !this.stopped && this.setup.owner() === asset.owner &&
      asset.job?.destination === this.setup.sync?.destination &&
      (!asset.job?.auto || this.setup.automatic());
  }
  private async drain() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      for (;;) {
        const owner = this.setup.owner();
        if (!owner || this.paused === owner || this.stopped) break;
        const asset = this.catalog.list(owner).filter(a => this.allowed(a) && a.job &&
          (a.state === 'queued' || a.state === 'sending'))
          .sort((a, b) => a.job!.next - b.job!.next)[0];
        if (!asset?.job) break;
        const delay = asset.job.next - Date.now();
        if (delay > 0) {
          this.timer = setTimeout(this.wake, Math.min(delay, 2147483647));
          break;
        }
        const controller = new AbortController();
        this.active = { asset, controller };
        await this.attempt(asset, controller.signal);
        this.active = undefined;
      }
    } catch {
      // A failed durable write must not spin or cause a second network send.
      this.paused = this.setup.owner();
    } finally {
      this.active = undefined;
      this.running = false;
    }
  }
  private async attempt(asset: Asset, signal: AbortSignal) {
    const job = asset.job!;
    const sync = this.setup.sync!;
    const identity = { owner: asset.owner, jobId: job.id, destination: job.destination, digest: asset.digest, signal };
    const update = async (fn: (row: Asset) => void) => {
      const applied = await this.catalog.change(items => {
        const row = items.find(a => a.id === asset.id && a.job?.id === job.id);
        if (!row || (row.state !== 'sending' && row.state !== 'queued')) return false;
        fn(row);
        return true;
      });
      if (applied) this.setup.changed();
      return applied;
    };
    let uncertain = asset.state === 'sending';
    let checking = uncertain;
    try {
      if (uncertain && !sync.lookup) {
        await update(row => { row.state = 'unconfirmed'; });
        return;
      }
      let result = uncertain ? await sync.lookup!(identity) : null;
      checking = false;
      if (!result) {
        uncertain = false;
        const bytes = await this.catalog.read(asset);
        if (digest(bytes) !== asset.digest) throw new Error('SOURCE_CHANGED');
        if (!this.allowed(asset) || signal.aborted) return;
        if (!await update(row => { row.state = 'sending'; })) return;
        if (!this.allowed(asset) || signal.aborted) return;
        uncertain = true;
        result = await sync.send({ ...identity, bytes, type: 'image/' + asset.data.format });
      }
      const url = new URL(result.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw new Error('INVALID_RECEIPT');
      await update(row => { row.state = 'synced'; row.remoteUrl = url.href; });
    } catch (error) {
      if (signal.aborted) return;
      const known = error instanceof TransferError;
      if (known && error.kind === 'auth') this.paused = asset.owner;
      await update(row => {
        const j = row.job!;
        if (known && error.kind === 'auth') {
          row.state = checking ? 'sending' : 'queued';
          return;
        }
        if (checking && known && error.kind === 'reject') { row.state = 'unconfirmed'; return; }
        if (known && error.kind === 'reject') { row.state = 'failed'; return; }
        if (uncertain && !sync.lookup && !known) { row.state = 'unconfirmed'; return; }
        if ((!uncertain && !known) || ++j.attempts >= 5) {
          row.state = uncertain && (checking || !known) ? 'unconfirmed' : 'failed';
          return;
        }
        row.state = uncertain && (checking || !known) ? 'sending' : 'queued';
        j.next = Date.now() + Math.max(known ? error.retryAfterMs : 0, 1000 * 2 ** j.attempts);
      });
    }
  }
}
