"use client";

import { use } from "react";
import { ServiceAccountCard } from "@/components/settings/developer/service-account-card";

export default function TeamServiceAccountsPage({
  params,
}: {
  params: Promise<{ teamId: string }>;
}) {
  const { teamId } = use(params);

  return <ServiceAccountCard scope={{ kind: "team", teamId }} />;
}
