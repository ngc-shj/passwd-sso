/**
 * E2E: machine access to a team entry (docs/archive/review/service-account-entry-grants-plan.md C7).
 *
 * Register an SA public key -> grant with a wrong fingerprint (no POST is sent)
 * -> grant with the right one -> the grant lists as live -> a re-key
 * invalidates it -> refresh (the host fingerprint is asked for again) -> live
 * -> revoke.
 *
 * The browser is the only place the entry's ItemKey is unwrapped and wrapped to
 * the SA, so the grant itself is driven through the UI. The team, the entry
 * (with a real ItemKey) and the SA are created through the UI too: the SA is
 * bound to the team in its create dialog, and the grant dialog offering it is
 * the proof the binding reached the server. The re-key's effect on the grant is written as the item_key_id trigger writes it
 * (the rotation and re-key UI have their own specs; real-DB tests drive the
 * production re-key route into that trigger).
 */
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { canonicalEcPublicJwk, saPublicKeyFingerprint } from "../../src/lib/crypto/crypto-sa-grant";
import { displayFingerprint } from "../../src/lib/team/sa-grant-ui";
import { getAuthState } from "../helpers/fixtures";
import { injectSession } from "../helpers/auth";
import { closePool, invalidateSaGrantsForItemKeyChange, refreshSessionRecency } from "../helpers/db";
import { TeamsPage } from "../page-objects/teams.page";
import { TeamDashboardPage } from "../page-objects/team-dashboard.page";
import { PasswordEntryPage } from "../page-objects/password-entry.page";
import { VaultLockPage } from "../page-objects/vault-lock.page";

