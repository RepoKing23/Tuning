import { NON_CHANNEL_COLUMNS } from '../log/channelMeta';
import type { LogFile } from '../log/types';
import type { LiveSample, LiveSource, LiveStatus } from './types';

/**
 * Replays a recorded log at real speed, as if it were coming off the car.
 *
 * Lets the whole live path — coach, alarms, voice, coverage — be tried at a
 * desk before it is trusted on the road.
 */
export class ReplaySource implements LiveSource {
  readonly label: string;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly log: LogFile, private readonly speed = 1) {
    this.label = `Replay · ${log.name}`;
  }

  start(onSample: (s: LiveSample) => void, onStatus: (s: LiveStatus) => void): void {
    const channels = this.log.channels.filter((c) => !NON_CHANNEL_COLUMNS.has(c.name));
    onStatus({ state: 'live', message: `Replaying ${this.log.name} at ${this.speed}×`, channels: channels.map((c) => c.name) });
    const startWall = performance.now();
    let i = 0;
    this.timer = setInterval(() => {
      const elapsed = ((performance.now() - startWall) / 1000) * this.speed;
      while (i < this.log.rowCount && this.log.time[i] <= elapsed) {
        const values: Record<string, number> = {};
        for (const ch of channels) values[ch.name] = ch.values[i];
        onSample({ t: this.log.time[i], values });
        i++;
      }
      if (i >= this.log.rowCount) {
        this.stop();
        onStatus({ state: 'ended', message: 'Replay finished.' });
      }
    }, 50);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** Default address of the cable helper (helper/tuner_link.py). */
export const HELPER_URL = 'ws://localhost:8734';

/**
 * Live data from the helper program, which owns the Tactrix cable and the
 * wideband's serial port and streams merged samples over a local WebSocket.
 *
 * Messages, one JSON object per frame:
 *   {"type":"hello","channels":["RPM",...],"source":"..."}
 *   {"type":"sample","t":12.34,"values":{"RPM":3500,...}}
 *   {"type":"status","message":"..."}   {"type":"error","message":"..."}
 */
export class HelperSource implements LiveSource {
  readonly label = 'Tactrix helper';
  private ws: WebSocket | null = null;
  private stopped = false;

  constructor(private readonly url = HELPER_URL) {}

  start(onSample: (s: LiveSample) => void, onStatus: (s: LiveStatus) => void): void {
    this.stopped = false;
    onStatus({ state: 'connecting', message: `Connecting to the helper at ${this.url}…` });
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      onStatus({ state: 'error', message: `Could not open ${this.url}: ${String(e)}` });
      return;
    }
    this.ws = ws;
    let hello = false;

    ws.onmessage = (ev) => {
      let msg: { type?: string; channels?: string[]; source?: string; message?: string; t?: number; values?: Record<string, unknown> };
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === 'hello') {
        hello = true;
        onStatus({ state: 'live', message: msg.source ?? 'Connected', channels: msg.channels ?? [] });
      } else if (msg.type === 'sample' && typeof msg.t === 'number' && msg.values) {
        const values: Record<string, number> = {};
        for (const [k, v] of Object.entries(msg.values)) values[k] = typeof v === 'number' ? v : NaN;
        onSample({ t: msg.t, values });
      } else if (msg.type === 'error') {
        onStatus({ state: 'error', message: msg.message ?? 'Helper reported an error.' });
      } else if (msg.type === 'status' && hello) {
        onStatus({ state: 'live', message: msg.message ?? '', channels: [] });
      }
    };
    ws.onerror = () => {
      if (!hello) {
        onStatus({
          state: 'error',
          message: 'No helper answering. Start tuner_link.py on this laptop (see helper/README.md), ' +
            'close EvoScan so the cable is free, then connect again.',
        });
      }
    };
    ws.onclose = () => {
      if (!this.stopped && hello) onStatus({ state: 'ended', message: 'Helper disconnected.' });
    };
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
    this.ws = null;
  }
}
