import type { ServerResponse } from 'http';
import { v4 as uuidv4 } from 'uuid';

interface Client {
  id: string;
  res: ServerResponse;
}

class RealtimeService {
  private clients: Map<string, Client> = new Map();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pending: Map<string, { event: string; payload: unknown }> = new Map();
  private flushTimer: NodeJS.Timeout | null = null;

  addClient(res: ServerResponse): string {
    const id = uuidv4();
    const client: Client = { id, res };
    this.clients.set(id, client);

    // Send initial event
    this.sendRaw(res, `event: connected\n` + `data: ${JSON.stringify({ id, ts: Date.now() })}\n\n`);

    // Ensure heartbeats are running
    this.ensureHeartbeat();

    return id;
  }

  removeClient(id: string) {
    const c = this.clients.get(id);
    if (c) {
      try { c.res.end(); } catch {}
      this.clients.delete(id);
    }
    if (this.clients.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  broadcast(event: string, payload: unknown) {
    if (this.clients.size === 0) return;
    // Coalesce bursts: the same write often arrives twice (model hook +
    // DB NOTIFY trigger) and bulk writes fire many events at once.
    // Collapse to one event per entity per 300ms window, latest payload
    // wins. Event names/payloads are unchanged for the frontend.
    const p: any = payload && typeof payload === 'object' ? payload : {};
    const entityKey = String(p.id || p.matchId || p.leagueId || p.playerId || '');
    this.pending.set(`${event}:${entityKey}`, { event, payload });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushPending(), 300);
      if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
    }
  }

  private flushPending() {
    this.flushTimer = null;
    const batch = Array.from(this.pending.values());
    this.pending.clear();
    if (this.clients.size === 0) return;
    for (const { event, payload } of batch) {
      const line = `event: ${event}\n` + `data: ${JSON.stringify({ payload, ts: Date.now() })}\n\n`;
      for (const { res } of this.clients.values()) {
        this.sendRaw(res, line);
      }
    }
  }

  private ensureHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const { res } of this.clients.values()) {
        // comment line (keeps connection alive behind some proxies)
        this.sendRaw(res, `: ping ${Date.now()}\n\n`);
      }
    }, 15000);
  }

  private sendRaw(res: ServerResponse, chunk: string) {
    try {
      res.write(chunk);
    } catch {}
  }
}

export const realtime = new RealtimeService();
