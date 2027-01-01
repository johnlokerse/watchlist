import { useState, useEffect } from 'react';

interface AiStatus {
  enabled: boolean;
}

/**
 * Fetches whether AI features (Copilot SDK chat, recaps) are enabled on the server.
 * Returns `null` while loading, then `true`/`false` once the status is known.
 * Defaults to `false` on fetch failure (safe: hides AI UI rather than showing broken UI).
 */
export function useAiStatus(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/ai/status')
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to fetch AI status (${r.status})`);
        return r.json() as Promise<AiStatus>;
      })
      .then((data) => {
        if (active) setEnabled(data.enabled === true);
      })
      .catch(() => {
        if (active) setEnabled(false);
      });
    return () => { active = false; };
  }, []);

  return enabled;
}
