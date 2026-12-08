// SPDX-License-Identifier: AGPL-3.0-only
// Refresh tokens for ordinary (password / login-token) sessions. Synapse access tokens last about 5 minutes when a
// refresh token was asked for. matrix-js-sdk 45 only refreshes OAuth (MAS) sessions itself, so every request goes
// through this fetch wrapper: on "401 M_UNKNOWN_TOKEN" it trades the refresh token for a new access token once
// (shared by requests that fail at the same time) and repeats the request with it.
import type { MatrixClient } from "matrix-js-sdk/src/matrix";

/** Returns a fresh access token to use instead of `expiredToken`, or null when the session can't be refreshed. */
export type AccessTokenRefresher = (expiredToken: string) => Promise<string | null>;

const refreshers = new WeakMap<MatrixClient, AccessTokenRefresher>();

export function registerTokenRefresher(client: MatrixClient, refresher: AccessTokenRefresher | undefined): void {
    if (refresher) refreshers.set(client, refresher);
}

/** Refreshes the client's access token after an expired-token error. Resolves false when that isn't possible. */
export async function refreshClientToken(client: MatrixClient, expiredToken = client.getAccessToken()): Promise<boolean> {
    const refresher = refreshers.get(client);
    if (!refresher || !expiredToken) return false;
    const next = await refresher(expiredToken).catch(() => null);
    if (!next) return false;
    if (client.getAccessToken() !== next) client.setAccessToken(next);
    return true;
}

function bearerToken(headers: HeadersInit | undefined): string | null {
    if (!headers) return null;
    const value = new Headers(headers).get("Authorization");
    return value?.startsWith("Bearer ") ? value.slice(7) : null;
}

async function isUnknownToken(response: Response): Promise<boolean> {
    if (response.status !== 401) return false;
    try {
        const body = (await response.clone().json()) as { errcode?: unknown } | null;
        return body?.errcode === "M_UNKNOWN_TOKEN";
    } catch {
        return false;
    }
}

/**
 * A fetch for createClient's `fetchFn`. `onRefreshed` receives each new token (the client keeps using it).
 * Request bodies from matrix-js-sdk are strings, Blobs or FormData, so sending one twice is safe.
 */
export function createRefreshingFetch(
    refresher: AccessTokenRefresher,
    onRefreshed: (accessToken: string) => void,
    baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): typeof fetch {
    return async (input, init) => {
        const response = await baseFetch(input, init);
        const usedToken = bearerToken(init?.headers);
        if (!usedToken || !(await isUnknownToken(response))) return response;
        const next = await refresher(usedToken).catch(() => null);
        if (!next || next === usedToken) return response;
        onRefreshed(next);
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${next}`);
        return baseFetch(input, { ...init, headers });
    };
}

/**
 * Wraps a refresh call so that requests failing together share one refresh, and a request that used a token which
 * has already been replaced just gets the current one.
 */
export function shareRefreshes(
    currentToken: () => string,
    refresh: () => Promise<string>,
): AccessTokenRefresher {
    let running: Promise<string | null> | null = null;
    return async (expiredToken) => {
        if (currentToken() !== expiredToken) return currentToken();
        running ??= refresh()
            .catch(() => null)
            .finally(() => {
                running = null;
            });
        return running;
    };
}
