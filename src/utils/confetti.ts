/**
 * Lightweight canvas confetti: pieces spawn above the viewport and fall down,
 * leaving the screen at the bottom — nothing accumulates or stays lying around.
 * Colors are read from the active theme's accent CSS variables on every burst,
 * so theme switches apply without a reload.
 */

interface Piece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  w: number;
  h: number;
  angle: number;
  vr: number;
  swayPhase: number;
  swayFreq: number;
  swayAmp: number;
  color: string;
  circle: boolean;
}

export interface ConfettiEngine {
  burst: (count?: number) => void;
  dispose: () => void;
}

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb | null {
  const m = hex.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toCss(c: Rgb): string {
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function readVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Accent-derived palette: accent, hover, and light/dark tints of both. */
export function confettiPalette(): string[] {
  const fallback: Rgb = [15, 159, 154];
  const accent = hexToRgb(readVar('--color-accent')) ?? fallback;
  const hover = hexToRgb(readVar('--color-accent-hover')) ?? accent;
  const white: Rgb = [255, 255, 255];
  const black: Rgb = [0, 0, 0];
  return [
    toCss(accent),
    toCss(hover),
    toCss(mix(accent, white, 0.35)),
    toCss(mix(accent, white, 0.65)),
    toCss(mix(hover, white, 0.3)),
    toCss(mix(accent, black, 0.25)),
  ];
}

export function createConfettiEngine(canvas: HTMLCanvasElement): ConfettiEngine {
  const ctx = canvas.getContext('2d');
  if (!ctx) return { burst: () => {}, dispose: () => {} };

  let pieces: Piece[] = [];
  let raf = 0;
  let last = 0;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const resize = () => {
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener('resize', resize);

  const step = (ts: number) => {
    raf = 0;
    const dt = Math.min((ts - last) / 1000, 0.05) || 0.016;
    last = ts;
    const w = window.innerWidth;
    const h = window.innerHeight;
    ctx.clearRect(0, 0, w, h);
    // Pieces that leave the bottom are dropped: the confetti falls through, never piles up.
    pieces = pieces.filter((p) => p.y < h + 40);
    for (const p of pieces) {
      p.vy = Math.min(p.vy + 320 * dt, 520); // gravity, capped terminal velocity
      p.y += p.vy * dt;
      p.x += p.vx * dt + Math.sin((ts / 1000) * p.swayFreq + p.swayPhase) * p.swayAmp * dt;
      p.angle += p.vr * dt;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.angle);
      ctx.fillStyle = p.color;
      if (p.circle) {
        ctx.beginPath();
        ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      }
      ctx.restore();
    }
    if (pieces.length > 0) raf = requestAnimationFrame(step);
  };

  const burst = (count = 150) => {
    const w = window.innerWidth;
    const colors = confettiPalette();
    for (let i = 0; i < count; i++) {
      pieces.push({
        x: Math.random() * w,
        // Stagger spawn above the top edge so the burst reads as raining from above.
        y: -20 - Math.random() * 140,
        vx: (Math.random() - 0.5) * 60,
        vy: 40 + Math.random() * 140,
        w: 6 + Math.random() * 6,
        h: 8 + Math.random() * 8,
        angle: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 6,
        swayPhase: Math.random() * Math.PI * 2,
        swayFreq: 1.5 + Math.random() * 2.5,
        swayAmp: 30 + Math.random() * 50,
        color: colors[(Math.random() * colors.length) | 0],
        circle: Math.random() < 0.3,
      });
    }
    if (!raf) {
      last = performance.now();
      raf = requestAnimationFrame(step);
    }
  };

  const dispose = () => {
    window.removeEventListener('resize', resize);
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    pieces = [];
  };

  return { burst, dispose };
}
