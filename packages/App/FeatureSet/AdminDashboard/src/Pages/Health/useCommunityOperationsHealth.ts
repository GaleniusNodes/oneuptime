import { CommunityOperationsHealth } from "./CommunityOperationsAnswer";
import { fetchCommunityOperationsHealth } from "./CommunityOperationsApi";
import API from "Common/UI/Utils/API/API";
import React, { useCallback, useEffect, useRef, useState } from "react";

export interface CommunityOperationsHealthState {
  health: CommunityOperationsHealth | null;
  // The friendly words of the last failed read, or "" when it did not fail.
  error: string;
  // True until the first answer (or failure) arrives.
  isLoading: boolean;
  // True while a reload runs over an answer already on screen.
  isRefreshing: boolean;
  reload: () => void;
}

/*
 * GET /community-operations/health, read when the page opens and again on
 * reload. A reload keeps the answer on screen while it runs, so Refresh
 * never blanks the page; an answer that arrives after the page closed, or
 * after a newer reload started, is dropped.
 *
 * `enabled` false (an Enterprise or Cloud server) makes no request at all.
 */
const useCommunityOperationsHealth: (
  enabled: boolean,
) => CommunityOperationsHealthState = (
  enabled: boolean,
): CommunityOperationsHealthState => {
  const [health, setHealth] = useState<CommunityOperationsHealth | null>(null);
  const [error, setError] = useState<string>("");
  const [isLoading, setIsLoading] = useState<boolean>(enabled);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const latestRequest: React.MutableRefObject<number> = useRef<number>(0);

  const load: () => Promise<void> = useCallback(async (): Promise<void> => {
    const request: number = latestRequest.current + 1;
    latestRequest.current = request;
    setIsRefreshing(true);

    try {
      const answer: CommunityOperationsHealth =
        await fetchCommunityOperationsHealth();

      if (latestRequest.current === request) {
        setHealth(answer);
        setError("");
      }
    } catch (err) {
      if (latestRequest.current === request) {
        setError(API.getFriendlyMessage(err));
      }
    } finally {
      if (latestRequest.current === request) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    load().catch(() => {
      // Said through `error`.
    });

    return () => {
      // A late answer for a closed page is dropped.
      latestRequest.current += 1;
    };
  }, [enabled, load]);

  const reload: () => void = useCallback((): void => {
    load().catch(() => {
      // Said through `error`.
    });
  }, [load]);

  return { health, error, isLoading, isRefreshing, reload };
};

export default useCommunityOperationsHealth;
