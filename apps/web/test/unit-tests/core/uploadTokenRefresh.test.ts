// SPDX-License-Identifier: AGPL-3.0-only
import type { MatrixClient } from "matrix-js-sdk/src/matrix";
import { describe, expect, it, vi } from "vitest";

import { registerTokenRefresher } from "../../../src/core/auth/legacyTokenRefresh";
import { isExpiredTokenError, withUploadTokenRefresh } from "../../../src/core/client/uploadTokenRefresh";

const expired = Object.assign(new Error("Access token has expired"), { httpStatus: 401, errcode: "M_UNKNOWN_TOKEN" });

function fakeClient(upload: ReturnType<typeof vi.fn>, canRefresh = true) {
    let token = "old";
    const client = {
        uploadContent: upload,
        getAccessToken: () => token,
        setAccessToken: (next: string) => {
            token = next;
        },
    };
    const refresher = vi.fn(async () => "new");
    if (canRefresh) registerTokenRefresher(client as unknown as MatrixClient, refresher);
    return { client, refresher, token: () => token };
}

describe("uploads with an expired access token", () => {
    it("refresh the token and retry once", async () => {
        const upload = vi.fn().mockRejectedValueOnce(expired).mockResolvedValueOnce({ content_uri: "mxc://x/1" });
        const fake = fakeClient(upload);
        const client = withUploadTokenRefresh(fake.client as unknown as MatrixClient);
        await expect(client.uploadContent(new Blob(["gif"]))).resolves.toEqual({ content_uri: "mxc://x/1" });
        expect(fake.refresher).toHaveBeenCalledWith("old");
        expect(fake.token()).toBe("new");
        expect(upload).toHaveBeenCalledTimes(2);
    });

    it("don't retry other errors, a second expiry, or sessions without refresh tokens", async () => {
        const tooBig = Object.assign(new Error("Too large"), { httpStatus: 413, errcode: "M_TOO_LARGE" });
        const other = withUploadTokenRefresh(fakeClient(vi.fn().mockRejectedValue(tooBig)).client as unknown as MatrixClient);
        await expect(other.uploadContent(new Blob(["x"]))).rejects.toBe(tooBig);

        const twice = vi.fn().mockRejectedValue(expired);
        const again = withUploadTokenRefresh(fakeClient(twice).client as unknown as MatrixClient);
        await expect(again.uploadContent(new Blob(["x"]))).rejects.toBe(expired);
        expect(twice).toHaveBeenCalledTimes(2);

        const noRefresh = withUploadTokenRefresh(fakeClient(vi.fn().mockRejectedValue(expired), false).client as unknown as MatrixClient);
        await expect(noRefresh.uploadContent(new Blob(["x"]))).rejects.toBe(expired);
    });

    it("recognises the expired-token error", () => {
        expect(isExpiredTokenError(expired)).toBe(true);
        expect(isExpiredTokenError({ httpStatus: 401, data: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } })).toBe(true);
        expect(isExpiredTokenError({ httpStatus: 403, errcode: "M_FORBIDDEN" })).toBe(false);
        expect(isExpiredTokenError(null)).toBe(false);
    });
});