test.describe.serial("Service account entry grants", () => {
  const ts = Date.now();
  const TEAM_NAME = `E2E-SaGrant-${ts}`;
  const TEAM_SLUG = `e2e-sa-grant-${ts}`;
  const ENTRY_TITLE = `E2E SaGrant Entry ${ts}`;
  const SA_NAME = `e2e-sa-${ts}`;

  let context: BrowserContext;
  let teamPage: Page;
  let adminPage: Page;
  let publicJwk: string;
  let fingerprint: string;

  const grantPosts: string[] = [];

  test.beforeAll(async ({ browser }) => {
    const { teamOwner } = getAuthState();

    // A fresh P-256 key pair: the private half stays here, as it would on the host.
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
    publicJwk = await canonicalEcPublicJwk(
      JSON.stringify({ crv: exported.crv, kty: exported.kty, x: exported.x, y: exported.y }),
    );
    fingerprint = await saPublicKeyFingerprint(publicJwk);

    context = await browser.newContext();
    await injectSession(context, teamOwner.sessionToken);
    teamPage = await context.newPage();
    adminPage = await context.newPage();

    teamPage.on("request", (req) => {
      if (req.method() === "POST" && /\/api\/teams\/[^/]+\/passwords\/[^/]+\/sa-grants$/.test(req.url())) {
        grantPosts.push(req.url());
      }
    });
  });

  test.afterAll(async () => {
    await context?.close();
    await closePool();
  });

  test("owner creates a team and an entry through the UI", async ({}, testInfo) => {
    testInfo.setTimeout(90_000);
    const { teamOwner } = getAuthState();
    await teamPage.goto("/ja/admin/tenant/teams");
    const teams = new TeamsPage(teamPage);
    await expect(teams.createTeamButton).toBeVisible({ timeout: 15_000 });
    await teams.createTeam(TEAM_NAME, TEAM_SLUG, undefined, teamOwner.passphrase!);
    await expect(teams.teamByName(TEAM_NAME)).toBeVisible({ timeout: 15_000 });

    await teams.openTeamVault(TEAM_NAME, teamOwner.passphrase!);

    const dashboard = new TeamDashboardPage(teamPage);
    await dashboard.createNewPassword();
    const entryPage = new PasswordEntryPage(teamPage);
    await entryPage.fill({ title: ENTRY_TITLE, username: "sa-grant@example.com", password: "SaGrantSecret!42" });
    await entryPage.save();
    await expect(teamPage.getByText(ENTRY_TITLE).first()).toBeVisible({ timeout: 15_000 });
  });

  test("a tenant admin creates the service account bound to the team and registers its key", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamOwner } = getAuthState();
    await refreshSessionRecency(teamOwner.sessionToken);

    await adminPage.goto("/ja/admin/tenant/machine-identity/service-accounts/accounts");
    await adminPage.getByRole("button", { name: /^サービスアカウントを作成$|^Create Service Account$/ }).click();
    const createDialog = adminPage.getByRole("dialog");
    await createDialog.getByPlaceholder(/^例: ci-bot$|^e\.g\. ci-bot$/).fill(SA_NAME);
    await createDialog.getByLabel(/^チーム$|^Team$/).click();
    await adminPage.getByRole("option", { name: `${TEAM_NAME} (${TEAM_SLUG})`, exact: true }).click();
    await createDialog.getByRole("button", { name: /^作成$|^Create$/ }).click();
    await expect(createDialog).toBeHidden({ timeout: 15_000 });

    const row = adminPage.getByRole("button", { name: new RegExp(SA_NAME) });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText(`${TEAM_NAME} (${TEAM_SLUG})`);

    await adminPage.getByText(SA_NAME).first().click();
    await adminPage.getByLabel(/公開鍵 \(JWK\)|Public key \(JWK\)/).fill(publicJwk);
    await expect(adminPage.getByTestId("sa-public-key-pasted-fingerprint")).toHaveText(fingerprint);

    await refreshSessionRecency(teamOwner.sessionToken);
    await adminPage.getByRole("button", { name: /^鍵を登録$|^Register key$/ }).click();
    await expect(adminPage.getByTestId("sa-public-key-fingerprint")).toHaveText(displayFingerprint(fingerprint), {
      timeout: 15_000,
    });
  });

  test("a wrong fingerprint keeps the grant disabled and sends no POST", async () => {
    await teamPage.getByText(ENTRY_TITLE).first().click();
    const panel = teamPage.getByTestId("machine-access-panel");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await panel.getByRole("button", { name: /^アクセスを付与$|^Grant access$/ }).click();

    const dialog = teamPage.getByRole("dialog");
    await dialog.getByRole("radio", { name: SA_NAME }).check();
    const paste = dialog.getByLabel(/ホストに表示されたフィンガープリント|Fingerprint printed on the host/);
    const confirm = dialog.getByRole("button", { name: /^アクセスを付与$|^Grant access$/ });

    await paste.fill("f".repeat(64));
    await expect(confirm).toBeDisabled();
    await paste.fill(fingerprint.slice(0, 63));
    await expect(confirm).toBeDisabled();
    expect(grantPosts).toEqual([]);
  });

  test("the right fingerprint grants access and the grant lists as live", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamOwner } = getAuthState();
    await refreshSessionRecency(teamOwner.sessionToken);

    const dialog = teamPage.getByRole("dialog");
    await dialog
      .getByLabel(/ホストに表示されたフィンガープリント|Fingerprint printed on the host/)
      .fill(`  ${fingerprint.toUpperCase()}  `);
    const confirm = dialog.getByRole("button", { name: /^アクセスを付与$|^Grant access$/ });
    await expect(confirm).toBeEnabled();
    await confirm.click();

    await expect(dialog).toBeHidden({ timeout: 20_000 });
    expect(grantPosts).toHaveLength(1);
    const row = teamPage.getByTestId("sa-grant-row").filter({ hasText: SA_NAME });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText(/有効|Live/);
  });

  test("a re-key of the entry leaves the grant needing a refresh", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamOwner } = getAuthState();
    const entryId = /\/passwords\/([^/]+)\/sa-grants$/.exec(grantPosts[0] ?? "")?.[1] ?? "";
    expect(entryId).not.toBe("");
    expect(await invalidateSaGrantsForItemKeyChange(entryId)).toBe(1);

    await teamPage.reload();
    await expect(teamPage.locator("#unlock-passphrase")).toBeVisible({ timeout: 15_000 });
    await new VaultLockPage(teamPage).unlockAndWait(teamOwner.passphrase!);
    await teamPage.getByText(ENTRY_TITLE).first().click();
    const row = teamPage.getByTestId("sa-grant-row").filter({ hasText: SA_NAME });
    await expect(row).toContainText(/更新が必要|Needs refresh/, { timeout: 15_000 });
    await expect(row).toContainText(/鍵が再生成|re-keyed/);
  });

  test("refreshing asks for the host fingerprint again and makes the grant live", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamOwner } = getAuthState();
    await refreshSessionRecency(teamOwner.sessionToken);

    const row = teamPage.getByTestId("sa-grant-row").filter({ hasText: SA_NAME });
    await row.getByRole("button", { name: /^更新$|^Refresh$/ }).click();
    const dialog = teamPage.getByRole("dialog");
    const confirm = dialog.getByRole("button", { name: /^付与を更新$|^Refresh grant$/ });
    const paste = dialog.getByLabel(/ホストに表示されたフィンガープリント|Fingerprint printed on the host/);
    await expect(paste).toBeVisible({ timeout: 15_000 });
    await expect(confirm).toBeDisabled();

    await paste.fill(fingerprint);
    await expect(confirm).toBeEnabled();
    await confirm.click();

    await expect(dialog).toBeHidden({ timeout: 20_000 });
    expect(grantPosts).toHaveLength(2);
    await expect(row).toContainText(/有効|Live/, { timeout: 15_000 });
  });

  test("revoking removes the grant after the confirmation", async ({}, testInfo) => {
    testInfo.setTimeout(60_000);
    const { teamOwner } = getAuthState();
    await refreshSessionRecency(teamOwner.sessionToken);

    const row = teamPage.getByTestId("sa-grant-row").filter({ hasText: SA_NAME });
    await row.getByRole("button", { name: /^取り消し$|^Revoke$/ }).click();
    const confirmation = teamPage.getByRole("alertdialog");
    await expect(confirmation).toContainText(SA_NAME);
    await confirmation.getByRole("button", { name: /^取り消し$|^Revoke$/ }).click();
    await expect(teamPage.getByTestId("sa-grant-row")).toHaveCount(0, { timeout: 15_000 });
  });
});
