"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { apiPath } from "@/lib/constants";
import { fetchApi } from "@/lib/url-helpers";
import { SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";
import type { SaGrantRow } from "@/lib/team/sa-grant-ui";

interface SaLiveGrantsNoticeProps {
  teamId: string;
  /** Which action the notice sits in: key rotation or member removal. */
  context: "rotation" | "removal";
}

/**
 * The count of live machine-access grants, with a note that the action alone
 * does not invalidate them. Rendered inside a dialog, so it reads on open; a
 * failed read or a zero count renders nothing.
 */
export function SaLiveGrantsNotice({ teamId, context }: SaLiveGrantsNoticeProps) {
  const t = useTranslations("Team");
  const [count, setCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchApi(apiPath.teamSaGrants(teamId));
        if (!res.ok) return;
        const body = (await res.json()) as { grants?: Pick<SaGrantRow, "status">[] };
        const live = (body.grants ?? []).filter((g) => g.status === SA_GRANT_STATUS.LIVE).length;
        if (!cancelled) setCount(live);
      } catch {
        // The notice is informational; the action does not depend on it.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [teamId]);

  if (count === 0) return null;
  return (
    <p
      className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
      data-testid="sa-live-grants-notice"
    >
      {t(context === "rotation" ? "saGrantLiveNotice" : "saGrantLiveNoticeRemoval", { count })}
    </p>
  );
}
