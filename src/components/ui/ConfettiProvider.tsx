import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { ConfettiContext, type ConfettiApi } from '../../hooks/useConfetti';
import { createConfettiEngine } from '../../utils/confetti';
import { useSettings } from '../../hooks/useSettings';

/**
 * Global confetti overlay: one full-viewport canvas above all content
 * (pointer-events-none), so any trigger can fire a burst via useConfetti().
 */
export default function ConfettiProvider({ children }: { children: ReactNode }) {
  const { settings } = useSettings();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<ReturnType<typeof createConfettiEngine> | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    const engine = createConfettiEngine(canvasRef.current);
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  const celebrate = useCallback(() => {
    if (!settings.celebrationsEnabled) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    engineRef.current?.burst();
  }, [settings.celebrationsEnabled]);

  const api = useMemo<ConfettiApi>(() => ({ celebrate }), [celebrate]);

  return (
    <ConfettiContext.Provider value={api}>
      {children}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[80] h-full w-full"
      />
    </ConfettiContext.Provider>
  );
}
