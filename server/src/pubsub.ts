import type { ServerResponse } from "node:http";
import type { Environment } from "./types.js";

interface SyncSubscriber {
  res: ServerResponse;
  environmentId: string;
}

interface OfrepSubscriber {
  res: ServerResponse;
  environmentId: string;
}

/**
 * Manages live SSE subscribers for Server Sync (snapshot) and OFREP (invalidate).
 */
export class EnvironmentChangeBus {
  private readonly syncSubscribers = new Set<SyncSubscriber>();
  private readonly ofrepSubscribers = new Set<OfrepSubscriber>();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(keepaliveIntervalMs = 20_000) {
    if (keepaliveIntervalMs > 0) {
      this.keepaliveTimer = setInterval(() => {
        for (const sub of this.syncSubscribers) {
          this.safeWrite(sub.res, ": keepalive\n\n");
        }
        for (const sub of this.ofrepSubscribers) {
          this.safeWrite(sub.res, ": keepalive\n\n");
        }
      }, keepaliveIntervalMs);
      this.keepaliveTimer.unref?.();
    }
  }

  connectionCount(): number {
    return this.syncSubscribers.size + this.ofrepSubscribers.size;
  }

  addSyncSubscriber(environment: Environment, res: ServerResponse): () => void {
    const sub: SyncSubscriber = { res, environmentId: environment.id };
    this.syncSubscribers.add(sub);
    this.safeWrite(
      res,
      `event: snapshot\nid: ${environment.revision}\ndata: ${JSON.stringify(environment.document)}\n\n`
    );
    return () => {
      this.syncSubscribers.delete(sub);
    };
  }

  addOfrepSubscriber(environmentId: string, res: ServerResponse): () => void {
    const sub: OfrepSubscriber = { res, environmentId };
    this.ofrepSubscribers.add(sub);
    this.safeWrite(res, ": connected\n\n");
    return () => {
      this.ofrepSubscribers.delete(sub);
    };
  }

  publish(environment: Environment): void {
    const snapshotPayload = `event: snapshot\nid: ${environment.revision}\ndata: ${JSON.stringify(environment.document)}\n\n`;
    for (const sub of this.syncSubscribers) {
      if (sub.environmentId === environment.id) {
        this.safeWrite(sub.res, snapshotPayload);
      }
    }

    const invalidatePayload = `event: invalidate\nid: ${environment.revision}\ndata: ${JSON.stringify({ revision: environment.revision })}\n\n`;
    for (const sub of this.ofrepSubscribers) {
      if (sub.environmentId === environment.id) {
        this.safeWrite(sub.res, invalidatePayload);
      }
    }
  }

  close(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const sub of this.syncSubscribers) {
      sub.res.end();
    }
    for (const sub of this.ofrepSubscribers) {
      sub.res.end();
    }
    this.syncSubscribers.clear();
    this.ofrepSubscribers.clear();
  }

  private safeWrite(res: ServerResponse, chunk: string): void {
    try {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    } catch {
      // Ignore broken pipes; close handler removes subscriber.
    }
  }
}
