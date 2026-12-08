import {
    type ICreateClientOpts,
    type IStartClientOpts,
    type MatrixClient,
    MatrixEvent,
    MemoryStore,
    Method,
    PendingEventOrdering,
} from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";

import type { MatrixClientAssignOpts, MatrixCredentials } from "../types/credentials";
import { createMatrixClient } from "./createMatrixClient";
import { coreCryptoCallbacks } from "./cryptoCallbacks";
import { storeNames } from "../storage/accounts";
import { watchMissedStateEvents } from "../matrix/stateCatchUp";
import { type AccessTokenRefresher, createRefreshingFetch, registerTokenRefresher } from "../auth/legacyTokenRefresh";

export interface MatrixClientManagerOptions {
    initialSyncLimit?: number;
    lazyLoadMembers?: boolean;
    initRustCrypto?: boolean;
}

export class MatrixClientManager {
    private matrixClient: MatrixClient | null = null;
    private stopStateCatchUp: (() => void) | null = null;
    private readonly lazyLoadMembers: boolean;
    private readonly rustCryptoEnabled: boolean;

    public readonly startOptions: IStartClientOpts;

    public constructor(options: MatrixClientManagerOptions = {}) {
        this.startOptions = {
            initialSyncLimit: options.initialSyncLimit ?? 20,
        };
        this.lazyLoadMembers = options.lazyLoadMembers ?? true;
        this.rustCryptoEnabled = options.initRustCrypto !== false;
    }

    public get(): MatrixClient | null {
        return this.matrixClient;
    }

    public safeGet(): MatrixClient {
        if (!this.matrixClient) {
            throw new Error("Matrix client has not been created yet");
        }

        return this.matrixClient;
    }

    public replaceUsingCreds(creds: MatrixCredentials, tokenRefresher?: AccessTokenRefresher): void {
        this.createClient(creds, tokenRefresher);
    }

    public unset(): void {
        this.matrixClient = null;
    }

    public stop(unset = true): void {
        if (!this.matrixClient) {
            return;
        }

        this.stopStateCatchUp?.();
        this.stopStateCatchUp = null;
        this.matrixClient.stopClient();
        this.matrixClient.removeAllListeners();
        this.matrixClient.store.destroy();

        if (unset) {
            this.unset();
        }
    }

    public async assign(assignOpts: MatrixClientAssignOpts = {}): Promise<IStartClientOpts> {
        if (!this.matrixClient) {
            throw new Error("createClient must be called before assign");
        }

        for (const dbType of ["indexeddb", "memory"]) {
            try {
                await this.matrixClient.store.startup();
                break;
            } catch (error) {
                if (dbType === "indexeddb") {
                    logger.warn("Matrix store startup failed, falling back to MemoryStore", error);
                    this.matrixClient.store = new MemoryStore({ localStorage: window.localStorage });
                } else {
                    throw error;
                }
            }
        }

        if (this.rustCryptoEnabled) {
            await this.initClientCrypto(assignOpts);
        }

        const opts: IStartClientOpts = {
            ...this.startOptions,
            pendingEventOrdering: PendingEventOrdering.Detached,
            lazyLoadMembers: this.lazyLoadMembers,
            threadSupport: true,
            clientWellKnownPollPeriod: 2 * 60 * 60,
        };

        return opts;
    }

    public async start(assignOpts: MatrixClientAssignOpts = {}): Promise<void> {
        const opts = await this.assign(assignOpts);
        // Room state the SDK can drop with MSC4222 sync (core/matrix/stateCatchUp.ts).
        this.stopStateCatchUp?.();
        const stateClient = this.safeGet();
        this.stopStateCatchUp = watchMissedStateEvents(stateClient, async (roomId, type, stateKey) => {
            const path = `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`;
            try {
                const raw = await stateClient.http.authedRequest(Method.Get, path, { format: "event" });
                return raw && typeof raw === "object" && "event_id" in raw ? new MatrixEvent(raw as never) : null;
            } catch {
                return null;
            }
        });
        await this.safeGet().startClient(opts);
    }

    private createClient(creds: MatrixCredentials, tokenRefresher?: AccessTokenRefresher): void {
        const opts: ICreateClientOpts = {
            baseUrl: creds.homeserverUrl,
            idBaseUrl: creds.identityServerUrl,
            accessToken: creds.accessToken,
            // The refresh token stays out of the SDK: it only refreshes OAuth sessions (core/auth/legacyTokenRefresh.ts).
            fetchFn: tokenRefresher
                ? createRefreshingFetch(tokenRefresher, (token) => this.matrixClient?.setAccessToken(token))
                : undefined,
            userId: creds.userId,
            deviceId: creds.deviceId,
            pickleKey: creds.pickleKey,
            timelineSupport: true,
            cryptoCallbacks: { ...coreCryptoCallbacks },
        };

        this.matrixClient = createMatrixClient(opts);
        registerTokenRefresher(this.matrixClient, tokenRefresher);
        this.matrixClient.setGuest(Boolean(creds.guest));
    }

    private async initClientCrypto(assignOpts: MatrixClientAssignOpts): Promise<void> {
        if (!this.matrixClient) {
            throw new Error("createClient must be called before initClientCrypto");
        }

        await this.matrixClient.initRustCrypto({
            cryptoDatabasePrefix: storeNames().crypto,
            storageKey: assignOpts.rustCryptoStoreKey,
            storagePassword: assignOpts.rustCryptoStorePassword,
        });
    }
}
