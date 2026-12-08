// SPDX-License-Identifier: AGPL-3.0-only
// Password sessions use short-lived access tokens with a refresh token (Synapse: about 5 minutes). matrix-js-sdk 45
// stopped refreshing those itself, so Meadhall does (core/auth/legacyTokenRefresh.ts): when the server says the token
// expired, the app trades the refresh token for a new one, repeats the request, and keeps using the new token, also
// after a reload (the old token no longer works once refreshed).
import { expect, test } from "@playwright/test";

import { createSpaceWithChannel, registerUser } from "./support/matrixApi";
import { signIn, waitForAppShell } from "./support/ui";

test("an expired access token is refreshed and the message still sends, also after a reload", async ({ page }) => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    await createSpaceWithChannel(bob, alice, { space: "Refresh Hall", channel: "general" });
    await signIn(page, alice);
    await page.getByTitle("Refresh Hall").click();
    await page.getByText("#general", { exact: true }).first().click();

    const refreshes: string[] = [];
    page.on("request", (request) => {
        if (/\/_matrix\/client\/v[0-9]+\/refresh/.test(request.url()) && request.method() === "POST") refreshes.push(request.url());
    });
    // The first message send is told the token expired, exactly as Synapse words it.
    let rejected = 0;
    await page.route("**/_matrix/client/*/rooms/*/send/m.room.message/**", (route) => {
        if (rejected > 0) return route.continue();
        rejected += 1;
        return route.fulfill({
            status: 401,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ errcode: "M_UNKNOWN_TOKEN", error: "Access token has expired", soft_logout: true }),
        });
    });

    const composer = page.getByPlaceholder(/^Message #general/);
    await composer.fill("sent after a refresh");
    await composer.press("Enter");
    const timeline = page.locator(".timeline");
    await expect(timeline.getByText("sent after a refresh")).toBeVisible();
    expect(rejected).toBe(1);
    await expect.poll(() => refreshes.length).toBe(1);
    await expect(page.locator(".timeline-failed, [data-testid='message-failed']")).toHaveCount(0);

    // The refreshed token is the one in use and the one saved: later requests and a reload work.
    await composer.fill("and another one");
    await composer.press("Enter");
    await expect(timeline.getByText("and another one")).toBeVisible();
    await page.reload();
    await waitForAppShell(page);
    await page.getByTitle("Refresh Hall").click();
    await page.getByText("#general", { exact: true }).first().click();
    await expect(page.locator(".timeline").getByText("and another one")).toBeVisible();
    await expect(page.getByText(/signed out|sign in again/i)).toHaveCount(0);
});
