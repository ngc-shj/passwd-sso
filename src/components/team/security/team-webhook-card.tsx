"use client";

import { apiPath } from "@/lib/constants";
import {
  AUDIT_ACTION_GROUP_LABEL,
  TEAM_WEBHOOK_EVENT_GROUPS,
} from "@/lib/constants/audit/audit";
import { BaseWebhookCard } from "@/components/settings/developer/base-webhook-card";

const EVENT_GROUPS = Object.entries(TEAM_WEBHOOK_EVENT_GROUPS).map(
  ([key, actions]) => ({ key, actions }),
);


interface Props {
  teamId: string;
  locale: string;
}

export function TeamWebhookCard({ teamId, locale }: Props) {
  return (
    <BaseWebhookCard
      config={{
        listEndpoint: apiPath.teamWebhooks(teamId),
        createEndpoint: apiPath.teamWebhooks(teamId),
        deleteEndpoint: (id) => apiPath.teamWebhookById(teamId, id),
        eventGroups: EVENT_GROUPS,
        groupLabelMap: AUDIT_ACTION_GROUP_LABEL,
        i18nNamespace: "TeamWebhook",
        locale,
        fetchDeps: [teamId],
      }}
    />
  );
}
