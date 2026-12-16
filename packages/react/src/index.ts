import {
  PallattuWebClient,
  type PallattuWebClientOptions,
} from "@pallattu/flags-web";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";

const FlagsContext = createContext<PallattuWebClient | null>(null);

export interface FlagsProviderProps {
  client?: PallattuWebClient;
  options?: PallattuWebClientOptions;
  children?: ReactNode;
}

/** Provides a PallattuWebClient instance to descendant React components. */
export function FlagsProvider({ client, options, children }: FlagsProviderProps) {
  const resolvedClient = useMemo(
    () => client ?? new PallattuWebClient(options),
    [client, options]
  );

  useEffect(() => {
    const ownsClient = client === undefined;
    return () => {
      if (ownsClient) {
        resolvedClient.close();
      }
    };
  }, [client, resolvedClient]);

  return createElement(FlagsContext.Provider, { value: resolvedClient }, children);
}

/** Returns the active PallattuWebClient from FlagsProvider context. */
export function useFlagsClient(): PallattuWebClient {
  const client = useContext(FlagsContext);
  if (!client) {
    throw new Error("useFlagsClient must be used inside a <FlagsProvider>.");
  }
  return client;
}

function useSubscribedFlag<T>(
  selector: (client: PallattuWebClient) => T
): T {
  const client = useFlagsClient();
  return useSyncExternalStore(
    (onStoreChange) => client.on("change", () => onStoreChange()),
    () => selector(client),
    () => selector(client)
  );
}

/** Subscribes to a boolean flag value using useSyncExternalStore. */
export function useBooleanFlag(flagKey: string, defaultValue: boolean): boolean {
  return useSubscribedFlag((client) => client.getBooleanValue(flagKey, defaultValue));
}

/** Subscribes to a string flag value using useSyncExternalStore. */
export function useStringFlag(flagKey: string, defaultValue: string): string {
  return useSubscribedFlag((client) => client.getStringValue(flagKey, defaultValue));
}

/** Subscribes to a number flag value using useSyncExternalStore. */
export function useNumberFlag(flagKey: string, defaultValue: number): number {
  return useSubscribedFlag((client) => client.getNumberValue(flagKey, defaultValue));
}

/** Subscribes to an object flag value using useSyncExternalStore. */
export function useObjectFlag<T extends Record<string, unknown> | unknown[]>(
  flagKey: string,
  defaultValue: T
): T {
  return useSubscribedFlag((client) => client.getObjectValue(flagKey, defaultValue));
}
