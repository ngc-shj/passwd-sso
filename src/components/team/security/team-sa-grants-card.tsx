"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { apiPath } from "@/lib/constants";
import { useSaGrantData } from "@/hooks/team/use-sa-grant-data";
import { toastApiError } from "@/lib/http/toast-api-error";
import { useTeamVault } from "@/lib/team/team-vault-context";
import { submitSaGrant } from "@/lib/team/sa-grant-client";
import { SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";
import { selectBulkRefreshGrants } from "@/lib/team/sa-grant-ui";

const STATUS_MESSAGE_KEY = {
  live: "saGrantStatusLive",
  invalidated: "saGrantStatusInvalidated",
  paused: "saGrantStatusPaused",
} as const;

/** Team settings: every machine-access grant of the team, with a bulk refresh. */
export function TeamSaGrantsCard({ teamId }: { teamId: string }) {
  const t = useTranslations("Team");
  const tApi = useTranslations("ApiErrors");
  const tCommon = useTranslations("Common");
  const { resolveTeamKey } = useTeamVault();

  const [refreshing, setRefreshing] = useState(false);

  const retryRef = useRef<() => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth(() => retryRef.current());

  const { grants, serviceAccounts, loadFailed, reload: load } = useSaGrantData(
    teamId,
    apiPath.teamSaGrants(teamId),
  );


  const bulkRows = grants ? selectBulkRefreshGrants(grants, serviceAccounts) : [];

  const handleBulkRefresh = async () => {
    setRefreshing(true);
    let done = 0;
    try {
      for (const row of bulkRows) {
        const sa = serviceAccounts.find((s) => s.id === row.serviceAccountId);
        if (!sa || !row.entryId) continue;
        try {
          const result = await submitSaGrant({
            teamId,
            entryId: row.entryId,
            serviceAccount: sa,
            // The selector only picks rows on the key the grant was wrapped to.
            pastedFingerprint: null,
            resolveKey: (version) => resolveTeamKey(teamId, version),
            onStepUp: inlineReauth.triggerOnStaleError,
            stepUpArg: undefined,
          });
          if (result.kind === "stepUp") return;
          if (result.kind === "failed") {
            await toastApiError(result.res, tApi);
            continue;
          }
          done += 1;
        } catch {
          // This row stays invalidated; the next rows are still tried.
        }
      }
      toast.success(t("saGrantBulkDone", { done, total: bulkRows.length }));
      await load();
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    retryRef.current = handleBulkRefresh;
  });

  return (
    <div className="space-y-3" data-testid="team-sa-grants-card">
      <RecentSessionRequiredDialog
        {...inlineReauth.recentSessionDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <PasskeyReauthDialog
        {...inlineReauth.reauthDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <div>
        <h3 className="text-sm font-medium">{t("saGrantListTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t("saGrantListDesc")}</p>
      </div>

      {loadFailed ? (
        <p className="text-sm text-destructive">{t("saGrantLoadFailed")}</p>
      ) : grants === null ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : grants.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("saGrantListEmpty")}</p>
      ) : (
        <>
          <ul className="space-y-1">
            {grants.map((g) => (
              <li key={g.id} className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm" data-testid="team-sa-grant-row">
                <span className="truncate">
                  {g.serviceAccountName}
                  <span className="ml-2 font-mono text-xs text-muted-foreground">
                    {t("saGrantListEntry", { id: (g.entryId ?? "").slice(0, 8) })}
                  </span>
                </span>
                <Badge variant={g.status === SA_GRANT_STATUS.LIVE ? "default" : "secondary"} className="shrink-0">
                  {t(STATUS_MESSAGE_KEY[g.status])}
                </Badge>
              </li>
            ))}
          </ul>
          <div className="space-y-1">
            <Button
              size="sm"
              variant="outline"
              onClick={handleBulkRefresh}
              disabled={refreshing || bulkRows.length === 0}
            >
              {refreshing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("saGrantBulkRefresh", { count: bulkRows.length })}
            </Button>
            <p className="text-xs text-muted-foreground">{t("saGrantBulkHelp")}</p>
          </div>
        </>
      )}
    </div>
  );
}
