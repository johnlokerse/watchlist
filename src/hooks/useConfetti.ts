import { createContext, useContext } from 'react';

export interface ConfettiApi {
  /**
   * Fire a confetti burst from the top of the screen.
   * No-op when the Celebrations setting is off or the user requests reduced motion.
   */
  celebrate: () => void;
}

export const ConfettiContext = createContext<ConfettiApi>({ celebrate: () => {} });

export function useConfetti(): ConfettiApi {
  return useContext(ConfettiContext);
}
