import { z } from "zod";
import {
  SA_TOKEN_ISSUABLE_SCOPES,
  SA_TEAM_TOKEN_ISSUABLE_SCOPES,
  MAX_SA_TOKEN_EXPIRY_DAYS,
} from "@/lib/constants/auth/service-account";
import { NAME_MAX_LENGTH } from "./common";
import { MS_PER_DAY } from "@/lib/constants/time";

// ─── Service Account ──────────────────────────────────────

export const serviceAccountCreateSchema = z.object({
  name: z.string().min(1).max(NAME_MAX_LENGTH),
  description: z.string().max(1000).optional(),
  teamId: z.string().uuid().optional(),
});

const serviceAccountUpdateFields = z.object({
  name: z.string().min(1).max(NAME_MAX_LENGTH).optional(),
  description: z.string().max(1000).nullable().optional(),
  isActive: z.boolean().optional(),
});

// An update names at least one field: an empty body would write nothing yet
// be audited as an update.
const namesAField = (input: Record<string, unknown>) => Object.values(input).some((v) => v !== undefined);
const NO_FIELD_MESSAGE = "At least one of name, description or isActive is required";

export const serviceAccountUpdateSchema = serviceAccountUpdateFields.refine(namesAField, { message: NO_FIELD_MESSAGE });

// Team surface (team-admin-service-accounts plan C2 I2/I3): strict, and no
// `teamId` — the service binds the SA to the addressed team.
export const teamServiceAccountCreateSchema = serviceAccountCreateSchema.omit({ teamId: true }).strict();

export const teamServiceAccountUpdateSchema = serviceAccountUpdateFields
  .strict()
  .refine(namesAField, { message: NO_FIELD_MESSAGE });

// ─── Service Account Token ────────────────────────────────

const saTokenExpiresAt = z.coerce.date().refine(
  // Elapsed time, not a server-local calendar step (setDate), so the bound
  // does not move with the server's timezone or a DST change in the window.
  (d) => {
    const now = Date.now();
    return d.getTime() > now && d.getTime() <= now + MAX_SA_TOKEN_EXPIRY_DAYS * MS_PER_DAY;
  },
  {
    message: `Expiry must be in the future and within ${MAX_SA_TOKEN_EXPIRY_DAYS} days`,
  },
);

export const saTokenCreateSchema = z.object({
  name: z.string().min(1).max(NAME_MAX_LENGTH),
  scope: z.array(z.enum(SA_TOKEN_ISSUABLE_SCOPES)).min(1)
    .transform((v) => [...new Set(v)]),
  expiresAt: saTokenExpiresAt,
});

// Team-issued tokens carry at most FR4's scopes; unknown fields are refused.
export const saTeamTokenCreateSchema = z.object({
  name: z.string().min(1).max(NAME_MAX_LENGTH),
  scope: z.array(z.enum(SA_TEAM_TOKEN_ISSUABLE_SCOPES)).min(1)
    .transform((v) => [...new Set(v)]),
  expiresAt: saTokenExpiresAt,
}).strict();

// ─── Type Exports ──────────────────────────────────────────

export type ServiceAccountCreateInput = z.infer<
  typeof serviceAccountCreateSchema
>;
export type ServiceAccountUpdateInput = z.infer<
  typeof serviceAccountUpdateSchema
>;
export type SaTokenCreateInput = z.infer<typeof saTokenCreateSchema>;
export type TeamServiceAccountCreateInput = z.infer<typeof teamServiceAccountCreateSchema>;
export type SaTeamTokenCreateInput = z.infer<typeof saTeamTokenCreateSchema>;
