import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { supportLog } from "@/features/support/model/support-log";
import { createListeners } from "@/shared/lib/listeners";

export function createConnectionOwners() {
  const copies: symbol[] = [];
  const { subscribe, notify } = createListeners();

  function close(copy: symbol) {
    const index = copies.indexOf(copy);
    if (index < 0) return;
    copies.splice(index, 1);
    notify();
  }

  function claim(copy: symbol) {
    const index = copies.indexOf(copy);
    if (index < 0 || index === copies.length - 1) return;
    copies.splice(index, 1);
    copies.push(copy);
    notify();
  }

  return {
    subscribe,
    owns: (copy: symbol) => copies.length === 0 || copies.at(-1) === copy,
    open(copy: symbol): () => void {
      copies.push(copy);
      notify();
      return () => close(copy);
    },
    claim,
  };
}

const owners = createConnectionOwners();

export function useConnectionOwner(): { ownsConnections: boolean; claimConnections: () => void } {
  const [copy] = useState(() => Symbol());
  const ownsConnections = useSyncExternalStore(owners.subscribe, () => owners.owns(copy));
  useLayoutEffect(() => owners.open(copy), [copy]);
  useEffect(() => {
    if (ownsConnections) return;
    supportLog.add("info", "connection", "Paused: another copy of the app screens uses the connections");
    return () => supportLog.add("info", "connection", "No longer paused by another copy of the app screens");
  }, [ownsConnections]);
  const claimConnections = useCallback(() => owners.claim(copy), [copy]);
  return { ownsConnections, claimConnections };
}

export const OwnsConnectionsContext = createContext(true);

export function useOwnsConnections(): boolean {
  return useContext(OwnsConnectionsContext);
}
