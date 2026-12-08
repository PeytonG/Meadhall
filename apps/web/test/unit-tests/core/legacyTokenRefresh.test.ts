// SPDX-License-Identifier: AGPL-3.0-only
// Refresh tokens for password sessions (matrix-js-sdk 45 only refreshes OAuth sessions itself).
import { describe, expect, it, vi } from "vitest";

import { createRefreshingFetch, shareRefreshes } from "../../../src/core/auth/legacyTokenRefresh";

const unknownToken = () => new Response(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN", soft_logout: true }), { status: 401 });
const ok = () => new Response("{}", { status: 200 });
const authOf = (init?: RequestInit) => new Headers(init?.headers).get("Authorization");

describe("refreshing fetch", () => {
    it("refreshes an expired token once and repeats the request with the new one", async () => {
        const base = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => (authOf(init) === "Bearer new" ? ok() : unknownToken()));
        const onRefreshed = vi.fn();
        const doFetch = createRefreshingFetch(async () => "new", onRefreshed, base as typeof fetch);
        const response = await doFetch("https://hs/_matrix/client/v3/sync", { method: "GET", headers: { Authorization: "Bearer old" } });
        expect(response.status).toBe(200);
        expect(base).toHaveBeenCalledTimes(2);
        expect(onRefreshed).toHaveBeenCalledWith("new");
    });

    it("leaves other errors, unauthenticated requests and failed refreshes alone", async () => {
        const forbidden = vi.fn(async () => new Response(JSON.stringify({ errcode: "M_FORBIDDEN" }), { status: 401 }));
        const refresher = vi.fn(async () => "new");
        expect((await createRefreshingFetch(refresher, vi.fn(), forbidden as typeof fetch)("u", { headers: { Authorization: "Bearer old" } })).status).toBe(401);
        const expired = vi.fn(async () => unknownToken());
        expect((await createRefreshingFetch(refresher, vi.fn(), expired as typeof fetch)("u", {})).status).toBe(401);
        expect(refresher).not.toHaveBeenCalled();
        const cantRefresh = createRefreshingFetch(async () => null, vi.fn(), expired as typeof fetch);
        expect((await cantRefresh("u", { headers: { Authorization: "Bearer old" } })).status).toBe(401);
        expect(expired).toHaveBeenCalledTimes(2);
    });
});

describe("shared refreshes", () => {
    it("runs one refresh for requests that fail together, and hands out the current token for stale ones", async () => {
        let current = "old";
        const refresh = vi.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            current = "new";
            return current;
        });
        const refresher = shareRefreshes(() => current, refresh);
        const results = await Promise.all([refresher("old"), refresher("old"), refresher("old")]);
        expect(results).toEqual(["new", "new", "new"]);
        expect(refresh).toHaveBeenCalledOnce();
        expect(await refresher("old")).toBe("new");
        expect(refresh).toHaveBeenCalledOnce();
    });

    it("gives null when the refresh fails, and tries again next time", async () => {
        const refresh = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("new");
        const refresher = shareRefreshes(() => "old", refresh);
        expect(await refresher("old")).toBeNull();
        expect(await refresher("old")).toBe("new");
    });
});
