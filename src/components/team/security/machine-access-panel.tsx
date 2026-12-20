"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Bot, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { CopyButton } from "@/components/passwords/shared/copy-button";
import { SaGrantDialog } from "@/components/team/security/sa-grant-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { apiPath, isTeamAdminRole, TEAM_PERMISSION, TEAM_ROLE } from "@/lib/constants";
import { hasTeamPermission } from "@/lib/auth/access/team-permissions";
import { useActiveVault } from "@/lib/vault/active-vault-context";
import { fetchApi } from "@/lib/url-helpers";
import { useSaGrantData } from "@/hooks/team/use-sa-grant-data";
import { handleStepUpError } from "@/lib/http/handle-step-up-error";
import { toastApiError } from "@/lib/http/toast-api-error";
import { displayFingerprint, type SaGrantRow } from "@/lib/team/sa-grant-ui";
import { SA_GRANT_REASON, SA_GRANT_STATUS, type SaGrantReason } from "@/lib/team/sa-grant-status";

interface MachineAccessPanelProps {
  teamId: string;
  entryId: string;
}

/** Message key per grant reason; a reason added to the adjudicator without one does not compile. */
const REASON_MESSAGE_KEY: Record<SaGrantReason, string> = {
  [SA_GRANT_REASON.ITEM_KEY_CHANGED]: "saGrantReasonItemKeyChanged",
  [SA_GRANT_REASON.SA_KEY_CHANGED]: "saGrantReasonSaKeyChanged",
  [SA_GRANT_REASON.ITEM_KEY_MISMATCH]: "saGrantReasonItemKeyMismatch",
  [SA_GRANT_REASON.SA_KEY_MISMATCH]: "saGrantReasonSaKeyMismatch",
  [SA_GRANT_REASON.SA_KEY_MISSING]: "saGrantReasonSaKeyMissing",
  [SA_GRANT_REASON.SA_INACTIVE]: "saGrantReasonSaInactive",
  [SA_GRANT_REASON.ENTRY_TRASHED]: "saGrantReasonEntryTrashed",
};

const STATUS_MESSAGE_KEY = {
  live: "saGrantStatusLive",
  invalidated: "saGrantStatusInvalidated",
  paused: "saGrantStatusPaused",
} as const;

