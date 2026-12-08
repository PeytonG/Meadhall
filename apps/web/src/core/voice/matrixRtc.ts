// SPDX-License-Identifier: AGPL-3.0-only
import { BaseKeyProvider, createKeyMaterialFromBuffer } from "livekit-client";
import { MatrixEvent, Method, type MatrixClient, type Room } from "matrix-js-sdk/src/matrix";
import { isLivekitTransport, type CallMembership, type LivekitTransport, type MatrixRTCSession } from "matrix-js-sdk/src/matrixrtc";

// A LiveKit call server: `{ type: "livekit", livekit_service_url }` (matrix-js-sdk 44+ dropped the separate
// "transport config" type).
export type LivekitTransportConfig = LivekitTransport;

import type { CoreConfig } from "../config/configTypes";
import type { VoiceParticipantsResponse } from "./voiceService";

// MatrixRTC (MSC4143) voice backend, interoperable with Element Call.
// The heorot-voice-relay token flow in voiceService.ts remains the fallback when no LiveKit transport is advertised.

const RTC_FOCI_WELL_KNOWN_KEY = "org.matrix.msc4143.rtc_foci";
const DISCOVERY_FAILURE_CACHE_MS = 60_000;

export interface SfuCredentials {
    url: string;
    jwt: string;
}

function isAllowedServiceUrl(value: string): boolean {
    try {
        const url = new URL(value);
        if (url.protocol === "https:") {
            return true;
        }
        return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    } catch {
        return false;
    }
}

function pickLiveKitTransport(candidates: unknown): LivekitTransportConfig | null {
    if (!Array.isArray(candidates)) {
        return null;
    }
    for (const candidate of candidates) {
        if (isLivekitTransport(candidate) && isAllowedServiceUrl(candidate.livekit_service_url)) {
            return { type: "livekit", livekit_service_url: candidate.livekit_service_url.replace(/\/+$/, "") };
        }
    }
    return null;
}

async function doDiscoverLiveKitTransport(
    client: MatrixClient,
    config: CoreConfig | null,
): Promise<LivekitTransportConfig | null> {
    try {
        const fromServer = pickLiveKitTransport(await client._unstable_getRTCTransports());
        if (fromServer) return fromServer;
    } catch {
        // Homeserver does not implement the MSC4143 transports endpoint; fall through to .well-known.
    }

    const wellKnown = client.getClientWellKnown?.() as Record<string, unknown> | undefined;
    const fromWellKnown = pickLiveKitTransport(wellKnown?.[RTC_FOCI_WELL_KNOWN_KEY]);
    if (fromWellKnown) return fromWellKnown;

    const configWellKnown = config?.default_server_config as Record<string, unknown> | undefined;
    const fromConfigWellKnown = pickLiveKitTransport(configWellKnown?.[RTC_FOCI_WELL_KNOWN_KEY]);
    if (fromConfigWellKnown) return fromConfigWellKnown;

    const configured = typeof config?.livekit_service_url === "string" ? config.livekit_service_url.trim() : "";
    if (configured) {
        return pickLiveKitTransport([{ type: "livekit", livekit_service_url: configured }]);
    }
    return null;
}

const discoveryCache = new WeakMap<MatrixClient, { promise: Promise<LivekitTransportConfig | null>; at: number }>();

// Returns the LiveKit transport for MatrixRTC, or null when voice should use the heorot-voice-relay fallback.
export function discoverLiveKitTransport(
    client: MatrixClient,
    config: CoreConfig | null,
): Promise<LivekitTransportConfig | null> {
    const cached = discoveryCache.get(client);
    if (cached) {
        return cached.promise.then((transport) => {
            if (transport || Date.now() - cached.at < DISCOVERY_FAILURE_CACHE_MS) {
                return transport;
            }
            discoveryCache.delete(client);
            return discoverLiveKitTransport(client, config);
        });
    }
    const promise = doDiscoverLiveKitTransport(client, config);
    discoveryCache.set(client, { promise, at: Date.now() });
    return promise;
}

