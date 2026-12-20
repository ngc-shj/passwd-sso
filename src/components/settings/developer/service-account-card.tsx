"use client";

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { useTranslations } from "next-intl";
import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { SectionCardHeader } from "@/components/settings/account/section-card-header";
import { InactiveItemsSection } from "@/components/settings/shared/inactive-items-section";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { CopyButton } from "@/components/passwords/shared/copy-button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Bot, ChevronDown, Loader2, Plus, Trash2, Pencil, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiPath } from "@/lib/constants";
import { tenantTeamOptionLabel, useTenantTeamOptions } from "@/hooks/team/use-tenant-team-options";
import {
  MAX_SA_TOKEN_EXPIRY_DAYS,
  SA_TEAM_TOKEN_ISSUABLE_SCOPES,
  SA_TOKEN_ISSUABLE_SCOPES,
} from "@/lib/constants/auth/service-account";
import { formatDateTime } from "@/lib/format/format-datetime";
import { ScopeBadges } from "@/components/settings/developer/scope-badges";
import { ServiceAccountPublicKeyPanel } from "@/components/settings/developer/service-account-public-key-panel";
import { fetchApi } from "@/lib/url-helpers";
import { parseJsonBodyOnce, readApiErrorBody } from "@/lib/http/read-api-error-body";
import { readNonEmptyStringField } from "@/lib/http/read-body-field";
import { tokenMintApiErrorKey } from "@/lib/http/token-mint-error";
import { useFormDirty } from "@/hooks/form/use-form-dirty";
import { FormDirtyBadge } from "@/components/settings/account/form-dirty-badge";
import { API_ERROR, apiErrorToI18nKey, type ApiErrorCode } from "@/lib/http/api-error-codes";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { handleStepUpError } from "@/lib/http/handle-step-up-error";
import { MS_PER_DAY } from "@/lib/constants/time";
import { TENANT_SA_UI_SCOPE, type ServiceAccountUiScope } from "@/components/settings/developer/service-account-scope";

type SaDeactivationSource = "TENANT" | "TEAM" | "CONTAINMENT";
type SaTokenIssuer = "TENANT" | "TEAM";
type SaTokenRevokedReason = "MANUAL" | "CREATOR_DEPARTED" | "CONTAINED" | "CREATOR_AUTHORITY_LOST" | "SA_UNBOUND";

interface ServiceAccount {
  id: string;
  name: string;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  team?: { name: string; slug: string } | null;
  /** Team list only: tenant tokens or access requests, which keep reactivate and delete tenant-only. */
  hasTenantFootprint?: boolean;
  deactivatedVia?: SaDeactivationSource | null;
}

const DEACTIVATED_VIA_LABEL: Record<SaDeactivationSource, string> = {
  TENANT: "saDeactivatedViaTenant",
  TEAM: "saDeactivatedViaTeam",
  CONTAINMENT: "saDeactivatedViaContainment",
};

const ISSUED_VIA_LABEL: Record<SaTokenIssuer, string> = {
  TENANT: "tokenIssuedViaTenant",
  TEAM: "tokenIssuedViaTeam",
};

const REVOKED_REASON_LABEL: Record<SaTokenRevokedReason, string> = {
  MANUAL: "tokenRevokedReasonManual",
  CREATOR_DEPARTED: "tokenRevokedReasonCreatorDeparted",
  CONTAINED: "tokenRevokedReasonContained",
  CREATOR_AUTHORITY_LOST: "tokenRevokedReasonCreatorAuthorityLost",
  SA_UNBOUND: "tokenRevokedReasonSaUnbound",
};

// Refusals a service-account write can answer on either surface whose
// ApiErrors message tells the admin more than the card's generic failure.
const SA_WRITE_REFUSAL_CODES: ReadonlySet<ApiErrorCode> = new Set<ApiErrorCode>([
  API_ERROR.SA_TEAM_MANAGEMENT_DISABLED,
  API_ERROR.SA_TEAM_KEY_REQUIRED,
  API_ERROR.SA_TENANT_FOOTPRINT,
  API_ERROR.SA_TENANT_DEACTIVATED,
  API_ERROR.SA_STATE_CHANGED,
  API_ERROR.TEAM_BUSY,
]);

function isSaWriteRefusal(code: unknown): code is ApiErrorCode {
  return typeof code === "string" && (SA_WRITE_REFUSAL_CODES as ReadonlySet<string>).has(code);
}

// "No team" for the Select, which cannot carry an empty value.
const NO_TEAM = "__none__";
// No choice made: after a 404 the chosen team is gone, and "no team" must be
// chosen deliberately, since the binding cannot be added later.
const TEAM_UNCHOSEN = "";

interface SaToken {
  id: string;
  name: string;
  prefix: string;
  scope: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** false: the creator no longer holds the authority that issued the token; null: no creator on record. */
  creatorAuthorized?: boolean | null;
  issuedVia?: SaTokenIssuer;
  revokedReason?: SaTokenRevokedReason | null;
}

interface ServiceAccountRowActionsProps {
  name: string;
  /** With team management off, an active SA can still be deactivated (FR6); an inactive one has nothing left to change. */
  canEdit: boolean;
  canDelete: boolean;
  /** Set when delete is shown but refused (team scope, plan D1). */
  deleteBlockedReason: string | null;
  onEdit: () => void;
  onDelete: () => void;
}