/** Team entry detail: service-account grants of this entry (OWNER/ADMIN only). */
export function MachineAccessPanel({ teamId, entryId }: MachineAccessPanelProps) {
  const t = useTranslations("Team");
  const tApi = useTranslations("ApiErrors");
  const tCommon = useTranslations("Common");

  // The routes require TEAM_UPDATE; the role comes from the active team vault
  // and an unknown role shows nothing.
  const activeVault = useActiveVault();
  const teamRole =
    activeVault?.type === "team" && activeVault.teamId === teamId
      ? Object.values(TEAM_ROLE).find((r) => r === activeVault.teamRole)
      : undefined;
  const canManage = !!teamRole && hasTeamPermission(teamRole, TEAM_PERMISSION.TEAM_UPDATE);

  const allGrantedNoteId = useId();
  const [grantOpen, setGrantOpen] = useState(false);
  const [refreshTarget, setRefreshTarget] = useState<SaGrantRow | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<SaGrantRow | null>(null);

  const retryRef = useRef<(grant: SaGrantRow) => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth<SaGrantRow>((grant) => retryRef.current(grant));

  const { grants, serviceAccounts, loadFailed, reload: load } = useSaGrantData(
    teamId,
    apiPath.teamPasswordSaGrants(teamId, entryId),
    canManage,
  );


  const handleRevoke = async (grant: SaGrantRow) => {
    try {
      // @stepup id:team-entry-sa-grant-delete
      const res = await fetchApi(apiPath.teamPasswordSaGrantById(teamId, entryId, grant.id), {
        method: "DELETE",
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, grant)) return;
        await toastApiError(res, tApi);
        return;
      }
      toast.success(t("saGrantRevoked"));
      setRevokeTarget(null);
      await load();
    } catch {
      toast.error(t("saGrantRevokeFailed"));
    }
  };

  useEffect(() => {
    retryRef.current = handleRevoke;
  });

  if (!canManage) return null;

  const grantedIds = new Set((grants ?? []).map((g) => g.serviceAccountId));
  const allGranted = serviceAccounts.length > 0 && serviceAccounts.every((sa) => grantedIds.has(sa.id));
  // The team admin pages admit OWNER/ADMIN only (admin/teams/[teamId]/layout).
  const serviceAccountsHref = isTeamAdminRole(teamRole) ? `/admin/teams/${teamId}/service-accounts` : null;

  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-4" data-testid="machine-access-panel">
      <RecentSessionRequiredDialog
        {...inlineReauth.recentSessionDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <PasskeyReauthDialog
        {...inlineReauth.reauthDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <div className="flex items-center justify-between">
        <h4 className="text-sm text-muted-foreground flex items-center gap-1">
          <Bot className="h-3.5 w-3.5" />
          {t("saGrantPanelTitle")}
        </h4>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setGrantOpen(true)}
          disabled={grants === null || allGranted}
          aria-describedby={allGranted ? allGrantedNoteId : undefined}
        >
          {t("saGrantAdd")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("saGrantPanelDesc")}</p>
      {allGranted && (
        <p id={allGrantedNoteId} className="text-xs text-muted-foreground">
          {t("saGrantAllGranted")}
        </p>
      )}

      <dl className="space-y-1 text-xs" data-testid="machine-access-ids">
        {[
          { label: t("saGrantEntryIdLabel"), value: entryId },
          { label: t("saGrantTeamIdLabel"), value: teamId },
        ].map(({ label, value }) => (
          <div key={label} className="flex items-center gap-2 min-w-0">
            <dt className="text-muted-foreground shrink-0">{label}</dt>
            <dd className="font-mono break-all min-w-0">{value}</dd>
            <CopyButton getValue={() => value} fieldLabel={label} className="h-6 w-6 shrink-0" />
          </div>
        ))}
      </dl>

      {loadFailed ? (
        <p className="text-xs text-destructive">{t("saGrantLoadFailed")}</p>
      ) : grants === null ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : grants.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("saGrantNone")}</p>
      ) : (
        <ul className="space-y-2">
          {grants.map((g) => {
            const reasonKey = g.reason === null ? null : REASON_MESSAGE_KEY[g.reason];
            return (
              <li key={g.id} className="rounded-lg border bg-muted/30 p-2 space-y-1" data-testid="sa-grant-row">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-medium truncate">{g.serviceAccountName}</span>
                    <Badge variant={g.status === SA_GRANT_STATUS.LIVE ? "default" : "secondary"} className="shrink-0">
                      {t(STATUS_MESSAGE_KEY[g.status])}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {g.status === SA_GRANT_STATUS.INVALIDATED && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => setRefreshTarget(g)}
                      >
                        {t("saGrantRefresh")}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs text-destructive"
                      onClick={() => setRevokeTarget(g)}
                    >
                      {t("saGrantRevoke")}
                    </Button>
                  </div>
                </div>
                {reasonKey && <p className="text-xs text-muted-foreground">{t(reasonKey)}</p>}
                <p className="text-[10px] text-muted-foreground font-mono break-all">
                  {t("saGrantGrantedTo", { fingerprint: displayFingerprint(g.recipientKeyFingerprint) })}
                </p>
              </li>
            );
          })}
        </ul>
      )}

      <SaGrantDialog
        open={grantOpen}
        onOpenChange={setGrantOpen}
        teamId={teamId}
        entryId={entryId}
        serviceAccounts={serviceAccounts}
        grantedServiceAccountIds={grantedIds}
        serviceAccountsHref={serviceAccountsHref}
        onDone={load}
      />
      <SaGrantDialog
        open={refreshTarget !== null}
        onOpenChange={(v) => {
          if (!v) setRefreshTarget(null);
        }}
        teamId={teamId}
        entryId={entryId}
        serviceAccounts={refreshTarget ? serviceAccounts.filter((sa) => sa.id === refreshTarget.serviceAccountId && sa.ecdhPublicKey !== null) : []}
        refreshGrant={refreshTarget}
        onDone={load}
      />

      <AlertDialog open={revokeTarget !== null} onOpenChange={(v) => { if (!v) setRevokeTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("saGrantRevokeTitle", { name: revokeTarget?.serviceAccountName ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("saGrantRevokeBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                if (revokeTarget) handleRevoke(revokeTarget);
              }}
            >
              {t("saGrantRevoke")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
