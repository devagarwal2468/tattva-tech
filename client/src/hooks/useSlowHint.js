import { useEffect, useState } from 'react';

// True once `active` has stayed true for `delayMs`. Used to explain a slow first answer:
// the free backend sleeps when idle and needs up to about a minute to wake up.
export default function useSlowHint(active, delayMs = 5000) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) {
      setSlow(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setSlow(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);
  return slow;
}

export const WAKING_MESSAGE = 'Our server is waking up. The first request can take up to a minute, please wait.';
