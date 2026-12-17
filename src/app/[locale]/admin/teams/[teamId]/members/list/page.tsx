"use client";

import { useEffect, useState, use, useRef } from "react";
import { useTranslations } from "next-intl";
import { TeamRoleBadge } from "@/components/team/management/team-role-badge";
import { Badge } from "@/components/ui/badge";
import { TeamAddFromTenantSection } from "@/components/team/members/team-add-from-tenant-section";
import { TeamInviteByEmailSection } from "@/components/team/members/team-invite-by-email-section";
import { TeamPendingInvitationsList } from "@/components/team/members/team-pending-invitations-list";
import type { Invitation } from "@/components/team/members/team-pending-invitations-list";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { SectionCardHeader } from "@/components/settings/account/section-card-header";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { MemberInfo } from "@/components/member-info";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { Link } from "@/i18n/navigation";
import { Trash2, Users, Search, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { TEAM_ROLE, API_PATH, apiPath } from "@/lib/constants";
import {
  SCIM_BULK_ADMISSION_MAX,
  SCIM_APPROVE_OUTCOME,
  SCIM_REJECT_OUTCOME,
} from "@/lib/constants/team/scim-admission";
import { fetchApi } from "@/lib/url-helpers";
import { filterMembers } from "@/lib/filter-members";
import { handleStepUpError } from "@/lib/http/handle-step-up-error";
import { API_ERROR, apiErrorToI18nKey } from "@/lib/http/api-error-codes";
import { parseJsonBodyOnce, readApiErrorBody } from "@/lib/http/read-api-error-body";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { SaLiveGrantsNotice } from "@/components/team/security/sa-live-grants-notice";
import type { TeamMemberDisplayApiItem as Member } from "@/lib/team/team-member-display";

interface TeamInfo {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  role: string;
  tenantName?: string;
}

/** The per-member outcomes of a bulk approve/reject response, or null when they are not there. */
function readOutcomes(body: unknown): string[] | null {
  if (typeof body !== "object" || body === null || !("results" in body)) return null;
  const { results } = body;
  if (!Array.isArray(results)) return null;
  const outcomes: string[] = [];
  for (const r of results) {
    if (typeof r !== "object" || r === null || !("outcome" in r) || typeof r.outcome !== "string") return null;
    outcomes.push(r.outcome);
  }
  return outcomes;
}

export default function TeamMembersPage({
  params,
}: {
  params: Promise<{ teamId: string }>;
}) {
  const { teamId } = use(params);
  const t = useTranslations("Team");
  const tAdmin = useTranslations("AdminConsole");
  const tCommon = useTranslations("Common");
  const tApi = useTranslations("ApiErrors");

  const [team, setTeam] = useState<TeamInfo | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [prevTeamId, setPrevTeamId] = useState(teamId);
  if (teamId !== prevTeamId) {
    setPrevTeamId(teamId);
    setTeam(null);
    setLoadError(false);
  }
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [memberSearch, setMemberSearch] = useState("");
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const filteredMembers = filterMembers(members, memberSearch);
  const viewerTenantName = members.find((m) => m.userId === currentUserId)?.tenantName ?? null;
  const addFromTenantName =
    viewerTenantName && team?.tenantName && viewerTenantName !== team.tenantName
      ? team.tenantName
      : null;

  useEffect(() => {
    (async () => {
      try {
        const res = await fetchApi(API_PATH.AUTH_SESSION);
        if (!res.ok) return;
        const d = await res.json();
        setCurrentUserId(d?.user?.id ?? null);
      } catch {
        // best-effort — leave currentUserId null
      }
    })();
  }, []);

  const fetchAll = () => {
    void (async () => {
      try {
        const res = await fetchApi(apiPath.teamById(teamId));
        if (!res.ok) throw new Error("Forbidden");
        const d = await res.json();
        setTeam(d);
        setLoadError(false);
      } catch {
        setTeam(null);
        setLoadError(true);
      }
    })();

    void (async () => {
      try {
        const res = await fetchApi(apiPath.teamMembers(teamId));
        if (!res.ok) return;
        const d = await res.json();
        if (Array.isArray(d)) setMembers(d);
      } catch {
        // best-effort
      }
    })();

    void (async () => {
      try {
        const res = await fetchApi(apiPath.teamInvitations(teamId));
        if (!res.ok) return;
        const d = await res.json();
        if (Array.isArray(d)) setInvitations(d);
      } catch {
        // best-effort
      }
    })();
  };

  useEffect(() => {
    fetchAll();
  }, [teamId]); // eslint-disable-line react-hooks/exhaustive-deps

  const isOwner = team?.role === TEAM_ROLE.OWNER;
  const isAdmin = team?.role === TEAM_ROLE.ADMIN || isOwner;

  // Inline step-up reauth — role change, member removal, and SCIM admission
  // approve/reject are all server-side step-up-gated. The retry arg records
  // which mutation was in flight so the post-reauth retry replays the same one.
  type ReauthRetry =
    | { type: "role"; memberId: string; role: string }
    | { type: "remove"; memberId: string }
    | { type: "approve"; memberId: string; role: string }
    | { type: "reject"; memberId: string }
    | { type: "bulkApprove"; members: { memberId: string; expectedRole: string }[] }
    | { type: "bulkReject"; memberIds: string[] };
  const handleRetryRef = useRef<(arg: ReauthRetry) => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth<ReauthRetry>((arg) => handleRetryRef.current(arg));

  const handleChangeRole = async (memberId: string, role: string) => {
    try {
      // @stepup id:team-member-put
      const res = await fetchApi(apiPath.teamMemberById(teamId, memberId), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "role", memberId, role })) return;
        const error = (await readApiErrorBody(res))?.error;
        if (error) {
          toast.error(tApi(apiErrorToI18nKey(error)));
          return;
        }
        throw new Error("Failed");
      }
      toast.success(t("roleChanged"));
      fetchAll();
    } catch {
      toast.error(t("networkError"));
    }
  };

  const handleRemoveMember = async (memberId: string) => {
    try {
      // @stepup id:team-member-delete
      const res = await fetchApi(apiPath.teamMemberById(teamId, memberId), {
        method: "DELETE",
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "remove", memberId })) return;
        const error = (await readApiErrorBody(res))?.error;
        if (error) {
          toast.error(tApi(apiErrorToI18nKey(error)));
          return;
        }
        throw new Error("Failed");
      }
      toast.success(t("memberRemoved"));
      fetchAll();
    } catch {
      toast.error(t("networkError"));
    }
  };

  // SCIM-pending admission (scim-team-admission-approval, C5). Approve sends
  // back the role shown to the approver as `expectedRole`, so a raise since
  // (another SCIM group add) is caught as SCIM_APPROVAL_ROLE_CHANGED rather
  // than silently admitted.
  const handleApprove = async (memberId: string, role: string) => {
    try {
      // @stepup id:team-member-approve-post
      const res = await fetchApi(apiPath.teamMemberApprove(teamId, memberId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRole: role }),
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "approve", memberId, role })) return;
        const error = (await readApiErrorBody(res))?.error;
        if (error === API_ERROR.SCIM_APPROVAL_ROLE_CHANGED) {
          toast.error(t("approveRoleChanged"));
          fetchAll();
          return;
        }
        // Designed refusals, not transport failures: approving needs the
        // current team key (a keyless admin can still reject), and another
        // admin may have handled the request already.
        if (error === API_ERROR.FORBIDDEN) {
          toast.error(t("approveNeedsKey"));
          return;
        }
        if (error === API_ERROR.SCIM_APPROVAL_TARGET_INACTIVE) {
          toast.error(t("approveTargetLeftTenant"));
          fetchAll();
          return;
        }
        if (error === API_ERROR.CONFLICT || error === API_ERROR.TEAM_BUSY) {
          toast.error(t("approvalBusyRetry"));
          return;
        }
        if (error === API_ERROR.RATE_LIMIT_EXCEEDED) {
          toast.error(tApi("rateLimitExceeded"));
          return;
        }
        if (error === API_ERROR.MEMBER_NOT_FOUND) {
          toast.error(t("requestAlreadyHandled"));
          fetchAll();
          return;
        }
        throw new Error("Failed");
      }
      toast.success(t("memberApproved"));
      fetchAll();
    } catch {
      toast.error(t("networkError"));
    }
  };

  const handleReject = async (memberId: string) => {
    try {
      // @stepup id:team-member-reject-post
      const res = await fetchApi(apiPath.teamMemberReject(teamId, memberId), {
        method: "POST",
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "reject", memberId })) return;
        const error = (await readApiErrorBody(res))?.error;
        if (error === API_ERROR.MEMBER_NOT_FOUND) {
          toast.error(t("requestAlreadyHandled"));
          fetchAll();
          return;
        }
        if (error === API_ERROR.FORBIDDEN) {
          toast.error(t("forbidden"));
          return;
        }
        if (error === API_ERROR.CONFLICT || error === API_ERROR.TEAM_BUSY) {
          toast.error(t("approvalBusyRetry"));
          return;
        }
        if (error === API_ERROR.RATE_LIMIT_EXCEEDED) {
          toast.error(tApi("rateLimitExceeded"));
          return;
        }
        throw new Error("Failed");
      }
      toast.success(t("memberRejected"));
      fetchAll();
    } catch {
      toast.error(t("networkError"));
    }
  };

  // Bulk admission. The list is captured when the dialog is confirmed and is
  // what a step-up retry replays, so a list that changed in between (search,
  // refetch) never alters what the approver confirmed.
  const handleBulkApprove = async (targets: { memberId: string; expectedRole: string }[]) => {
    try {
      // @stepup id:team-member-bulk-approve-post
      const res = await fetchApi(apiPath.teamMembersBulkApprove(teamId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ members: targets }),
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "bulkApprove", members: targets })) return;
        const error = (await readApiErrorBody(res))?.error;
        if (error === API_ERROR.FORBIDDEN) {
          toast.error(t("approveNeedsKey"));
          return;
        }
        if (error === API_ERROR.CONFLICT || error === API_ERROR.TEAM_BUSY) {
          toast.error(t("approvalBusyRetry"));
          return;
        }
        if (error === API_ERROR.RATE_LIMIT_EXCEEDED) {
          toast.error(tApi("rateLimitExceeded"));
          return;
        }
        throw new Error("Failed");
      }
      // The batch has been applied from here on: refresh first, then report.
      fetchAll();
      const outcomes = readOutcomes(await parseJsonBodyOnce(res));
      if (!outcomes) {
        toast.success(t("bulkApproveDone"));
        return;
      }
      const approved = outcomes.filter((o) => o === SCIM_APPROVE_OUTCOME.APPROVED).length;
      const skipped = outcomes.length - approved;
      if (approved === 0 && outcomes.every((o) => o === SCIM_APPROVE_OUTCOME.NOT_FOUND)) {
        toast.error(t("requestAlreadyHandled"));
      } else {
        if (approved > 0) toast.success(t("bulkApproved", { count: approved }));
        if (skipped > 0) toast.error(t("bulkApproveSkipped", { count: skipped }));
      }
    } catch {
      toast.error(t("networkError"));
    }
  };

  const handleBulkReject = async (memberIds: string[]) => {
    try {
      // @stepup id:team-member-bulk-reject-post
      const res = await fetchApi(apiPath.teamMembersBulkReject(teamId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memberIds }),
      });
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "bulkReject", memberIds })) return;
        const error = (await readApiErrorBody(res))?.error;
        if (error === API_ERROR.FORBIDDEN) {
          toast.error(t("forbidden"));
          return;
        }
        if (error === API_ERROR.CONFLICT || error === API_ERROR.TEAM_BUSY) {
          toast.error(t("approvalBusyRetry"));
          return;
        }
        if (error === API_ERROR.RATE_LIMIT_EXCEEDED) {
          toast.error(tApi("rateLimitExceeded"));
          return;
        }
        throw new Error("Failed");
      }
      // The batch has been applied from here on: refresh first, then report.
      fetchAll();
      const outcomes = readOutcomes(await parseJsonBodyOnce(res));
      if (!outcomes) {
        toast.success(t("bulkRejectDone"));
        return;
      }
      const rejected = outcomes.filter((o) => o === SCIM_REJECT_OUTCOME.REJECTED).length;
      const skipped = outcomes.length - rejected;
      if (rejected === 0 && outcomes.every((o) => o === SCIM_REJECT_OUTCOME.NOT_FOUND)) {
        toast.error(t("requestAlreadyHandled"));
      } else {
        if (rejected > 0) toast.success(t("bulkRejected", { count: rejected }));
        if (skipped > 0) toast.error(t("bulkRejectSkipped", { count: skipped }));
      }
    } catch {
      toast.error(t("networkError"));
    }
  };

  useEffect(() => {
    handleRetryRef.current = async (retry) => {
      if (retry.type === "role") await handleChangeRole(retry.memberId, retry.role);
      else if (retry.type === "remove") await handleRemoveMember(retry.memberId);
      else if (retry.type === "approve") await handleApprove(retry.memberId, retry.role);
      else if (retry.type === "reject") await handleReject(retry.memberId);
      else if (retry.type === "bulkApprove") await handleBulkApprove(retry.members);
      else if (retry.type === "bulkReject") await handleBulkReject(retry.memberIds);
    };
  });

  if (!team) {
    if (loadError) {
      return (
        <Card>
          <CardContent>
            <div className="flex flex-col items-start gap-3">
              <h1 className="text-xl font-semibold">{t("forbidden")}</h1>
              <p className="text-sm text-muted-foreground">{t("noTeamsDesc")}</p>
              <Button variant="ghost" asChild>
                <Link href="/dashboard/teams">{t("manage")}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      );
    }
    return (
      <div className="flex items-center justify-center py-12">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  // Bulk admission targets: the pending rows the list shows (the search box
  // narrows them), capped at what one request may carry, in display order.
  const pendingShown = filteredMembers.filter((m) => m.pendingApproval);
  const approvableShown = pendingShown.filter((m) => !m.pendingTenantInactive);
  const bulkApproveRows = approvableShown.slice(0, SCIM_BULK_ADMISSION_MAX);
  const bulkRejectRows = pendingShown.slice(0, SCIM_BULK_ADMISSION_MAX);
  const bulkApproveCountOf = (role: string) => bulkApproveRows.filter((m) => m.role === role).length;
  const bulkApproveAdminCount = bulkApproveCountOf(TEAM_ROLE.ADMIN);
  const bulkApproveOtherRoleCounts = [TEAM_ROLE.MEMBER, TEAM_ROLE.VIEWER]
    .map((role) => ({ role, count: bulkApproveCountOf(role) }))
    .filter(({ count }) => count > 0);
  const bulkRoleLabel: Record<string, string> = {
    [TEAM_ROLE.ADMIN]: t("roleAdmin"),
    [TEAM_ROLE.MEMBER]: t("roleMember"),
    [TEAM_ROLE.VIEWER]: t("roleViewer"),
  };

  return (
    <div className="space-y-4">
      <Card>
        <SectionCardHeader
          icon={Users}
          title={t("memberListTitle")}
          description={t("memberListDescription")}
        />
        <CardContent className="space-y-4">
          {isAdmin && (
            <div>
              <Button size="sm" onClick={() => setAddDialogOpen(true)}>
                <UserPlus className="h-4 w-4 mr-2" />
                {tAdmin("memberAddButton")}
              </Button>
            </div>
          )}
          {members.length > 0 && (
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder={t("searchMembers")}
                value={memberSearch}
                onChange={(e) => setMemberSearch(e.target.value)}
                className="pl-9"
              />
            </div>
          )}
          {isAdmin && members.some((m) => m.pendingApproval) && (
            <p className="mb-2 text-xs text-muted-foreground">{t("approveRoleNote")}</p>
          )}
          {isAdmin && (bulkApproveRows.length >= 2 || bulkRejectRows.length >= 2) && (
            <div className="flex flex-wrap items-center gap-2">
              {bulkApproveRows.length >= 2 && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button size="sm">
                      {t("bulkApproveButton", { count: bulkApproveRows.length })}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        {t("bulkApproveButton", { count: bulkApproveRows.length })}
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        {t("bulkApproveConfirm", { count: bulkApproveRows.length })}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="space-y-1 text-sm">
                      {bulkApproveOtherRoleCounts.map(({ role, count }) => (
                        <p key={role}>
                          {t("bulkApproveRoleCount", { role: bulkRoleLabel[role], count })}
                        </p>
                      ))}
                      {bulkApproveAdminCount > 0 && (
                        <p className="font-semibold text-destructive">
                          {t("bulkApproveAdminCount", {
                            role: bulkRoleLabel[TEAM_ROLE.ADMIN],
                            count: bulkApproveAdminCount,
                          })}
                        </p>
                      )}
                      {approvableShown.length > bulkApproveRows.length && (
                        <p className="text-muted-foreground">
                          {t("bulkRemainingNote", { count: approvableShown.length - bulkApproveRows.length })}
                        </p>
                      )}
                    </div>
                    <AlertDialogFooter>
                      <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() =>
                          handleBulkApprove(
                            bulkApproveRows.map((m) => ({ memberId: m.id, expectedRole: m.role })),
                          )
                        }
                      >
                        {t("approveButton")}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
              {bulkRejectRows.length >= 2 && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="outline" size="sm">
                      {t("bulkRejectButton", { count: bulkRejectRows.length })}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        {t("bulkRejectButton", { count: bulkRejectRows.length })}
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        {t("bulkRejectConfirm", { count: bulkRejectRows.length })}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    {pendingShown.length > bulkRejectRows.length && (
                      <p className="text-sm text-muted-foreground">
                        {t("bulkRemainingNote", { count: pendingShown.length - bulkRejectRows.length })}
                      </p>
                    )}
                    <AlertDialogFooter>
                      <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => handleBulkReject(bulkRejectRows.map((m) => m.id))}
                      >
                        {t("rejectButton")}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </div>
          )}
          {members.length > 0 && filteredMembers.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t("noMatchingMembers")}
            </p>
          ) : (
            <div className="max-h-96 space-y-2 overflow-y-auto">
              {filteredMembers.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center gap-3 rounded-xl border bg-card/80 p-3 transition-colors hover:bg-accent/30 dark:hover:bg-accent/50"
                >
                  <MemberInfo
                    name={m.name}
                    email={m.email}
                    image={m.image}
                    isCurrentUser={m.userId === currentUserId}
                    tenantName={m.tenantName}
                    viewerTenantName={viewerTenantName}
                  />
                  {m.departed && (
                    <Badge variant="outline" title={t("departedMemberHint")}>
                      {t("departedMember")}
                    </Badge>
                  )}
                  {m.pendingApproval ? (
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">{t("awaitingApprovalBadge")}</Badge>
                      {m.pendingTenantInactive && (
                        <Badge variant="outline" title={t("pendingTenantInactiveHint")}>
                          {t("pendingTenantInactive")}
                        </Badge>
                      )}
                      <TeamRoleBadge role={m.role} />
                      {isAdmin && (
                        <>
                          {!m.pendingTenantInactive && (
                            <Button size="sm" onClick={() => handleApprove(m.id, m.role)}>
                              {t("approveButton")}
                            </Button>
                          )}
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button variant="outline" size="sm">
                                {t("rejectButton")}
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>{t("rejectButton")}</AlertDialogTitle>
                                <AlertDialogDescription>{t("rejectConfirm")}</AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
                                <AlertDialogAction onClick={() => handleReject(m.id)}>
                                  {t("rejectButton")}
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </>
                      )}
                    </div>
                  ) : isAdmin && m.role !== TEAM_ROLE.OWNER && m.userId !== currentUserId ? (
                    <div className="flex items-center gap-2">
                      {/* A departed member's role cannot change; removal is the one action. */}
                      {!m.departed && (
                        <Select value={m.role} onValueChange={(v) => handleChangeRole(m.id, v)}>
                          <SelectTrigger className="w-28 h-8">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={TEAM_ROLE.ADMIN}>{t("roleAdmin")}</SelectItem>
                            <SelectItem value={TEAM_ROLE.MEMBER}>{t("roleMember")}</SelectItem>
                            <SelectItem value={TEAM_ROLE.VIEWER}>{t("roleViewer")}</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-8 w-8">
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{t("removeMember")}</AlertDialogTitle>
                            <AlertDialogDescription>{t("removeMemberConfirm")}</AlertDialogDescription>
                            <SaLiveGrantsNotice teamId={teamId} context="removal" />
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
                            <AlertDialogAction onClick={() => handleRemoveMember(m.id)}>
                              {t("removeMember")}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  ) : (
                    <TeamRoleBadge role={m.role} />
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Always render the pending-invitations card. Empty state is shown
          inside the component, so the card position is stable (no layout
          shift when the first invitation appears). */}
      <Card>
        <CardContent className="pt-6">
          <TeamPendingInvitationsList
            invitations={invitations}
            teamId={teamId}
            onCancel={fetchAll}
          />
        </CardContent>
      </Card>

      <Dialog open={addDialogOpen} onOpenChange={setAddDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{tAdmin("memberAddButton")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-6">
            <TeamAddFromTenantSection
              teamId={teamId}
              teamTenantName={addFromTenantName}
              onSuccess={() => { fetchAll(); setAddDialogOpen(false); }}
            />
            <Separator />
            {/* Stays open: the issued link is shown once, in this dialog. */}
            <TeamInviteByEmailSection teamId={teamId} onSuccess={fetchAll} />
          </div>
        </DialogContent>
      </Dialog>

      <RecentSessionRequiredDialog
        {...inlineReauth.recentSessionDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <PasskeyReauthDialog
        {...inlineReauth.reauthDialogProps}
        cancelLabel={tCommon("cancel")}
      />
    </div>
  );
}
