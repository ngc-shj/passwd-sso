"use client";

import { useCallback, useEffect, useState } from "react";
import { apiPath } from "@/lib/constants";
import { fetchApi } from "@/lib/url-helpers";
import type { SaGrantRow, TeamServiceAccount } from "@/lib/team/sa-grant-ui";

/**
 * A team's service-account grants (from `grantsUrl`: the team-wide or one
 * entry's list) and the team's service accounts, loaded together. `grants` is
 * null until the first load; a failed load sets `loadFailed`.
 */
export function useSaGrantData(teamId: string, grantsUrl: string, enabled = true) {
  const [grants, setGrants] = useState<SaGrantRow[] | null>(null);
  const [serviceAccounts, setServiceAccounts] = useState<TeamServiceAccount[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);

  const reload = useCallback(
    () =>
      Promise.all([fetchApi(grantsUrl), fetchApi(apiPath.teamServiceAccounts(teamId))])
        .then(async ([grantsRes, saRes]) => {
          if (!grantsRes.ok || !saRes.ok) {
            setLoadFailed(true);
            return;
          }
          const grantsBody = (await grantsRes.json()) as { grants?: SaGrantRow[] };
          const saBody = (await saRes.json()) as { serviceAccounts?: TeamServiceAccount[] };
          setGrants(grantsBody.grants ?? []);
          setServiceAccounts(saBody.serviceAccounts ?? []);
          setLoadFailed(false);
        })
        .catch(() => setLoadFailed(true)),
    [teamId, grantsUrl],
  );

  useEffect(() => {
    if (enabled) reload();
  }, [enabled, reload]);

  return { grants, serviceAccounts, loadFailed, reload };
}