// Calls across homeservers: we join the call server (SFU) of whoever has been in the call longest when it lets us
// talk, so most people share one LiveKit room (older Element Call and Meadhall versions pick it the same way); other
// call servers in the call are listened to separately (ui/components/voice/listenerRooms.ts). Returns that transport
// when it isn't ours to pick (someone else is already in the call), else null.
export function activeCallTransport(client: MatrixClient, room: Room): LivekitTransportConfig | null {
    try {
        const memberships = client.matrixRTC?.getRoomSession(room)?.memberships ?? [];
        const oldest = [...memberships].sort((a, b) => a.createdTs() - b.createdTs())[0];
        if (!oldest || oldest.sender === client.getUserId()) return null;
        const transport = oldest.getTransport() as { type?: unknown; livekit_service_url?: unknown } | undefined;
        return pickLiveKitTransport(transport ? [transport] : []);
    } catch {
        // No session (yet), or an older SDK shape: pick our own call server.
        return null;
    }
}

export function clearLiveKitTransportCache(client: MatrixClient): void {
    discoveryCache.delete(client);
}

// The transport as published in our membership: older Element Call versions read the LiveKit room name from
// `livekit_alias`, so it stays in.
export function toLivekitTransport(transport: LivekitTransportConfig, roomId: string): LivekitTransport & { livekit_alias: string } {
    return { ...transport, livekit_alias: roomId };
}


// Sends the same membership Element Call does in its default (Compatibility) mode: a session state event naming
// our transport (multi-SFU), with the @user:server:DEVICE identity that /sfu/get assigns. Media keys go over
// to-device messages (the only way since matrix-js-sdk 45, and what Element Call uses).
export function joinMatrixRtcSession(
    client: MatrixClient,
    session: MatrixRTCSession,
    transport: LivekitTransportConfig,
    roomId: string,
    options: { manageMediaKeys: boolean; announce?: "ring" | "notification" | null },
): void {
    const userId = client.getSafeUserId();
    const deviceId = client.getDeviceId() ?? "";
    session.join({ userId, deviceId, memberId: `${userId}:${deviceId}` }, [toLivekitTransport(transport, roomId)], {
        callIntent: "audio",
        manageMediaKeys: options.manageMediaKeys,
        // DM calls ring the other person ("ring"); group calls notify ("notification"). Voice channels stay quiet,
        // like Discord. The SDK sends it only when we are the first in the call.
        ...(options.announce ? { notificationType: options.announce } : {}),
    });
    session.reemitEncryptionKeys();
}

export async function fetchSfuCredentials(
    client: MatrixClient,
    transport: LivekitTransportConfig,
    roomId: string,
    options?: { signal?: AbortSignal },
): Promise<SfuCredentials> {
    const openIdToken = await client.getOpenIdToken();
    const response = await fetch(`${transport.livekit_service_url}/sfu/get`, {
        method: "POST",
        signal: options?.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            room: roomId,
            openid_token: openIdToken,
            device_id: client.getDeviceId(),
        }),
    });

    if (!response.ok) {
        const error = new Error(`Unable to fetch LiveKit token: HTTP ${response.status}`) as Error & { status?: number };
        error.status = response.status;
        throw error;
    }

    const body = (await response.json()) as Partial<SfuCredentials>;
    if (typeof body.url !== "string" || typeof body.jwt !== "string") {
        throw new Error("Unable to fetch LiveKit token: malformed response from LiveKit service.");
    }
    return { url: body.url, jwt: body.jwt };
}

// Whether a LiveKit token lets us talk (publish). lk-jwt-service 0.7+ gives people from other homeservers tokens that
// may only listen; unreadable tokens count as allowed (the call server enforces it anyway).
export function tokenCanPublish(jwt: string): boolean {
    try {
        const payload = jwt.split(".")[1] ?? "";
        const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(payload.length / 4) * 4, "="));
        const video = (JSON.parse(json) as { video?: { canPublish?: unknown } }).video;
        return video?.canPublish !== false;
    } catch {
        return true;
    }
}

// Same parameters as Element Call's MatrixKeyProvider so encrypted media decrypts on both sides.
export class MatrixRtcKeyProvider extends BaseKeyProvider {
    public constructor() {
        super({ ratchetWindowSize: 10, keyringSize: 256 });
    }

    public async setRawKey(key: Uint8Array<ArrayBuffer>, rtcBackendIdentity: string, index: number): Promise<void> {
        // Copy out exactly the key bytes: the Uint8Array may be a view into a larger buffer.
        const keyBytes = key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength);
        const cryptoKey = await createKeyMaterialFromBuffer(keyBytes);
        this.onSetEncryptionKey(cryptoKey, rtcBackendIdentity, index);
    }
}

