import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { VaultLockPage } from "./vault-lock.page";

export class TeamsPage {
  constructor(private page: Page) {}

  get createTeamButton() {
    return this.page.getByRole("button", { name: /Create Team|チームを作成/i });
  }

  get teamNameInput() {
    return this.page.locator("#team-name");
  }

  get teamSlugInput() {
    return this.page.locator("#team-slug");
  }

  get teamDescriptionInput() {
    return this.page.locator("#team-desc");
  }

  get createButton() {
    // Submit button inside the create team dialog — text is "Create" / "作成" (not "Create Team")
    return this.page
      .locator("[role='dialog']")
      .getByRole("button", { name: /^Create$|^作成$/i });
  }

  /**
   * Return a locator for the team link card matching the given name.
   */
  teamByName(name: string): Locator {
    return this.page.locator("a.rounded-xl").filter({ hasText: name });
  }

  private get dialog() {
    return this.page.locator("[role='dialog']");
  }

  /**
   * Open the create team dialog, fill in the form fields, and submit.
   * If unlockPassphrase is provided, handles inline vault unlock first.
   * Slug is auto-generated from name if not provided.
   */
  async createTeam(
    name: string,
    slug?: string,
    description?: string,
    unlockPassphrase?: string,
  ): Promise<void> {
    await this.createTeamButton.click();
    await this.dialog.waitFor({ timeout: 5_000 });

    // Handle inline vault unlock if passphrase is provided
    if (unlockPassphrase) {
      const passphraseInput = this.dialog.locator("#unlock-passphrase");
      await expect(passphraseInput).toBeVisible({ timeout: 5_000 });
      await passphraseInput.fill(unlockPassphrase);
      await this.dialog
        .getByRole("button", { name: /^Unlock$|^解錠$|^アンロック$/i })
        .click();
      // Wait for PBKDF2 unlock to complete and form to appear
      await expect(this.teamNameInput).toBeVisible({ timeout: 20_000 });
    }

    await this.teamNameInput.fill(name);
    if (slug) {
      await this.teamSlugInput.fill(slug);
    }
    if (description) {
      await this.teamDescriptionInput.fill(description);
    }

    await this.createButton.click();
    // Wait for dialog to close after creation
    await this.dialog.waitFor({
      state: "hidden",
      timeout: 10_000,
    });
  }

  /**
   * Click on a team card to navigate to its admin settings page.
   * Note: team cards link to /admin/teams/{id}/general.
   * Use openTeamVault() to reach the vault page.
   */
  async openTeam(name: string): Promise<void> {
    await this.teamByName(name).click();
  }

  /**
   * Navigate to the team vault (passwords) page for the named team and unlock
   * it; returns the team id. The admin console has no link back into a team's
   * vault, so this reads the id from the card's admin URL and loads
   * /dashboard/teams/{id} directly — a full load, hence the unlock.
   */
  async openTeamVault(name: string, passphrase: string): Promise<string> {
    await this.teamByName(name).click();
    await this.page.waitForURL(/\/admin\/teams\/[^/]+\/general/, { timeout: 10_000 });
    const teamId = /\/admin\/teams\/([^/]+)\//.exec(this.page.url())?.[1] ?? "";
    expect(teamId).not.toBe("");

    await this.page.goto(`/ja/dashboard/teams/${teamId}`);
    await expect(this.page.locator("#unlock-passphrase")).toBeVisible({ timeout: 15_000 });
    await new VaultLockPage(this.page).unlockAndWait(passphrase);
    return teamId;
  }
}
