import type { StorageService } from '../storage/StorageService';
import type { NetworkService, RequestOptions } from './NetworkService';

export interface QueuedRequest {
  id: string;
  options: RequestOptions;
  queuedAt: string;
  endpoint: string;
}

const MAX_QUEUE_SIZE = 100;

/**
 * Persists failed network requests to MMKV. Drains FIFO on connectivity restore.
 * Deduplicates by request key (method + url + body hash).
 */
export class OfflineQueue {
  constructor(
    private readonly storage: StorageService,
    private readonly network: NetworkService,
  ) {}

  enqueue(request: RequestOptions, endpoint: string): void {
    const queue = this.loadQueue();
    const id = this.getRequestKey(request);

    // Deduplication: skip if already queued
    if (queue.some((item) => item.id === id)) {
      return;
    }

    // Enforce max size — drop oldest if full
    if (queue.length >= MAX_QUEUE_SIZE) {
      queue.shift();
    }

    queue.push({
      id,
      options: request,
      queuedAt: new Date().toISOString(),
      endpoint,
    });

    this.saveQueue(queue);
  }

  /**
   * @param apiHost The configUrl host. A queued request whose URL is not on `https://{apiHost}/` is
   *   dropped unsent, with a warning (TRUST-3290): before that fix the URL came from the config's `privacyDomain`, so a
   *   forged config could have queued requests to another host.
   */
  async drain(apiHost: string): Promise<{ success: number; failed: number }> {
    const queue = this.loadQueue();
    if (queue.length === 0) {
      return { success: 0, failed: 0 };
    }

    let success = 0;
    let failed = 0;
    const remaining: QueuedRequest[] = [];

    for (const item of queue) {
      if (!item.options.url.toLowerCase().startsWith(`https://${apiHost}/`)) {
        // eslint-disable-next-line no-console -- no logger in this SDK; the host app should see this
        console.warn(
          `[DataGrailConsent] Dropped a queued ${item.endpoint} request that was not for the configUrl host "${apiHost}".`,
        );
        continue;
      }
      try {
        const response = await this.network.request(item.options);
        if (response.status >= 200 && response.status < 300) {
          success++;
        } else if (response.status >= 500) {
          // Server error — keep in queue for next drain
          remaining.push(item);
          failed++;
        } else {
          // 4xx — discard (will never succeed on retry)
          success++; // count as "processed" (removed from queue)
        }
      } catch {
        // Network error — keep in queue
        remaining.push(item);
        failed++;
      }
    }

    this.saveQueue(remaining);
    return { success, failed };
  }

  getPendingCount(): number {
    return this.loadQueue().length;
  }

  private getRequestKey(request: RequestOptions): string {
    const method = request.method ?? 'GET';
    const bodyHash = request.body ? simpleHash(request.body) : '';
    return `${method}:${request.url}:${bodyHash}`;
  }

  private loadQueue(): QueuedRequest[] {
    const events = this.storage.loadPendingEvents();
    return events.filter(isQueuedRequest);
  }

  private saveQueue(queue: QueuedRequest[]): void {
    this.storage.savePendingEvents(queue);
  }
}

/**
 * Type guard for stored queue items — drops malformed entries instead of
 * letting them poison-pill drain() (a bad `.options` would make
 * `network.request()` throw, and the catch in drain() would requeue it forever).
 */
function isQueuedRequest(item: unknown): item is QueuedRequest {
  if (typeof item !== 'object' || item === null) {
    return false;
  }
  const candidate = item as Record<string, unknown>;
  if (typeof candidate.id !== 'string') {
    return false;
  }
  if (typeof candidate.queuedAt !== 'string') {
    return false;
  }
  if (typeof candidate.endpoint !== 'string') {
    return false;
  }
  if (typeof candidate.options !== 'object' || candidate.options === null) {
    return false;
  }
  const options = candidate.options as Record<string, unknown>;
  if (typeof options.url !== 'string') {
    return false;
  }
  return true;
}

/**
 * Simple string hash for deduplication. Not cryptographic.
 */
function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    // Classic 32-bit rolling string hash; the shift is load-bearing arithmetic.
    // eslint-disable-next-line no-bitwise
    hash = (hash << 5) - hash + char;
    // Mask coerces the accumulator back to a 32-bit signed integer.
    // eslint-disable-next-line no-bitwise
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(36);
}
