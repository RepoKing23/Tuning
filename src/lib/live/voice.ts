import type { CoachEvent } from './coach';

/**
 * Spoken cues, so the driver never has to look at the screen.
 *
 * Alarms interrupt anything being said and are preceded by a tone, because
 * "knock, lift" is worthless if it waits behind "ready for pull three".
 */
export class Voice {
  enabled = true;
  private ctx: AudioContext | null = null;
  private lastText = '';
  private lastAt = 0;

  /** Must be called from a click: browsers only allow audio after a user gesture. */
  unlock(): void {
    try {
      this.ctx ??= new AudioContext();
      void this.ctx.resume();
      window.speechSynthesis?.speak(new SpeechSynthesisUtterance(''));
    } catch {
      /* no audio available; the screen still shows everything */
    }
  }

  private tone(freq: number, ms: number, at = 0) {
    if (!this.ctx) return;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.frequency.value = freq;
    o.type = 'square';
    g.gain.value = 0.15;
    o.connect(g).connect(this.ctx.destination);
    const t0 = this.ctx.currentTime + at;
    o.start(t0);
    o.stop(t0 + ms / 1000);
  }

  play(events: CoachEvent[]): void {
    if (!this.enabled || events.length === 0) return;
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
    for (const e of events) {
      // The same cue twice in two seconds is noise.
      const now = performance.now();
      if (e.text === this.lastText && now - this.lastAt < 2000) continue;
      this.lastText = e.text;
      this.lastAt = now;

      if (e.kind === 'alarm') {
        synth?.cancel();
        this.tone(1200, 120);
        this.tone(1200, 120, 0.18);
      } else if (e.text.startsWith('Full throttle')) {
        this.tone(880, 150);
      }
      if (synth) {
        const u = new SpeechSynthesisUtterance(e.text);
        u.rate = 1.1;
        synth.speak(u);
      }
    }
  }
}
