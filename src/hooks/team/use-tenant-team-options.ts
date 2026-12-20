"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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
 * since the page loaded is not offered stale. With `enabled: false` (a picker
 * that is not shown, such as the team-scoped service-account card) nothing is
 * fetched, on mount or on reload.
 */
export function useTenantTeamOptions({ enabled = true }: { enabled?: boolean } = {}) {
  const [teams, setTeams] = useState<TenantTeamOption[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  // Only the latest load applies: the mount load and a reload on open can be
  // in flight together, and an older answer must not overwrite a newer one.
  const latestLoad = useRef(0);

  const load = useCallback(async () => {
    if (!enabled) return;
    const id = ++latestLoad.current;
    const loaded = await fetchTenantTeamOptions();
    if (id !== latestLoad.current) return;
    // A failed load drops the earlier list: offering teams the server may
    // since have deleted is what reloading is meant to stop.
    setTeams(loaded ?? []);
    setLoadFailed(loaded === null);
  }, [enabled]);

  useEffect(() => {
    void load();
  }, [load]);

  const reload = load;

  return { teams, loadFailed, reload };
}
