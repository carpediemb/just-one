/**
 * Procedural Web Audio API tabletop sound effects (zero external assets).
 * Includes persistent mute toggle stored in localStorage.
 */

const MUTE_KEY = 'justone_muted_v1';

class TabletopAudio {
  private ctx: AudioContext | null = null;
  private muted: boolean = false;

  constructor() {
    try {
      this.muted = localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      this.muted = false;
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public toggleMute(): boolean {
    this.muted = !this.muted;
    try {
      localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0');
    } catch {
      // ignore storage failures
    }
    if (!this.muted) {
      this.playClick();
    }
    return this.muted;
  }

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      try {
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private tone(freq: number, duration: number, type: OscillatorType, gainPeak: number, startOffset = 0): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  /** Crisp marker cap / tactile button click */
  public playClick(): void {
    this.tone(520, 0.06, 'triangle', 0.08);
  }

  /** Soft cardstock flip */
  public playCardFlip(): void {
    this.tone(290, 0.07, 'sine', 0.06, 0);
    this.tone(420, 0.08, 'triangle', 0.06, 0.04);
  }

  /** Dry-erase marker lock-in tick */
  public playClueLock(): void {
    this.tone(440, 0.08, 'triangle', 0.07, 0);
    this.tone(660, 0.1, 'sine', 0.07, 0.05);
  }

  /** Duplicate clash / dry-erase wipe */
  public playClash(): void {
    this.tone(240, 0.14, 'sawtooth', 0.05, 0);
    this.tone(175, 0.18, 'triangle', 0.06, 0.08);
  }

  /** Warm marimba chord for a correct guess */
  public playCorrect(): void {
    this.tone(523.25, 0.18, 'triangle', 0.09, 0);
    this.tone(659.25, 0.2, 'triangle', 0.09, 0.07);
    this.tone(783.99, 0.28, 'sine', 0.1, 0.14);
  }

  /** Gentle low woodblock for pass or miss */
  public playMiss(): void {
    this.tone(260, 0.15, 'triangle', 0.08, 0);
    this.tone(196, 0.24, 'sine', 0.08, 0.1);
  }

  /** Brass finale fanfare */
  public playFanfare(): void {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, idx) => {
      this.tone(n, 0.3, 'triangle', 0.09, idx * 0.09);
    });
  }
}

export const audio = new TabletopAudio();
