"use client";

import { useEffect, useState } from "react";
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
export function tenantTeamOptionLabel(team: TenantTeamOption): string {
  return `${team.name} (${team.slug})`;
}

/**
 * Every team of the caller's tenant (GET /api/tenant/teams), for admin pick
 * lists that must offer teams the admin is not a member of. `loadFailed` lets
 * a caller say so instead of showing an empty list as if the tenant had none.
 */
export function useTenantTeamOptions() {
  const [teams, setTeams] = useState<TenantTeamOption[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetchApi(API_PATH.TENANT_TEAMS);
        if (!res.ok) {
          setLoadFailed(true);
          return;
        }
        const data: unknown = await res.json();
        if (!Array.isArray(data)) {
          setLoadFailed(true);
          return;
        }
        setTeams(data.filter(isTenantTeamOption));
      } catch {
        setLoadFailed(true);
      }
    })();
  }, []);

  return { teams, loadFailed };
}
