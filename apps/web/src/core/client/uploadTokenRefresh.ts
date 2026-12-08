// SPDX-License-Identifier: AGPL-3.0-only
// Uploads with an expired access token. In browsers matrix-js-sdk uploads with XMLHttpRequest (for progress), which
// skips the automatic token refresh other requests get, so with short-lived tokens (Synapse: about 5 minutes) any
// upload after a quiet spell failed with "401 Access token has expired" (pictures, GIFs, sounds, banners...).
// On that error we refresh the token (core/auth/legacyTokenRefresh.ts) and retry the upload once.
import type { MatrixClient } from "matrix-js-sdk/src/matrix";

import { refreshClientToken } from "../auth/legacyTokenRefresh";

export function isExpiredTokenError(error: unknown): boolean {
    const record = error as { httpStatus?: unknown; errcode?: unknown; data?: { errcode?: unknown; soft_logout?: unknown } } | null;
    if (!record || record.httpStatus !== 401) return false;
    const errcode = record.errcode ?? record.data?.errcode;
    return errcode === "M_UNKNOWN_TOKEN";
}

export function withUploadTokenRefresh(client: MatrixClient): MatrixClient {
    const upload = client.uploadContent.bind(client);
    client.uploadContent = (async (...args: Parameters<MatrixClient["uploadContent"]>) => {
        try {
            return await upload(...args);
        } catch (error) {
            if (!isExpiredTokenError(error) || !(await refreshClientToken(client))) throw error;
            return upload(...args);
        }
    }) as MatrixClient["uploadContent"];
    return client;
}
