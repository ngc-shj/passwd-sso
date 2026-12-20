/**
 * E2E: a team admin manages the team's service accounts
 * (docs/archive/review/team-admin-service-accounts-plan.md, E2E).
 *
 * The actor is a team ADMIN who is only a tenant MEMBER (teamMember) and holds
 * the team key, which the team OWNER's client distributes to them for real
 * (pending-key distribution on the owner's unlock). With the tenant policy on,
 * the actor creates an SA on the team page, registers its host key, issues a
 * grants:read token, grants a team entry to it, and the token fetches the
 * entry. With the policy off, the same token still fetches (C4: the policy
 * gates management, not existing tokens) and the page shows the notice instead
 * of the create button.
 *
 * The policy is set in beforeAll and restored in afterAll through a DB helper.
 */
import { test, expect, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { canonicalEcPublicJwk, saPublicKeyFingerprint } from "../../src/lib/crypto/crypto-sa-grant";
import { displayFingerprint } from "../../src/lib/team/sa-grant-ui";
import { getAuthState } from "../helpers/fixtures";
import { injectSession } from "../helpers/auth";
import { closePool, refreshSessionRecency } from "../helpers/db";
import {
  isTeamKeyDistributed,
  seedTeamMember,
  setTeamServiceAccountManagement,
  teamIdBySlug,
} from "../helpers/team";
import { TeamsPage } from "../page-objects/teams.page";
import { TeamDashboardPage } from "../page-objects/team-dashboard.page";
import { PasswordEntryPage } from "../page-objects/password-entry.page";
import { VaultLockPage } from "../page-objects/vault-lock.page";

const MS_PER_DAY = 86_400_000;
const NOTICE = /チームによるサービスアカウントの管理がオフ|Team management of service accounts is turned off/;

test.describe.serial("Team service-account management", () => {
  const ts = Date.now();
  const TEAM_NAME = `E2E-TeamSa-${ts}`;
  const TEAM_SLUG = `e2e-team-sa-${ts}`;
  const ENTRY_TITLE = `E2E TeamSa Entry ${ts}`;
  const SA_NAME = `e2e-team-sa-${ts}`;

  let previousPolicy: boolean | undefined;
  let ownerContext: BrowserContext;
  let ownerPage: Page;
  let actorContext: BrowserContext;
  let actorPage: Page;
  let teamId: string;
  let publicJwk: string;
  let fingerprint: string;
  let tokenSecret: string;
  let entryId: string;

  const grantPosts: string[] = [];

  test.beforeAll(async ({ browser }) => {
    const { teamOwner, teamMember } = getAuthState();
    previousPolicy = await setTeamServiceAccountManagement(true);

    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
    publicJwk = await canonicalEcPublicJwk(
      JSON.stringify({ crv: exported.crv, kty: exported.kty, x: exported.x, y: exported.y }),
    );
    fingerprint = await saPublicKeyFingerprint(publicJwk);

    ownerContext = await browser.newContext();
    await injectSession(ownerContext, teamOwner.sessionToken);
    ownerPage = await ownerContext.newPage();

    actorContext = await browser.newContext();
    await injectSession(actorContext, teamMember.sessionToken);
    actorPage = await actorContext.newPage();
    actorPage.on("request", (req) => {
      if (req.method() === "POST" && /\/api\/teams\/[^/]+\/passwords\/[^/]+\/sa-grants$/.test(req.url())) {
        grantPosts.push(req.url());
      }
    });
  });

  test.afterAll(async () => {
    if (previousPolicy !== undefined) await setTeamServiceAccountManagement(previousPolicy);
    await ownerContext?.close();
    await actorContext?.close();
    await closePool();
  });

  const fetchGrant = (request: APIRequestContext) =>
    request.get(`/api/v1/sa/grants/${entryId}`, { headers: { authorization: `Bearer ${tokenSecret}` } });

  test("the owner creates the team and an entry, and distributes the key to the team ADMIN", async ({}, testInfo) => {
    testInfo.setTimeout(120_000);
    const { teamOwner, teamMember } = getAuthState();

    await ownerPage.goto("/ja/admin/tenant/teams");
    const teams = new TeamsPage(ownerPage);
    await expect(teams.createTeamButton).toBeVisible({ timeout: 15_000 });
    await teams.createTeam(TEAM_NAME, TEAM_SLUG, undefined, teamOwner.passphrase!);
    await expect(teams.teamByName(TEAM_NAME)).toBeVisible({ timeout: 15_000 });

    // teamMember is a tenant MEMBER; as a team ADMIN with the key pending, the
    // owner's next unlock wraps the team key to them.
    teamId = await teamIdBySlug(TEAM_SLUG);
    await seedTeamMember({ teamId, userId: teamMember.id, role: "ADMIN" });

    await ownerPage.goto(`/ja/dashboard/teams/${teamId}`);
    await expect(ownerPage.locator("#unlock-passphrase")).toBeVisible({ timeout: 15_000 });
    await new VaultLockPage(ownerPage).unlockAndWait(teamOwner.passphrase!);
    await expect.poll(() => isTeamKeyDistributed(teamId, teamMember.id), { timeout: 30_000 }).toBe(true);

    await new TeamDashboardPage(ownerPage).createNewPassword();
    const entryPage = new PasswordEntryPage(ownerPage);
    await entryPage.fill({ title: ENTRY_TITLE, username: "team-sa@example.com", password: "TeamSaSecret!42" });
    await entryPage.save();
    await expect(ownerPage.getByText(ENTRY_TITLE).first()).toBeVisible({ timeout: 15_000 });
  });

  test("the team ADMIN reaches the page through one nav link and creates the service account", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamMember } = getAuthState();

    await actorPage.goto(`/ja/admin/teams/${teamId}/general`);
    const nav = actorPage
      .getByRole("link", { name: /^サービスアカウント$|^Service accounts$/ })
      .and(actorPage.locator(`a[href$="/admin/teams/${teamId}/service-accounts"]`));
    await expect(nav).toHaveCount(1, { timeout: 15_000 });
    await nav.click();
    await actorPage.waitForURL(new RegExp(`/admin/teams/${teamId}/service-accounts$`), { timeout: 15_000 });

    await refreshSessionRecency(teamMember.sessionToken);
    await actorPage.getByRole("button", { name: /^サービスアカウントを作成$|^Create Service Account$/ }).click();
    const createDialog = actorPage.getByRole("dialog");
    await createDialog.getByPlaceholder(/^例: ci-bot$|^e\.g\. ci-bot$/).fill(SA_NAME);
    // The team surface has no team picker: the SA is bound to this team.
    await expect(createDialog.getByLabel(/^チーム$|^Team$/)).toHaveCount(0);
    await createDialog.getByRole("button", { name: /^作成$|^Create$/ }).click();
    await expect(createDialog).toBeHidden({ timeout: 15_000 });
    // Step-up was satisfied by the fresh session: no reauth prompt.
    await expect(actorPage.getByRole("alertdialog")).toHaveCount(0);

    await expect(actorPage.getByRole("button", { name: new RegExp(SA_NAME) })).toBeVisible({ timeout: 15_000 });
  });

  test("registers the host key and issues a grants:read token", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamMember } = getAuthState();

    await actorPage.getByRole("button", { name: new RegExp(SA_NAME) }).click();
    await actorPage.getByLabel(/公開鍵 \(JWK\)|Public key \(JWK\)/).fill(publicJwk);
    await expect(actorPage.getByTestId("sa-public-key-pasted-fingerprint")).toHaveText(fingerprint);
    await refreshSessionRecency(teamMember.sessionToken);
    await actorPage.getByRole("button", { name: /^鍵を登録$|^Register key$/ }).click();
    await expect(actorPage.getByTestId("sa-public-key-fingerprint")).toHaveText(displayFingerprint(fingerprint), {
      timeout: 15_000,
    });

    await refreshSessionRecency(teamMember.sessionToken);
    await actorPage.getByRole("button", { name: /^トークンを発行$|^Create Token$/ }).click();
    const dialog = actorPage.getByRole("dialog");
    await dialog.getByPlaceholder(/^例: deploy-token$|^e\.g\. deploy-token$/).fill("e2e-team-token");
    // FR4: the team surface offers no access-request:create.
    await expect(dialog.getByRole("checkbox", { name: "access-request:create" })).toHaveCount(0);
    await dialog.getByRole("checkbox", { name: "grants:read" }).check();
    const expiresAt = new Date(Date.now() + 7 * MS_PER_DAY).toISOString().split("T")[0];
    await dialog.locator('input[type="date"]').fill(expiresAt);
    await dialog.getByRole("button", { name: /^作成$|^Create$/ }).click();

    const secret = dialog.locator("input[readonly]");
    await expect(secret).toHaveValue(/^sa_/, { timeout: 15_000 });
    tokenSecret = await secret.inputValue();
    await dialog.getByRole("button", { name: "OK", exact: true }).click();
    await expect(dialog).toBeHidden();
  });

  test("grants the entry to the service account from the team vault", async ({}, testInfo) => {
    testInfo.setTimeout(90_000);
    const { teamMember } = getAuthState();

    await actorPage.goto(`/ja/dashboard/teams/${teamId}`);
    await expect(actorPage.locator("#unlock-passphrase")).toBeVisible({ timeout: 15_000 });
    await new VaultLockPage(actorPage).unlockAndWait(teamMember.passphrase!);
    await actorPage.getByText(ENTRY_TITLE).first().click();
    const panel = actorPage.getByTestId("machine-access-panel");
    await expect(panel).toBeVisible({ timeout: 15_000 });

    await refreshSessionRecency(teamMember.sessionToken);
    await panel.getByRole("button", { name: /^アクセスを付与$|^Grant access$/ }).click();
    const dialog = actorPage.getByRole("dialog");
    await dialog.getByRole("radio", { name: SA_NAME }).check();
    await dialog.getByLabel(/ホストに表示されたフィンガープリント|Fingerprint printed on the host/).fill(fingerprint);
    await dialog.getByRole("button", { name: /^アクセスを付与$|^Grant access$/ }).click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });

    expect(grantPosts).toHaveLength(1);
    entryId = /\/passwords\/([^/]+)\/sa-grants$/.exec(grantPosts[0])?.[1] ?? "";
    expect(entryId).not.toBe("");
    await expect(actorPage.getByTestId("sa-grant-row").filter({ hasText: SA_NAME })).toContainText(/有効|Live/, {
      timeout: 15_000,
    });
  });

  test("the token fetches the granted entry", async ({ request }) => {
    const res = await fetchGrant(request);
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.entry).toMatchObject({ id: entryId, teamId });
    expect(body.grant.encryptedItemKey).toEqual(expect.any(String));
  });

  test("with the policy off the token still fetches and the page shows the notice", async ({ request }) => {
    await setTeamServiceAccountManagement(false);

    const res = await fetchGrant(request);
    expect(res.status()).toBe(200);
    expect((await res.json()).entry.id).toBe(entryId);

    await actorPage.goto(`/ja/admin/teams/${teamId}/service-accounts`);
    await expect(actorPage.getByRole("status").filter({ hasText: NOTICE })).toBeVisible({ timeout: 15_000 });
    await expect(actorPage.getByRole("button", { name: /^サービスアカウントを作成$|^Create Service Account$/ })).toHaveCount(0);
    await expect(actorPage.getByRole("button", { name: new RegExp(SA_NAME) })).toBeVisible();
  });
});