function ServiceAccountRowActions({
  name,
  canEdit,
  canDelete,
  deleteBlockedReason,
  onEdit,
  onDelete,
}: ServiceAccountRowActionsProps) {
  const t = useTranslations("MachineIdentity");
  const tCommon = useTranslations("Common");
  return (
    <div className="flex items-center gap-1">
      {canEdit && (
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          aria-label={t("editServiceAccount")}
          onClick={onEdit}
        >
          <Pencil className="h-4 w-4" />
        </Button>
      )}
      {canDelete && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label={t("deleteServiceAccount")}
              disabled={deleteBlockedReason !== null}
              title={deleteBlockedReason ?? undefined}
            >
              <Trash2 className="h-4 w-4 text-destructive" />
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("saDeleteConfirm", { name })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("saDeleteWarning")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
              <AlertDialogAction onClick={onDelete}>
                {tCommon("delete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

/** The SA's ID, which the CLI's `.passwd-sso-env.json` names as `serviceAccount.id`. */
function ServiceAccountIdRow({ id }: { id: string }) {
  const t = useTranslations("MachineIdentity");
  const label = t("saIdLabel");
  return (
    <div className="flex items-center gap-2 min-w-0 text-xs" data-testid="sa-id-row">
      <span className="font-medium text-muted-foreground shrink-0">{label}</span>
      <span className="font-mono break-all min-w-0">{id}</span>
      <CopyButton getValue={() => id} fieldLabel={label} className="h-6 w-6 shrink-0" />
    </div>
  );
}

interface ServiceAccountCardProps {
  /** Tenant admin (default), or one team's admins for the SAs bound to it (plan C6). */
  scope?: ServiceAccountUiScope;
}

export function ServiceAccountCard({ scope = TENANT_SA_UI_SCOPE }: ServiceAccountCardProps = {}) {
  const t = useTranslations("MachineIdentity");
  const tCommon = useTranslations("Common");
  const tApi = useTranslations("ApiErrors");
  const locale = useLocale();
  const teamId = scope.kind === "team" ? scope.teamId : null;
  const isTeam = teamId !== null;

  const [accounts, setAccounts] = useState<ServiceAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactiveSa, setShowInactiveSa] = useState(false);
  const [expandedSa, setExpandedSa] = useState<Set<string>>(new Set());
  const [saTokens, setSaTokens] = useState<Record<string, SaToken[]>>({});
  const [tokenLoading, setTokenLoading] = useState<Set<string>>(new Set());
  // An SA whose last token fetch failed: no entry in saTokens, so the next
  // expand fetches again.
  const [tokenLoadFailed, setTokenLoadFailed] = useState<Set<string>>(new Set());
  // Team scope: the tenant policy allowTeamServiceAccountManagement, from the
  // manage list. While it is off only listing, deactivation and token revoke
  // remain (FR6), so the card offers only those. Null until a manage GET has
  // answered: management controls are offered only once it reports true.
  const [managementEnabled, setManagementEnabled] = useState<boolean | null>(null);
  const [accountsLoadFailed, setAccountsLoadFailed] = useState(false);
  const canManage = !isTeam || managementEnabled === true;

  // Create SA dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createNameError, setCreateNameError] = useState("");
  // The binding decides which team's entries the SA can be granted; it is set
  // at creation only (serviceAccountCreateSchema).
  const [createTeamId, setCreateTeamId] = useState(NO_TEAM);
  // A team-scoped SA is always bound to its team, so no picker and no fetch.
  const { teams, loadFailed: teamsLoadFailed, reload: reloadTeams } = useTenantTeamOptions({ enabled: !isTeam });

  // Edit SA dialog
  const [editOpen, setEditOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editSa, setEditSa] = useState<ServiceAccount | null>(null);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editIsActive, setEditIsActive] = useState(true);
  const [editNameError, setEditNameError] = useState("");
  // Paused grants reactivation resumes; null until loaded (or when the load fails).
  const [editResumableCount, setEditResumableCount] = useState<number | null>(null);
  const editSaIdRef = useRef<string | null>(null);
  const [editInitial, setEditInitial] = useState<Record<string, unknown> | null>(null);

  const editCurrent = useMemo(() => ({
    name: editName,
    description: editDescription,
    isActive: editIsActive,
  }), [editName, editDescription, editIsActive]);

  const editHasChanges = useFormDirty(editCurrent, editInitial);

  // Create token dialog
  const [tokenCreateOpen, setTokenCreateOpen] = useState(false);
  const [tokenCreating, setTokenCreating] = useState(false);
  const [tokenForSaId, setTokenForSaId] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState("");
  const [tokenSelectedScopes, setTokenSelectedScopes] = useState<Set<string>>(new Set());
  const [tokenExpiresAt, setTokenExpiresAt] = useState("");
  const [tokenMinExpiresAt, setTokenMinExpiresAt] = useState("");
  const [tokenMaxExpiresAt, setTokenMaxExpiresAt] = useState("");
  const [tokenNameError, setTokenNameError] = useState("");
  const [tokenScopeError, setTokenScopeError] = useState("");
  const [newTokenSecret, setNewTokenSecret] = useState<string | null>(null);
  // The token was created but its one-time secret could not be read.
  const [tokenSecretUnavailable, setTokenSecretUnavailable] = useState(false);
  // Inline step-up reauth — SA edit/delete and token create/revoke are all
  // server-side step-up-gated. The retry arg (owned by the hook) records
  // which mutation was in flight so the post-reauth retry replays the same one.
  type ReauthRetry =
    | { type: "create" }
    | { type: "edit" }
    | { type: "delete"; saId: string }
    | { type: "createToken" }
    | { type: "revokeToken"; saId: string; tokenId: string };
  const handleRetryRef = useRef<(retry: ReauthRetry) => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth<ReauthRetry>((retry) => handleRetryRef.current(retry));

  const fetchAccounts = useCallback(
    () =>
      fetchApi(teamId === null ? apiPath.tenantServiceAccounts() : apiPath.teamServiceAccountsManage(teamId))
        .then(async (res) => {
          if (res.ok) {
            const data = await res.json();
            setAccounts(Array.isArray(data) ? data : data.serviceAccounts ?? []);
            if (teamId !== null) setManagementEnabled(data?.managementEnabled === true);
            setAccountsLoadFailed(false);
          } else if (teamId !== null) {
            setAccountsLoadFailed(true);
          }
        })
        .catch(() => {
          // The tenant list fails silently, as before; the team card says so,
          // since it then cannot tell whether management is on.
          if (teamId !== null) setAccountsLoadFailed(true);
        })
        .finally(() => {
          setLoading(false);
        }),
    [teamId],
  );

  useEffect(() => {
    fetchAccounts();
  }, [fetchAccounts]);

  // Per-SA token request sequence: only the latest fetch for an SA may apply
  // its answer, so a slower earlier response cannot overwrite a newer one.
  const tokenRequestSeqRef = useRef<Record<string, number>>({});

  const fetchTokens = useCallback(async (saId: string) => {
    const seq = (tokenRequestSeqRef.current[saId] ?? 0) + 1;
    tokenRequestSeqRef.current[saId] = seq;
    const isLatest = () => tokenRequestSeqRef.current[saId] === seq;
    const markTokenLoadFailed = () => {
      setSaTokens((prev) => {
        const next = { ...prev };
        delete next[saId];
        return next;
      });
      setTokenLoadFailed((prev) => new Set(prev).add(saId));
    };
    setTokenLoading((prev) => new Set(prev).add(saId));
    try {
      const res = await fetchApi(
        teamId === null ? apiPath.tenantServiceAccountTokens(saId) : apiPath.teamServiceAccountTokens(teamId, saId),
      );
      if (res.ok) {
        const data = await res.json();
        if (!isLatest()) return;
        const rawTokens = Array.isArray(data) ? data : data.tokens ?? [];
        // Backend returns scope as CSV string; normalize to array for UI
        const normalized = rawTokens.map((tok: Record<string, unknown>) => ({
          ...tok,
          scope: typeof tok.scope === "string" ? (tok.scope as string).split(",").filter(Boolean) : tok.scope,
        }));
        setSaTokens((prev) => ({ ...prev, [saId]: normalized }));
        setTokenLoadFailed((prev) => {
          const next = new Set(prev);
          next.delete(saId);
          return next;
        });
        return;
      }
      if (isLatest()) markTokenLoadFailed();
    } catch {
      if (isLatest()) markTokenLoadFailed();
    } finally {
      if (isLatest()) {
        setTokenLoading((prev) => {
          const next = new Set(prev);
          next.delete(saId);
          return next;
        });
      }
    }
  }, [teamId]);

  // A refusal the server named gets its own message. A policy turned off
  // meanwhile also reloads the list, so the card shows what is still allowed.
  const toastSaRefusal = (code: unknown): boolean => {
    if (!isSaWriteRefusal(code)) return false;
    toast.error(tApi(apiErrorToI18nKey(code)));
    if (code === API_ERROR.SA_TEAM_MANAGEMENT_DISABLED) void fetchAccounts();
    return true;
  };

  // The fetch runs from the handler, not inside the updater: React may call
  // an updater twice (StrictMode), which would send the token GET twice.
  const toggleExpand = (saId: string) => {
    const expanding = !expandedSa.has(saId);
    setExpandedSa((prev) => {
      const next = new Set(prev);
      if (expanding) {
        next.add(saId);
      } else {
        next.delete(saId);
      }
      return next;
    });
    if (expanding && !saTokens[saId]) {
      fetchTokens(saId);
    }
  };

  // Cancel calls this too: a controlled open change does not fire
  // onOpenChange, so a direct setter would reopen with the old input.
  const handleCreateOpenChange = (open: boolean) => {
    setCreateOpen(open);
    if (!open) {
      setCreateName("");
      setCreateDescription("");
      setCreateNameError("");
      setCreateTeamId(NO_TEAM);
    }
  };

  const handleCreate = async () => {
    // Create is disabled meanwhile; refuse here too, so no other submit path
    // can turn a vanished team into an unbound account.
    if (createTeamId === TEAM_UNCHOSEN) return;
    if (!createName.trim()) {
      setCreateNameError(t("saNameRequired"));
      return;
    }
    if (createName.trim().length > 100) {
      setCreateNameError(t("saNameTooLong"));
      return;
    }
    setCreating(true);
    setCreateNameError("");
    try {
      const fields = {
        name: createName.trim(),
        ...(createDescription.trim() && { description: createDescription.trim() }),
      };
      let res: Response;
      if (teamId === null) {
        // @stepup id:service-account-post
        res = await fetchApi(apiPath.tenantServiceAccounts(), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...fields,
            ...(createTeamId !== NO_TEAM && createTeamId !== TEAM_UNCHOSEN && { teamId: createTeamId }),
          }),
        });
      } else {
        // The route binds the SA to this team; a teamId in the body is refused.
        // @stepup id:team-sa-create-post
        res = await fetchApi(apiPath.teamServiceAccountsManage(teamId), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(fields),
        });
      }
      if (!res.ok) {
        const body = await readApiErrorBody(res);
        if (body?.error === API_ERROR.SESSION_STEP_UP_REQUIRED) {
          await inlineReauth.triggerOnStaleError({ type: "create" });
        } else if (toastSaRefusal(body?.error)) {
          // shown
        } else if (res.status === 409 && body?.error === API_ERROR.SA_NAME_CONFLICT) {
          setCreateNameError(t("saNameConflict"));
        } else if (res.status === 422 && body?.error === API_ERROR.SA_LIMIT_EXCEEDED) {
          toast.error(t("saLimitReached"));
        } else if (res.status === 404 && teamId === null && createTeamId !== NO_TEAM) {
          toast.error(t("saTeamNotFound"));
          setCreateTeamId(TEAM_UNCHOSEN);
          void reloadTeams();
        } else {
          toast.error(t("saCreateFailed"));
        }
        return;
      }
      toast.success(t("saCreated"));
      handleCreateOpenChange(false);
      fetchAccounts();
    } catch {
      toast.error(t("saCreateFailed"));
    } finally {
      setCreating(false);
    }
  };

  // Paused grants a reactivation resumes; the generic note stays if this fails.
  const loadResumableCount = async (saId: string) => {
    try {
      const res = await fetchApi(
        teamId === null ? apiPath.tenantServiceAccountById(saId) : apiPath.teamServiceAccountById(teamId, saId),
      );
      if (!res.ok) return;
      const data = (await res.json()) as { resumableGrantCount?: unknown };
      if (editSaIdRef.current === saId && typeof data.resumableGrantCount === "number") {
        setEditResumableCount(data.resumableGrantCount);
      }
    } catch {
      // The count is advisory.
    }
  };

  const openEdit = (sa: ServiceAccount) => {
    const desc = sa.description ?? "";
    setEditSa(sa);
    setEditName(sa.name);
    setEditDescription(desc);
    setEditIsActive(sa.isActive);
    setEditNameError("");
    setEditInitial({ name: sa.name, description: desc, isActive: sa.isActive });
    setEditResumableCount(null);
    editSaIdRef.current = sa.id;
    setEditOpen(true);
    if (!sa.isActive) void loadResumableCount(sa.id);
  };

  const handleEdit = async () => {
    if (!editSa) return;
    // Only the fields the user edited, judged on the input against what the
    // dialog opened with, never on trimmed output: the team route classifies
    // the PUT by what it changes, so an untouched name with stray whitespace
    // would turn a policy-off deactivation into a refused edit (plan C5), and
    // on the tenant surface an unchanged isActive: false would restamp a
    // team-deactivated account as TENANT. Name and description are locked
    // while team management is off, so only isActive can be sent then.
    const nameEdited = canManage && editName !== editSa.name;
    const descriptionEdited = canManage && editDescription !== (editSa.description ?? "");
    const activeEdited = editIsActive !== editSa.isActive;
    if (nameEdited && !editName.trim()) {
      setEditNameError(t("saNameRequired"));
      return;
    }
    if (nameEdited && editName.trim().length > 100) {
      setEditNameError(t("saNameTooLong"));
      return;
    }
    const changed = {
      ...(nameEdited && { name: editName.trim() }),
      ...(descriptionEdited && { description: editDescription.trim() || null }),
      ...(activeEdited && { isActive: editIsActive }),
    };
    // The update schemas refuse an empty body; there is nothing to save.
    if (Object.keys(changed).length === 0) {
      setEditOpen(false);
      return;
    }
    setEditing(true);
    setEditNameError("");
    try {
      let res: Response;
      if (teamId === null) {
        // @stepup id:service-account-id-put
        res = await fetchApi(apiPath.tenantServiceAccountById(editSa.id), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(changed),
        });
      } else {
        // @stepup id:team-sa-id-put
        res = await fetchApi(apiPath.teamServiceAccountById(teamId, editSa.id), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(changed),
        });
      }
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "edit" })) return;
        if (toastSaRefusal((await readApiErrorBody(res))?.error)) return;
        if (res.status === 409) {
          setEditNameError(t("saNameConflict"));
          return;
        }
        toast.error(t("saUpdateFailed"));
        return;
      }
      toast.success(t("saUpdated"));
      setEditInitial({ ...editCurrent });
      setEditOpen(false);
      fetchAccounts();
    } catch {
      toast.error(t("saUpdateFailed"));
    } finally {
      setEditing(false);
    }
  };

  const handleDelete = async (saId: string) => {
    try {
      let res: Response;
      if (teamId === null) {
        // @stepup id:service-account-id-delete
        res = await fetchApi(apiPath.tenantServiceAccountById(saId), { method: "DELETE" });
      } else {
        // @stepup id:team-sa-id-delete
        res = await fetchApi(apiPath.teamServiceAccountById(teamId, saId), { method: "DELETE" });
      }
      if (res.ok) {
        toast.success(t("saDeleted"));
        fetchAccounts();
      } else {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "delete", saId })) return;
        if (toastSaRefusal((await readApiErrorBody(res))?.error)) return;
        toast.error(t("saDeleteFailed"));
      }
    } catch {
      toast.error(t("saDeleteFailed"));
    }
  };

  const openTokenCreate = (saId: string) => {
    setTokenForSaId(saId);
    setTokenName("");
    setTokenSelectedScopes(new Set());
    setTokenExpiresAt("");
    setTokenMinExpiresAt(new Date(Date.now() + MS_PER_DAY).toISOString().split("T")[0]);
    // The last UTC day whose end (the expiry sent below) is still within the
    // server's lifetime bound (saTokenCreateSchema).
    setTokenMaxExpiresAt(new Date(Date.now() + (MAX_SA_TOKEN_EXPIRY_DAYS - 1) * MS_PER_DAY).toISOString().split("T")[0]);
    setTokenNameError("");
    setTokenScopeError("");
    setNewTokenSecret(null);
    setTokenSecretUnavailable(false);
    setTokenCreateOpen(true);
  };

  const handleCreateToken = async () => {
    if (!tokenForSaId) return;
    if (!tokenName.trim()) {
      setTokenNameError(t("tokenNameRequired"));
      return;
    }
    if (tokenSelectedScopes.size === 0) {
      setTokenScopeError(t("tokenScopeRequired"));
      return;
    }
    setTokenCreating(true);
    setTokenNameError("");
    setTokenScopeError("");
    try {
      if (!tokenExpiresAt) {
        setTokenNameError(t("tokenExpiresAtRequired"));
        setTokenCreating(false);
        return;
      }
      // The picker honours min/max, a typed date does not; refuse it here
      // rather than as the server's generic 400.
      if (tokenExpiresAt < tokenMinExpiresAt || tokenExpiresAt > tokenMaxExpiresAt) {
        setTokenNameError(t("tokenExpiresAtOutOfRange", { min: tokenMinExpiresAt, max: tokenMaxExpiresAt }));
        setTokenCreating(false);
        return;
      }
      // Set expiry to end-of-day to avoid timezone issues with date-only input
      const expiryDate = new Date(tokenExpiresAt + "T23:59:59Z");
      const body = {
        name: tokenName.trim(),
        scope: Array.from(tokenSelectedScopes),
        expiresAt: expiryDate.toISOString(),
      };
      let res: Response;
      if (teamId === null) {
        // @stepup id:sa-token-post
        res = await fetchApi(
          apiPath.tenantServiceAccountTokens(tokenForSaId),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        );
      } else {
        // @stepup id:team-sa-token-post
        res = await fetchApi(apiPath.teamServiceAccountTokens(teamId, tokenForSaId), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      }
      if (!res.ok) {
        const body = await readApiErrorBody(res);
        const code = body?.error;
        if (code === API_ERROR.SESSION_STEP_UP_REQUIRED) {
          await inlineReauth.triggerOnStaleError({ type: "createToken" });
        } else if (toastSaRefusal(code)) {
          // shown
        } else if (res.status === 409 && code === API_ERROR.SA_TOKEN_LIMIT_EXCEEDED) {
          toast.error(t("tokenLimitReached"));
        } else if (res.status === 409) {
          toast.error(t("saInactiveError"));
        } else if (res.status === 400) {
          toast.error(t("tokenValidationError"));
        } else {
          const apiKey = tokenMintApiErrorKey(code);
          toast.error(apiKey ? tApi(apiKey) : t("tokenCreateFailed"));
        }
        return;
      }
      // The token exists from here on: nothing below may be reported as a
      // failed creation.
      toast.success(t("tokenCreated"));
      fetchTokens(tokenForSaId);
      const token = readNonEmptyStringField(await parseJsonBodyOnce(res), "token");
      if (token) setNewTokenSecret(token);
      else setTokenSecretUnavailable(true);
    } catch {
      toast.error(t("tokenCreateFailed"));
    } finally {
      setTokenCreating(false);
    }
  };

  const handleRevokeToken = async (saId: string, tokenId: string) => {
    try {
      let res: Response;
      if (teamId === null) {
        // @stepup id:sa-token-id-delete
        res = await fetchApi(
          apiPath.tenantServiceAccountTokenById(saId, tokenId),
          { method: "DELETE" }
        );
      } else {
        // @stepup id:team-sa-token-id-delete
        res = await fetchApi(apiPath.teamServiceAccountTokenById(teamId, saId, tokenId), { method: "DELETE" });
      }
      if (res.ok) {
        toast.success(t("tokenRevoked2"));
        fetchTokens(saId);
      } else {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "revokeToken", saId, tokenId })) return;
        if (toastSaRefusal((await readApiErrorBody(res))?.error)) return;
        toast.error(t("tokenRevokeFailed"));
      }
    } catch {
      toast.error(t("tokenRevokeFailed"));
    }
  };

  useEffect(() => {
    handleRetryRef.current = async (retry) => {
      if (retry.type === "create") await handleCreate();
      else if (retry.type === "edit") await handleEdit();
      else if (retry.type === "delete") await handleDelete(retry.saId);
      else if (retry.type === "createToken") await handleCreateToken();
      else if (retry.type === "revokeToken") await handleRevokeToken(retry.saId, retry.tokenId);
    };
  });

  const toggleScope = (scope: string, checked: boolean) => {
    setTokenSelectedScopes((prev) => {
      const next = new Set(prev);
      if (checked) next.add(scope);
      else next.delete(scope);
      return next;
    });
    setTokenScopeError("");
  };

  const activeAccounts = accounts.filter((a) => a.isActive);
  const inactiveAccounts = accounts.filter((a) => !a.isActive);
  const issuableScopes: readonly string[] = isTeam ? SA_TEAM_TOKEN_ISSUABLE_SCOPES : SA_TOKEN_ISSUABLE_SCOPES;

  // Team scope (plan D1, D5): an SA with a tenant footprint, or one the team
  // surface did not deactivate, is reactivated (and, with a footprint,
  // deleted) only by a tenant admin. Null when the team may reactivate it.
  const reactivateBlockedReason = (sa: ServiceAccount): string | null => {
    if (!isTeam || sa.isActive) return null;
    if (sa.hasTenantFootprint) return t("saTeamFootprintNote");
    if (sa.deactivatedVia === "TEAM") return null;
    return sa.deactivatedVia === "CONTAINMENT"
      ? t("saReactivateBlockedContainment")
      : t("saReactivateBlockedTenant");
  };
  const deleteBlockedReason = (sa: ServiceAccount): string | null =>
    isTeam && sa.hasTenantFootprint ? t("saTeamFootprintNote") : null;

  const renderAccountBadges = (sa: ServiceAccount) =>
    !sa.isActive && sa.deactivatedVia ? (
      <Badge variant="outline" className="shrink-0">
        {t(DEACTIVATED_VIA_LABEL[sa.deactivatedVia])}
      </Badge>
    ) : null;

  // The team surface's limits on this SA, said where the actions are.
  const renderAccountNote = (sa: ServiceAccount) => {
    if (!isTeam || !canManage) return null;
    const note = reactivateBlockedReason(sa) ?? deleteBlockedReason(sa);
    return note ? <p className="px-3 pb-2 text-xs text-muted-foreground">{note}</p> : null;
  };

  const renderTokenStatus = (token: SaToken) => (
    <>
      {token.issuedVia && (
        <p className="text-[10px] text-muted-foreground">{t(ISSUED_VIA_LABEL[token.issuedVia])}</p>
      )}
      {token.revokedAt && token.revokedReason && (
        <p className="text-[10px] text-muted-foreground">{t(REVOKED_REASON_LABEL[token.revokedReason])}</p>
      )}
      {!token.revokedAt && token.creatorAuthorized === false && (
        <p className="text-[10px] text-amber-600 dark:text-amber-400">
          {token.issuedVia === "TEAM" ? t("tokenCreatorUnauthorizedTeam") : t("tokenCreatorUnauthorized")}
        </p>
      )}
    </>
  );

  const editReactivateBlocked = editSa ? reactivateBlockedReason(editSa) : null;

  return (
    <Card>
      <SectionCardHeader
        icon={Bot}
        title={t("saCardTitle")}
        description={isTeam ? t("saTeamCardDescription") : t("saCardDescription")}
      />
      <CardContent className="space-y-4">
        <RecentSessionRequiredDialog
          {...inlineReauth.recentSessionDialogProps}
          cancelLabel={tCommon("cancel")}
        />
        <PasskeyReauthDialog
          {...inlineReauth.reauthDialogProps}
          cancelLabel={tCommon("cancel")}
        />
        {isTeam && managementEnabled === null ? (
          accountsLoadFailed && (
            <div role="alert" className="rounded-md border p-3 text-sm text-destructive">
              {t("saListLoadFailed")}
            </div>
          )
        ) : canManage ? (
          <section className="space-y-3">
            <Button
              size="sm"
              onClick={() => {
                setCreateOpen(true);
                void reloadTeams();
              }}
            >
              <Plus className="mr-1 h-4 w-4" />
              {t("createServiceAccount")}
            </Button>
          </section>
        ) : (
          <div role="status" className="rounded-md border p-3 text-sm text-muted-foreground">
            {t("saTeamManagementDisabledNotice")}
          </div>
        )}

        <Separator />

        <section className="space-y-3">
        <h3 className="text-sm font-medium">{t("saRegisteredAccounts")}</h3>
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : accounts.length === 0 ? (
          isTeam && managementEnabled === null ? null : (
            <p className="text-sm text-muted-foreground">{t("noServiceAccounts")}</p>
          )
        ) : (
          <div className="space-y-2">
          {activeAccounts.length === 0 && inactiveAccounts.length > 0 && (
            <p className="text-sm text-muted-foreground">{t("noActiveServiceAccounts")}</p>
          )}
          {activeAccounts.map((sa) => (
            <Collapsible
              key={sa.id}
              open={expandedSa.has(sa.id)}
              onOpenChange={() => toggleExpand(sa.id)}
            >
              <div className="border rounded-md">
                <div className="flex items-center justify-between p-3">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex items-center gap-2 min-w-0 flex-1 text-left"
                      >
                        <ChevronDown
                          className={`h-4 w-4 shrink-0 transition-transform text-muted-foreground ${expandedSa.has(sa.id) ? "rotate-0" : "-rotate-90"}`}
                        />
                        <span className="text-sm font-medium truncate min-w-0">{sa.name}</span>
                        {sa.description && (
                          <span className="text-xs text-muted-foreground truncate hidden sm:block min-w-0">
                            {sa.description}
                          </span>
                        )}
                        {sa.team && (
                          <Badge variant="outline" className="max-w-[50%]" title={tenantTeamOptionLabel(sa.team)}>
                            <span className="truncate">{t("saBoundTeam", { name: tenantTeamOptionLabel(sa.team) })}</span>
                          </Badge>
                        )}
                        <Badge variant={sa.isActive ? "default" : "secondary"} className="shrink-0">
                          {sa.isActive ? t("saActive") : t("saInactive")}
                        </Badge>
                        {renderAccountBadges(sa)}
                      </button>
                    </CollapsibleTrigger>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span className="text-xs text-muted-foreground">
                      {t("saCreatedAt", { date: formatDateTime(sa.createdAt, locale) })}
                    </span>
                    <ServiceAccountRowActions
                      name={sa.name}
                      canEdit={canManage || sa.isActive}
                      canDelete={canManage}
                      deleteBlockedReason={deleteBlockedReason(sa)}
                      onEdit={() => openEdit(sa)}
                      onDelete={() => handleDelete(sa.id)}
                    />
                  </div>
                </div>
                {renderAccountNote(sa)}

                <CollapsibleContent>
                  <div className="border-t px-3 pb-3 pt-2 space-y-2 bg-muted/20">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t("tokens")}
                      </p>
                      {canManage && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => openTokenCreate(sa.id)}
                          disabled={!sa.isActive}
                        >
                          <KeyRound className="h-3 w-3 mr-1" />
                          {t("createToken")}
                        </Button>
                      )}
                    </div>

                    {tokenLoading.has(sa.id) ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : tokenLoadFailed.has(sa.id) ? (
                      <p role="alert" className="text-xs text-destructive">{t("tokenListLoadFailed")}</p>
                    ) : !saTokens[sa.id] || saTokens[sa.id].length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t("noTokens")}</p>
                    ) : (
                      <div className="space-y-1">
                        {saTokens[sa.id].map((token) => (
                          <div
                            key={token.id}
                            className="flex items-center justify-between border rounded p-2 bg-background"
                          >
                            <div className="space-y-0.5 min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-xs font-medium truncate">
                                  {token.name}
                                </span>
                                <span className="text-xs text-muted-foreground font-mono shrink-0">
                                  {token.prefix}…
                                </span>
                                {token.revokedAt && (
                                  <Badge variant="destructive" className="text-[10px] px-1 h-3.5 shrink-0">
                                    {t("tokenRevoked")}
                                  </Badge>
                                )}
                              </div>
                              <ScopeBadges scopes={token.scope.join(",")} />
                              <div className="text-[10px] text-muted-foreground space-x-2">
                                <span>
                                  {t("tokenLastUsed")}:{" "}
                                  {token.lastUsedAt
                                    ? formatDateTime(token.lastUsedAt, locale)
                                    : t("tokenNeverUsed")}
                                </span>
                                <span>
                                  {t("tokenExpires")}:{" "}
                                  {token.expiresAt
                                    ? formatDateTime(token.expiresAt, locale)
                                    : t("tokenNeverExpires")}
                                </span>
                              </div>
                              {renderTokenStatus(token)}
                            </div>
                            {!token.revokedAt && (
                              <AlertDialog>
                                <AlertDialogTrigger asChild>
                                  <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0">
                                    <Trash2 className="h-3 w-3 text-destructive" />
                                  </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent>
                                  <AlertDialogHeader>
                                    <AlertDialogTitle>
                                      {t("tokenRevokeConfirm", { name: token.name })}
                                    </AlertDialogTitle>
                                    <AlertDialogDescription>
                                      {t("tokenRevokeWarning")}
                                    </AlertDialogDescription>
                                  </AlertDialogHeader>
                                  <AlertDialogFooter>
                                    <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                                    <AlertDialogAction
                                      onClick={() => handleRevokeToken(sa.id, token.id)}
                                    >
                                      {t("revokeToken")}
                                    </AlertDialogAction>
                                  </AlertDialogFooter>
                                </AlertDialogContent>
                              </AlertDialog>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    <Separator />
                    <ServiceAccountIdRow id={sa.id} />
                    <ServiceAccountPublicKeyPanel serviceAccountId={sa.id} scope={scope} canChange={canManage} />
                  </div>
                </CollapsibleContent>
              </div>
            </Collapsible>
          ))}
          {inactiveAccounts.length > 0 && (
            <InactiveItemsSection
              open={showInactiveSa}
              onOpenChange={setShowInactiveSa}
              triggerLabel={`${t("saInactive")} (${inactiveAccounts.length})`}
            >
              {inactiveAccounts.map((sa) => (
                  <Collapsible
                    key={sa.id}
                    open={expandedSa.has(sa.id)}
                    onOpenChange={() => toggleExpand(sa.id)}
                  >
                    <div className="border rounded-md">
                      <div className="flex items-center justify-between p-3">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <CollapsibleTrigger asChild>
                            <button
                              type="button"
                              className="flex items-center gap-2 min-w-0 flex-1 text-left"
                            >
                              <ChevronDown
                                className={`h-4 w-4 shrink-0 transition-transform text-muted-foreground ${expandedSa.has(sa.id) ? "rotate-0" : "-rotate-90"}`}
                              />
                              <span className="text-sm font-medium truncate min-w-0">{sa.name}</span>
                              {sa.description && (
                                <span className="text-xs text-muted-foreground truncate hidden sm:block min-w-0">
                                  {sa.description}
                                </span>
                              )}
                              {sa.team && (
                                <Badge variant="outline" className="max-w-[50%]" title={tenantTeamOptionLabel(sa.team)}>
                                  <span className="truncate">{t("saBoundTeam", { name: tenantTeamOptionLabel(sa.team) })}</span>
                                </Badge>
                              )}
                              <Badge variant="secondary" className="shrink-0">
                                {t("saInactive")}
                              </Badge>
                              {renderAccountBadges(sa)}
                            </button>
                          </CollapsibleTrigger>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span className="text-xs text-muted-foreground">
                            {t("saCreatedAt", { date: formatDateTime(sa.createdAt, locale) })}
                          </span>
                          <ServiceAccountRowActions
                            name={sa.name}
                            canEdit={canManage || sa.isActive}
                            canDelete={canManage}
                            deleteBlockedReason={deleteBlockedReason(sa)}
                            onEdit={() => openEdit(sa)}
                            onDelete={() => handleDelete(sa.id)}
                          />
                        </div>
                      </div>
                      {renderAccountNote(sa)}
                      <CollapsibleContent>
                        <div className="border-t px-3 pb-3 pt-2 space-y-2 bg-muted/20">
                          <div className="flex items-center justify-between">
                            <p className="text-xs font-medium text-muted-foreground">
                              {t("tokens")}
                            </p>
                            {canManage && (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 text-xs"
                                onClick={() => openTokenCreate(sa.id)}
                                disabled
                              >
                                <KeyRound className="h-3 w-3 mr-1" />
                                {t("createToken")}
                              </Button>
                            )}
                          </div>
                          {tokenLoading.has(sa.id) ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : tokenLoadFailed.has(sa.id) ? (
                            <p role="alert" className="text-xs text-destructive">{t("tokenListLoadFailed")}</p>
                          ) : !saTokens[sa.id] || saTokens[sa.id].length === 0 ? (
                            <p className="text-xs text-muted-foreground">{t("noTokens")}</p>
                          ) : (
                            <div className="space-y-1">
                              {saTokens[sa.id].map((token) => (
                                <div
                                  key={token.id}
                                  className="flex items-center justify-between border rounded p-2 bg-background"
                                >
                                  <div className="space-y-0.5 min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-xs font-medium truncate">
                                        {token.name}
                                      </span>
                                      <span className="text-xs text-muted-foreground font-mono shrink-0">
                                        {token.prefix}…
                                      </span>
                                      {token.revokedAt && (
                                        <Badge variant="destructive" className="text-[10px] px-1 h-3.5 shrink-0">
                                          {t("tokenRevoked")}
                                        </Badge>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap gap-1">
                                      {token.scope.map((s) => (
                                        <Badge key={s} variant="outline" className="text-[10px] px-1 h-3.5">
                                          {s}
                                        </Badge>
                                      ))}
                                    </div>
                                    <div className="text-[10px] text-muted-foreground space-x-2">
                                      <span>
                                        {t("tokenLastUsed")}:{" "}
                                        {token.lastUsedAt
                                          ? formatDateTime(token.lastUsedAt, locale)
                                          : t("tokenNeverUsed")}
                                      </span>
                                      <span>
                                        {t("tokenExpires")}:{" "}
                                        {token.expiresAt
                                          ? formatDateTime(token.expiresAt, locale)
                                          : t("tokenNeverExpires")}
                                      </span>
                                    </div>
                                    {renderTokenStatus(token)}
                                  </div>
                                  {!token.revokedAt && (
                                    <AlertDialog>
                                      <AlertDialogTrigger asChild>
                                        <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0">
                                          <Trash2 className="h-3 w-3 text-destructive" />
                                        </Button>
                                      </AlertDialogTrigger>
                                      <AlertDialogContent>
                                        <AlertDialogHeader>
                                          <AlertDialogTitle>
                                            {t("tokenRevokeConfirm", { name: token.name })}
                                          </AlertDialogTitle>
                                          <AlertDialogDescription>
                                            {t("tokenRevokeWarning")}
                                          </AlertDialogDescription>
                                        </AlertDialogHeader>
                                        <AlertDialogFooter>
                                          <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                                          <AlertDialogAction
                                            onClick={() => handleRevokeToken(sa.id, token.id)}
                                          >
                                            {t("revokeToken")}
                                          </AlertDialogAction>
                                        </AlertDialogFooter>
                                      </AlertDialogContent>
                                    </AlertDialog>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          <Separator />
                          <ServiceAccountIdRow id={sa.id} />
                          <ServiceAccountPublicKeyPanel serviceAccountId={sa.id} scope={scope} canChange={canManage} />
                        </div>
                      </CollapsibleContent>
                    </div>
                  </Collapsible>
                ))}
            </InactiveItemsSection>
          )}
          </div>
        )}
        </section>
      </CardContent>

      {/* Create SA dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={handleCreateOpenChange}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("createServiceAccount")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t("saName")}</Label>
              <Input
                value={createName}
                onChange={(e) => {
                  setCreateName(e.target.value);
                  setCreateNameError("");
                }}
                placeholder={t("saNamePlaceholder")}
                maxLength={100}
              />
              {createNameError && (
                <p className="text-sm text-destructive">{createNameError}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label>{t("saDescription")}</Label>
              <Input
                value={createDescription}
                onChange={(e) => setCreateDescription(e.target.value)}
                placeholder={t("saDescriptionPlaceholder")}
              />
            </div>
            {isTeam ? (
              <p className="text-xs text-muted-foreground">{t("saTeamBoundHelp")}</p>
            ) : (
            <div className="space-y-2">
              <Label htmlFor="sa-create-team">{t("saTeam")}</Label>
              <Select value={createTeamId} onValueChange={setCreateTeamId}>
                <SelectTrigger id="sa-create-team" className="w-full">
                  <SelectValue placeholder={t("saTeamNotFound")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_TEAM}>{t("saTeamNone")}</SelectItem>
                  {teams.map((team) => (
                    <SelectItem key={team.id} value={team.id}>
                      {tenantTeamOptionLabel(team)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {teamsLoadFailed && (
                <p className="text-xs text-destructive">{t("saTeamsLoadFailed")}</p>
              )}
              <p className="text-xs text-muted-foreground">{t("saTeamHelp")}</p>
            </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => handleCreateOpenChange(false)}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={handleCreate} disabled={creating || !createName.trim() || createTeamId === TEAM_UNCHOSEN}>
              {creating && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
              {tCommon("create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit SA dialog */}
      <Dialog
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) {
            setEditSa(null);
            setEditName("");
            setEditDescription("");
            setEditIsActive(true);
            setEditNameError("");
            setEditInitial(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("editServiceAccount")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t("saName")}</Label>
              <Input
                value={editName}
                onChange={(e) => {
                  setEditName(e.target.value);
                  setEditNameError("");
                }}
                placeholder={t("saNamePlaceholder")}
                maxLength={100}
                disabled={!canManage}
              />
              {editNameError && (
                <p className="text-sm text-destructive">{editNameError}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label>{t("saDescription")}</Label>
              <Input
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                placeholder={t("saDescriptionPlaceholder")}
                disabled={!canManage}
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <Switch
                  id="sa-active"
                  checked={editIsActive}
                  onCheckedChange={setEditIsActive}
                  disabled={editReactivateBlocked !== null}
                />
                <Label htmlFor="sa-active" className={editIsActive ? "" : "text-destructive"}>
                  {editIsActive ? t("saActive") : t("saInactive")}
                </Label>
              </div>
              {!editIsActive && (
                <p className="text-xs text-destructive">
                  {t("saDeactivateWarning")}
                </p>
              )}
              {editReactivateBlocked && (
                <p className="text-xs text-muted-foreground">{editReactivateBlocked}</p>
              )}
              {!canManage && (
                <p className="text-xs text-muted-foreground">{t("saTeamDeactivateOnly")}</p>
              )}
              {editIsActive && editSa && !editSa.isActive && (
                <p className="text-xs text-muted-foreground">
                  {editResumableCount === null
                    ? t("saReactivateNote")
                    : t("saReactivateNoteCount", { count: editResumableCount })}
                </p>
              )}
            </div>
          </div>
          <DialogFooter className="flex items-center justify-between sm:justify-between">
            <FormDirtyBadge
              hasChanges={editHasChanges}
              unsavedLabel={tCommon("statusUnsaved")}
              savedLabel={tCommon("statusSaved")}
            />
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setEditOpen(false)}>
                {tCommon("cancel")}
              </Button>
              <Button onClick={handleEdit} disabled={editing || !editHasChanges}>
                {editing && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
                {tCommon("save")}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create token dialog */}
      <Dialog
        open={tokenCreateOpen}
        onOpenChange={(open) => {
          setTokenCreateOpen(open);
          if (!open) {
            setTokenForSaId(null);
            setTokenName("");
            setTokenSelectedScopes(new Set());
            setTokenExpiresAt("");
            setTokenNameError("");
            setTokenScopeError("");
            setNewTokenSecret(null);
            setTokenSecretUnavailable(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("createToken")}</DialogTitle>
          </DialogHeader>
          {newTokenSecret ? (
            <div className="space-y-3 py-2">
              <p className="text-sm font-medium">{t("tokenSecret")}</p>
              <div className="flex items-center gap-2">
                <Input
                  value={newTokenSecret}
                  readOnly
                  autoComplete="off"
                  className="font-mono text-xs"
                />
                <CopyButton getValue={() => newTokenSecret} />
              </div>
              <p className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                {t("tokenSecretWarning")}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setTokenCreateOpen(false);
                  setNewTokenSecret(null);
                }}
              >
                OK
              </Button>
            </div>
          ) : tokenSecretUnavailable ? (
            <div className="space-y-3 py-2">
              <p role="alert" className="text-sm">{t("tokenCreatedSecretUnavailable")}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setTokenCreateOpen(false);
                  setTokenSecretUnavailable(false);
                }}
              >
                OK
              </Button>
            </div>
          ) : (
            <>
              <div className="space-y-4 py-2">
                <div className="space-y-2">
                  <Label>{t("tokenName")}</Label>
                  <Input
                    value={tokenName}
                    onChange={(e) => {
                      setTokenName(e.target.value);
                      setTokenNameError("");
                    }}
                    placeholder={t("tokenNamePlaceholder")}
                  />
                  {tokenNameError && (
                    <p className="text-sm text-destructive">{tokenNameError}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>{t("tokenScope")}</Label>
                  <div className="border rounded-md p-3 space-y-1 max-h-48 overflow-y-auto">
                    {issuableScopes.map((scope) => (
                      <label
                        key={scope}
                        className="flex items-center gap-2 text-sm py-0.5"
                      >
                        <Checkbox
                          checked={tokenSelectedScopes.has(scope)}
                          onCheckedChange={(checked) =>
                            toggleScope(scope, !!checked)
                          }
                        />
                        {scope}
                      </label>
                    ))}
                  </div>
                  {tokenScopeError && (
                    <p className="text-sm text-destructive">{tokenScopeError}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>{t("tokenExpiresAt")}</Label>
                  <Input
                    type="date"
                    value={tokenExpiresAt}
                    onChange={(e) => setTokenExpiresAt(e.target.value)}
                    min={tokenMinExpiresAt}
                    max={tokenMaxExpiresAt}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setTokenCreateOpen(false)}>
                  {tCommon("cancel")}
                </Button>
                <Button onClick={handleCreateToken} disabled={tokenCreating || !tokenName.trim() || tokenSelectedScopes.size === 0 || !tokenExpiresAt}>
                  {tokenCreating && (
                    <Loader2 className="h-4 w-4 animate-spin mr-1" />
                  )}
                  {tCommon("create")}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
