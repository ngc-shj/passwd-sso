"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { apiPath } from "@/lib/constants";
import { useSaGrantData } from "@/hooks/team/use-sa-grant-data";
import { toastApiError } from "@/lib/http/toast-api-error";
import { useTeamVault } from "@/lib/team/team-vault-context";
import { submitSaGrant } from "@/lib/team/sa-grant-client";
import { SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";
import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
} from "@/lib/crypto/crypto-sa-grant";
import {
  fingerprintPasteMatches,
  selectBulkRefreshGroups,
  type BulkRefreshGroup,
} from "@/lib/team/sa-grant-ui";

const STATUS_MESSAGE_KEY = {
  live: "saGrantStatusLive",
  invalidated: "saGrantStatusInvalidated",
  paused: "saGrantStatusPaused",
} as const;

/**
 * Team settings: every machine-access grant of the team, with a bulk refresh
 * per service account. Each refresh needs the fingerprint printed on that
 * host, pasted once for all of its grants.
 */
export function TeamSaGrantsCard({ teamId }: { teamId: string }) {
  const t = useTranslations("Team");
  const tApi = useTranslations("ApiErrors");
  const tCommon = useTranslations("Common");
  const { resolveTeamKey } = useTeamVault();

  const [refreshingSaId, setRefreshingSaId] = useState<string | null>(null);
  const [pasted, setPasted] = useState<Record<string, string>>({});
  // Browser-computed fingerprints, keyed by the served key they were computed
  // from; null when that key could not be parsed.
  const [computed, setComputed] = useState<Record<string, { key: string; fingerprint: string | null }>>({});

  const retryRef = useRef<() => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth(() => retryRef.current());

  const { grants, serviceAccounts, loadFailed, reload: load } = useSaGrantData(
    teamId,
    apiPath.teamSaGrants(teamId),
  );

  const groups = grants ? selectBulkRefreshGroups(grants, serviceAccounts) : [];

  const keysToFingerprint = groups
    .map((g) => [g.serviceAccount.id, g.serviceAccount.ecdhPublicKey] as const)
    .filter((pair): pair is readonly [string, string] => pair[1] !== null);
  const keysSignature = JSON.stringify(keysToFingerprint);
  useEffect(() => {
    let cancelled = false;
    for (const [saId, key] of JSON.parse(keysSignature) as [string, string][]) {
      canonicalEcPublicJwk(key)
        .then((canonical) => saPublicKeyFingerprint(canonical))
        .then(
          (fingerprint) => {
            if (!cancelled) setComputed((prev) => ({ ...prev, [saId]: { key, fingerprint } }));
          },
          () => {
            if (!cancelled) setComputed((prev) => ({ ...prev, [saId]: { key, fingerprint: null } }));
          },
        );
    }
    return () => {
      cancelled = true;
    };
  }, [keysSignature]);

  const computedFor = (group: BulkRefreshGroup) => {
    const entry = computed[group.serviceAccount.id];
    return entry && entry.key === group.serviceAccount.ecdhPublicKey ? entry : null;
  };
  const computedFingerprint = (group: BulkRefreshGroup): string | null =>
    computedFor(group)?.fingerprint ?? null;

  const handleRefreshGroup = async (group: BulkRefreshGroup) => {
    const sa = group.serviceAccount;
    const paste = pasted[sa.id] ?? "";
    if (!fingerprintPasteMatches(paste, computedFingerprint(group))) return;
    setRefreshingSaId(sa.id);
    let done = 0;
    try {
      for (const row of group.grants) {
        if (!row.entryId) continue;
        try {
          const result = await submitSaGrant({
            teamId,
            entryId: row.entryId,
            serviceAccount: sa,
            pastedFingerprint: paste,
            resolveKey: (version) => resolveTeamKey(teamId, version),
            onStepUp: inlineReauth.triggerOnStaleError,
            stepUpArg: undefined,
          });
          if (result.kind === "stepUp") {
            retryRef.current = () => handleRefreshGroup(group);
            return;
          }
          if (result.kind === "failed") {
            await toastApiError(result.res, tApi);
            continue;
          }
          done += 1;
        } catch {
          // This row stays invalidated; the next rows are still tried.
        }
      }
      toast.success(t("saGrantBulkDone", { done, total: group.grants.length }));
      setPasted((prev) => ({ ...prev, [sa.id]: "" }));
      await load();
    } finally {
      setRefreshingSaId(null);
    }
  };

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
          {groups.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">{t("saGrantBulkHelp")}</p>
              {groups.map((group) => {
                const sa = group.serviceAccount;
                const inputId = `sa-grant-bulk-fingerprint-${sa.id}`;
                const paste = pasted[sa.id] ?? "";
                const matches = fingerprintPasteMatches(paste, computedFingerprint(group));
                const keyInvalid = computedFor(group)?.fingerprint === null;
                return (
                  <div key={sa.id} className="space-y-2 rounded-md border p-2" data-testid="team-sa-grant-bulk-group">
                    <Label htmlFor={inputId} className="text-sm">
                      {sa.name} — {t("saGrantPasteLabel")}
                    </Label>
                    <Input
                      id={inputId}
                      value={paste}
                      onChange={(e) => setPasted((prev) => ({ ...prev, [sa.id]: e.target.value }))}
                      placeholder={t("saGrantPastePlaceholder")}
                      className="font-mono text-xs"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={refreshingSaId !== null}
                    />
                    {keyInvalid ? (
                      <p className="text-xs text-destructive">{t("saGrantInvalidKey")}</p>
                    ) : (
                      paste.trim() !== "" &&
                      !matches && <p className="text-xs text-destructive">{t("saGrantPasteMismatch")}</p>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleRefreshGroup(group)}
                      disabled={refreshingSaId !== null || !matches}
                    >
                      {refreshingSaId === sa.id && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      {t("saGrantBulkRefresh", { count: group.grants.length })}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
