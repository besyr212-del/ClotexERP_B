type BranchSessionResetListener = (newEpoch: number) => void;

let sessionEpoch = 1;
const listeners = new Set<BranchSessionResetListener>();

export function getBranchCurrencySessionEpoch(): number {
  return sessionEpoch;
}

export function invalidateBranchCurrencySession(): number {
  sessionEpoch += 1;
  const epoch = sessionEpoch;
  for (const listener of Array.from(listeners)) {
    listener(epoch);
  }
  return epoch;
}

export function onBranchCurrencySessionReset(listener: BranchSessionResetListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