// Parses a LiveKit participant identity into a Matrix user ID. Handles:
// - MatrixRTC session memberships: "@user:server:DEVICEID"
// - heorot-voice-relay: "@user:server" or "@user:server::suffix"
// Hashed identities used by sticky (m.rtc.member) memberships cannot be parsed; resolve those via memberships.
export function parseMatrixUserIdFromIdentity(identity: string): string | undefined {
    if (!identity.startsWith("@")) {
        return undefined;
    }
    const relaySeparatorIndex = identity.indexOf("::");
    if (relaySeparatorIndex > 0) {
        const candidate = identity.slice(0, relaySeparatorIndex);
        return candidate.includes(":") ? candidate : undefined;
    }

    const lastColon = identity.lastIndexOf(":");
    if (lastColon <= 0) {
        return undefined;
    }
    const withoutLastSegment = identity.slice(0, lastColon);
    const lastSegment = identity.slice(lastColon + 1);
    // A numeric last segment is a server port ("@user:host:8448"), not a device ID.
    if (!withoutLastSegment.includes(":") || /^\d+$/.test(lastSegment)) {
        return identity;
    }
    return withoutLastSegment;
}

export function buildRtcIdentityMap(memberships: CallMembership[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const membership of memberships) {
        map.set(membership.rtcBackendIdentity, membership.userId);
    }
    return map;
}

const CALL_MEMBER_EVENT = "org.matrix.msc3401.call.member";

// Who has a live call membership in the room's current state (Element Call's and ours: non-empty, not expired).
// Read fresh every time: the SDK's session list could keep people who had left after you rejoined and left a call
// (the channel list then showed "2 connected" in an empty channel).
export function callMembersFromState(room: Room, now = Date.now()): string[] | null {
    const events = room.currentState?.getStateEvents?.(CALL_MEMBER_EVENT);
    if (!Array.isArray(events) || events.length === 0) return null;
    const users: string[] = [];
    for (const event of events) {
        const content = event.getContent() as { expires?: unknown; expires_ts?: unknown; created_ts?: unknown; application?: unknown };
        if (!content || Object.keys(content).length === 0) continue;
        if (typeof content.application === "string" && content.application !== "m.call") continue;
        const created = typeof content.created_ts === "number" ? content.created_ts : event.getTs();
        const expiresAt = typeof content.expires_ts === "number" ? content.expires_ts : typeof content.expires === "number" ? created + content.expires : null;
        if (expiresAt !== null && expiresAt < now) continue;
        const sender = event.getSender();
        if (sender && !users.includes(sender)) users.push(sender);
    }
    return users;
}

// Checks the call memberships we show as "in" against the homeserver and corrects our copy. The SDK can keep an old
// membership after two changes land close together (its sync state list misses one), which showed people "in voice"
// after they had left. Used while a voice channel's people are on screen; returns whether anything changed.
export async function refreshCallMembers(client: MatrixClient, room: Room): Promise<boolean> {
    const events = room.currentState?.getStateEvents?.(CALL_MEMBER_EVENT) ?? [];
    let changed = false;
    for (const event of events) {
        if (Object.keys(event.getContent() ?? {}).length === 0) continue;
        const key = event.getStateKey() ?? "";
        const path = `/rooms/${encodeURIComponent(room.roomId)}/state/${encodeURIComponent(CALL_MEMBER_EVENT)}/${encodeURIComponent(key)}`;
        try {
            const raw = (await client.http.authedRequest(Method.Get, path, { format: "event" })) as { event_id?: string } | null;
            if (raw?.event_id && raw.event_id !== event.getId()) {
                room.currentState.setStateEvents([new MatrixEvent(raw as never)]);
                changed = true;
            }
        } catch {
            // Offline, or the server doesn't know format=event: keep what we have.
        }
    }
    return changed;
}

export function getRtcVoiceParticipants(client: MatrixClient, room: Room): VoiceParticipantsResponse {
    const fromState = callMembersFromState(room);
    if (fromState) {
        return { matrixRoomId: room.roomId, participants: fromState.map((userId) => ({ identity: userId, matrixUserId: userId })), count: fromState.length };
    }
    const session = client.matrixRTC.getRoomSession(room);
    const seenUserIds = new Set<string>();
    const participants: VoiceParticipantsResponse["participants"] = [];
    for (const membership of session.memberships) {
        if (seenUserIds.has(membership.userId)) {
            continue;
        }
        seenUserIds.add(membership.userId);
        participants.push({ identity: membership.userId, matrixUserId: membership.userId });
    }
    return { matrixRoomId: room.roomId, participants, count: participants.length };
}
