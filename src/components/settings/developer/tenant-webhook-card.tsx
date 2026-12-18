"use client";

import { useLocale } from "next-intl";
import { apiPath } from "@/lib/constants";
import {
  AUDIT_ACTION_GROUP_LABEL,
  TENANT_WEBHOOK_EVENT_GROUPS,
} from "@/lib/constants/audit/audit";
import { BaseWebhookCard } from "@/components/settings/developer/base-webhook-card";

const EVENT_GROUPS = Object.entries(TENANT_WEBHOOK_EVENT_GROUPS).map(
  ([key, actions]) => ({ key, actions }),
);


export function TenantWebhookCard() {
  const locale = useLocale();

  return (
    <BaseWebhookCard
      config={{
        listEndpoint: apiPath.tenantWebhooks(),
        createEndpoint: apiPath.tenantWebhooks(),
        deleteEndpoint: (id) => apiPath.tenantWebhookById(id),
        eventGroups: EVENT_GROUPS,
        groupLabelMap: AUDIT_ACTION_GROUP_LABEL,
        i18nNamespace: "TenantWebhook",
        locale,
      }}
    />
  );
}
