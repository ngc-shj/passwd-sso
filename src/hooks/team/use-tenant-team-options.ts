"use client";

import { useCallback, useEffect, useState } from "react";
import { API_PATH } from "@/lib/constants";
import { fetchApi } from "@/lib/url-helpers";

export interface TenantTeamOption {
  id: string;
  name: string;
  slug: string;
}

function isTenantTeamOption(value: unknown): value is TenantTeamOption {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.slug === "string";
}

/** Names are not unique within a tenant; the slug tells two "Ops" apart. */
export function tenantTeamOptionLabel(team: Pick<TenantTeamOption, "name" | "slug">): string {
  return `${team.name} (${team.slug})`;
}

/** The tenant's teams, or null when the list could not be loaded. */
async function fetchTenantTeamOptions(): Promise<TenantTeamOption[] | null> {
  try {
    const res = await fetchApi(API_PATH.TENANT_TEAMS);
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return Array.isArray(data) ? data.filter(isTenantTeamOption) : null;
  } catch {
    return null;
  }
}

/**
 * Every team of the caller's tenant (GET /api/tenant/teams), for admin pick
 * lists that must offer teams the admin is not a member of. `loadFailed` lets
 * a caller say so instead of showing an empty list as if the tenant had none.
 * `reload` lets a picker refresh when it opens, so a team created or deleted
 * since the page loaded is not offered stale.
 */
export function useTenantTeamOptions() {
  const [teams, setTeams] = useState<TenantTeamOption[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);

  const apply = useCallback((loaded: TenantTeamOption[] | null) => {
    if (loaded === null) {
      setLoadFailed(true);
      return;
    }
    setTeams(loaded);
    setLoadFailed(false);
  }, []);

  const reload = useCallback(async () => {
    apply(await fetchTenantTeamOptions());
  }, [apply]);

  useEffect(() => {
    void fetchTenantTeamOptions().then(apply);
  }, [apply]);

  return { teams, loadFailed, reload };
}
