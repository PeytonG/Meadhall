import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
    AudioPresets,
    ConnectionState,
    DisconnectReason,
    Room,
    RoomEvent,
    Track,
    VideoPresets,
    type LocalParticipant,
    type Participant,
    type RemoteParticipant,
    type RemoteTrack,
    type RemoteTrackPublication,
} from "livekit-client";
import { EventType, type MatrixClient, type Room as MatrixRoom } from "matrix-js-sdk/src/matrix";
import { MatrixRTCSessionEvent, type MatrixRTCSession } from "matrix-js-sdk/src/matrixrtc";

import { Avatar } from "../Avatar";
import { STREAM_PREVIEW_INTERVAL_MS, postStreamPreview } from "../../../core/voice/streamPreview";
import micMutedIcon from "../icons/mic-02.svg";
import volumeMutedIcon from "../icons/volume-mute-02.svg";

import {
    MatrixRtcKeyProvider,
    buildRtcIdentityMap,
    activeCallTransport,
    discoverLiveKitTransport,
    fetchLiveKitToken,
    fetchSfuCredentials,
    tokenCanPublish,
    joinMatrixRtcSession,
    parseMatrixUserIdFromIdentity,
    updateVoiceParticipantState,
} from "../../adapters/voiceAdapter";
import { createLiveKitE2EEWorker } from "../../voice/e2eeWorker";
import { ListenerRooms, transportsToListenOn } from "./listenerRooms";
import { allowMembersToJoinCalls, canJoinCalls, canMembersJoinCalls } from "../../voice/voiceChannel";
import {
    playVoiceJoinSound,
    playVoiceLeaveSound,
    playParticipantJoinSound,
    playParticipantLeaveSound,
    playScreenShareStartSound,
    playScreenShareStopSound,
} from "../../notifications/sound";
import { useMatrix } from "../../providers/MatrixProvider";
import type { AudioSettings } from "../../settings/user/settingsStore";
import { RoomDialog } from "../rooms/RoomDialog";
import { releaseElementVolume, setElementVolumePercent, setVolumeBoostSinkId } from "../../voice/volumeBoost";
import { SpeakingCampfire } from "./PixelCampfire";
import { VoiceActivityMonitor } from "../../voice/voiceActivity";
import { mediaFromMxc, thumbnailFromMxc } from "../../../core/media/media";
import { PixelIcon } from "../PixelIcon";
import { ContextMenu } from "../menus/ContextMenu";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { currentPlatform } from "../../presence/clientStatus";
import { t, useLanguage } from "../../i18n";
import { SoundboardPanel, type SoundChoice } from "./SoundboardPanel";
import { SoundCooldown } from "../../voice/soundboard/cooldown";
import { ScreenSharePicker } from "./ScreenSharePicker";
import { mergeCapturePreviews } from "../../voice/capturePreviews";
import { stageGridStyle } from "../../voice/stageGrid";
import type { HeorotDesktopCaptureSource } from "../../types/heorotDesktop";
import { BUILTIN_SOUNDS, renderBuiltinSound } from "../../voice/soundboard/builtinSounds";
import { decodeCustomSound, loadCustomSounds, type CustomSound } from "../../voice/soundboard/soundboard";
import { SoundboardTrack, isSoundboardTrack } from "../../voice/soundboard/soundboardTrack";
import { ALONE_LEFT_MESSAGE, createAloneWatcher, type AloneWatcher } from "../../voice/aloneInCall";
import { RECONNECT_DELAYS_MS, announceCallEnded, beginCallLog, currentCallLogId, formatCallLog, logCallEvent, readCallLog } from "../../voice/callLog";
import { logAppError } from "../../logs/appLog";
import { applyVoiceEffect, VOICE_EFFECTS, normalizeVoiceEffect } from "../../voice/voiceChanger";
import { useSharingEnabled } from "../../sharing/sharingSetting";
import { ShareDialog } from "../../sharing/ShareDialog";
import { CameraPreviewDialog } from "./CameraPreview";
import { adoptSharedSound, soundToShare } from "../../sharing/sharedSounds";
import { downloadMeadhallFile, readMeadhallFile } from "../../../core/sharing/share";

export type VoiceSessionStatus = "disconnected" | "joining" | "connected";

export interface VoiceControlState {
    joining: boolean;
    connected: boolean;
    micMuted: boolean;
    audioMuted: boolean;
    // For the call controls under the channel list (AppShell's voice dock).
    cameraOn?: boolean;
    screenSharing?: boolean;
}

export interface VoiceRoomHandle {
    join: () => Promise<void>;
    leave: () => Promise<void>;
    toggleMute: () => Promise<void>;
    toggleAudioMute: () => Promise<void>;
    toggleCamera: () => Promise<void>;
    toggleScreenShare: () => Promise<void>;
    openSoundboard: () => void;
    openVoiceSettings: () => void;
    // Watch Stream from the channel list: show this person's screen share big (once it's there).
    focusScreenShare: (userId: string) => void;
    // The game overlay: play a sound ("builtin:<id>" or "custom:<id>") and per-person volume.
    playSound: (key: string) => Promise<void>;
    setUserVolume: (userId: string, percent: number) => void;
    getUserVolume: (userId: string) => number;
}

interface VoiceRoomProps {
    client: MatrixClient;
    matrixRoomId: string;
    matrixRoom?: MatrixRoom | null;
    audioSettings: AudioSettings;
    onAudioSettingsChange: (audio: AudioSettings) => void;
    autoJoinNonce?: number;
    // Mute/deafen chosen before joining (the user panel works outside calls). Read when the call connects.
    joinMuted?: boolean;
    joinDeafened?: boolean;
    // How the first person in a DM or group call tells the others: "ring" (1:1 DMs) or "notification" (groups).
    // Voice channels pass nothing.
    announceCall?: "ring" | "notification" | null;
    onSessionStateChange?:(state: { roomId: string; status: VoiceSessionStatus }) => void;
    onLiveParticipantsChange?: (state: {
        roomId: string;
        participants: Array<{ identity: string; userId?: string; isSpeaking: boolean; isScreenSharing: boolean }>;
    }) => void;
    onControlsStateChange?: (state: VoiceControlState) => void;
    // DM and group calls: people being rung who haven't joined (shown as "Ringing…", then Declined / No answer).
    ringing?: Array<{ userId: string; state: "ringing" | "declined" | "no-answer" }>;
}

interface VoiceParticipantState {
    participant: Participant | LocalParticipant;
    identity: string;
    matrixUserId?: string;
    isLocal: boolean;
    isSpeaking: boolean;
    isScreenSharing: boolean;
    hasCamera: boolean;
}

// A push-to-talk key code as people know it: KeyV -> V, Digit1 -> 1, Backquote -> `.
// The desktop app can watch the push-to-talk key while another app is focused (both halves of the bridge needed).
function canPushToTalkEverywhere(): boolean {
    return Boolean(window.heorotDesktop?.setGlobalPushToTalk && window.heorotDesktop.onGlobalPushToTalk);
}

export function formatPushToTalkKey(code: string): string {
    const named: Record<string, string> = {
        Backquote: "`",
        Space: "Space",
        CapsLock: "Caps Lock",
        ShiftLeft: "Left Shift",
        ShiftRight: "Right Shift",
        ControlLeft: "Left Ctrl",
        ControlRight: "Right Ctrl",
        AltLeft: "Left Alt",
        AltRight: "Right Alt",
        Minus: "-",
        Equal: "=",
        BracketLeft: "[",
        BracketRight: "]",
        Backslash: "\\",
        Semicolon: ";",
        Quote: "'",
        Comma: ",",
        Period: ".",
        Slash: "/",
    };
    if (named[code]) return named[code];
    const match = /^(?:Key|Digit)(.)$/.exec(code) ?? /^Numpad(.+)$/.exec(code);
    if (match) return code.startsWith("Numpad") ? `Numpad ${match[1]}` : match[1];
    return code;
}

function isTypingTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    if (!element || typeof element.closest !== "function") return false;
    return Boolean(element.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
}

// While push to talk is on and the key isn't held: listens (locally only, nothing is sent) for
// someone talking anyway, so they can be told their mic isn't on.
// Talking = loud in at least 3 of the last 15 checks (100 ms apart): speech has gaps, a single click does not count.
const PTT_TALK_LEVEL = 0.02;
const PTT_TALK_WINDOW = 15;
const PTT_TALK_LOUD_TICKS = 3;

// A camera that's on and has a video track here (subscribed, for others).
function participantHasCamera(participant: Participant | LocalParticipant): boolean {
    const publication = participant.getTrackPublication(Track.Source.Camera);
    return Boolean(publication && !publication.isMuted && publication.videoTrack);
}

// Someone's camera in the call's video grid (your own is mirrored, like a mirror).
function CameraTile({ participant, label, isLocal, revision }: { participant: Participant | LocalParticipant; label: string; isLocal: boolean; revision: number }): React.ReactElement {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    useEffect(() => {
        const video = videoRef.current;
        const track = participant.getTrackPublication(Track.Source.Camera)?.videoTrack;
        if (!video || !track) return undefined;
        track.attach(video);
        return () => {
            track.detach(video);
            video.srcObject = null;
        };
    }, [participant, revision]);
    return (
        <div className={`voice-room-camera-tile${isLocal ? " is-local" : ""}`} data-testid="camera-tile" data-local={isLocal ? "true" : undefined}>
            <video ref={videoRef} className="voice-room-camera-video" autoPlay playsInline muted />
            <span className="voice-room-stage-tile-name">{isLocal ? `${label} (you)` : label}</span>
        </div>
    );
}

type DesktopCaptureSource = HeorotDesktopCaptureSource;

type VoiceDisconnectReason = "user_left" | "switch_room" | "component_unmount" | "join_failed" | "network_or_server";

// Other people in the Matrix call (distinct users, any device), not counting us.
function countOtherMembers(memberships: ReadonlyArray<{ sender?: string; userId?: string }>, ownUserId: string | null): number {
    const users = new Set<string>();
    for (const membership of memberships) {
        const userId = membership.userId ?? membership.sender;
        if (userId && userId !== ownUserId) users.add(userId);
    }
    return users.size;
}

function describeDisconnectReason(reason: DisconnectReason | undefined): string {
    if (reason === undefined) return "no reason given";
    const name = (DisconnectReason as unknown as Record<number, string> | undefined)?.[reason];
    return name ? name.toLowerCase().replace(/_/g, " ") : `code ${reason}`;
}

const SPEAKING_LEVEL_THRESHOLD = 0.008;
const SPEAKING_POLL_INTERVAL_MS = 120;
const VOICE_JOIN_TOKEN_TIMEOUT_MS = 12_000;
const VOICE_JOIN_CONNECT_TIMEOUT_MS = 15_000;
const VOICE_JOIN_MEDIA_SETUP_TIMEOUT_MS = 12_000;
const VOICE_JOIN_MAX_ATTEMPTS = 3;
const VOICE_JOIN_RETRY_BASE_DELAY_MS = 350;
const VOICE_JOIN_RETRY_MAX_DELAY_MS = 3_500;
const VOICE_JOIN_RETRY_BUDGET_MS = 25_000;
const STREAM_SYSTEM_AUDIO_STORAGE_KEY = "heorot.voice.stream_system_audio.v1";
const PARTICIPANT_VOLUME_STORAGE_KEY_PREFIX = "heorot.voice.participant_volume.v1";
const PARTICIPANT_VOLUME_DEFAULT_PERCENT = 100;
const PARTICIPANT_VOLUME_MIN_PERCENT = 0;
// Above 100% boosts quiet mics through Web Audio (see voice/volumeBoost.ts).
const PARTICIPANT_VOLUME_MAX_PERCENT = 130;
type ParticipantVolumeMap = Record<string, number>;

type ScreenShareQualityProfileId = "720p30" | "1080p30" | "1080p60" | "1440p60";

interface ScreenShareQualityProfile {
    id: ScreenShareQualityProfileId;
    label: string;
    captureResolution: {
        width: number;
        height: number;
        frameRate: number;
        aspectRatio?: number;
    };
    publishEncoding: {
        maxBitrate: number;
        maxFramerate: number;
    };
    contentHint: "detail" | "motion";
}

type MicrophoneCaptureOptions = NonNullable<Parameters<LocalParticipant["setMicrophoneEnabled"]>[1]>;
type MicrophonePublishOptions = NonNullable<Parameters<LocalParticipant["setMicrophoneEnabled"]>[2]>;
type ScreenSharePublishOptions = NonNullable<Parameters<LocalParticipant["setScreenShareEnabled"]>[2]>;

function withFrameRate(
    resolution: { width: number; height: number; frameRate?: number; aspectRatio?: number },
    frameRate: number,
): ScreenShareQualityProfile["captureResolution"] {
    return {
        ...resolution,
        frameRate,
    };
}

const SCREEN_SHARE_QUALITY_PROFILES: ScreenShareQualityProfile[] = [
    {
        id: "720p30",
        label: "720p @ 30 (Low)",
        captureResolution: withFrameRate(VideoPresets.h720.resolution, 30),
        publishEncoding: { maxBitrate: 2_000_000, maxFramerate: 30 },
        contentHint: "detail",
    },
    {
        id: "1080p30",
        label: "1080p @ 30 (Balanced)",
        captureResolution: withFrameRate(VideoPresets.h1080.resolution, 30),
        publishEncoding: { maxBitrate: 5_000_000, maxFramerate: 30 },
        contentHint: "detail",
    },
    {
        id: "1080p60",
        label: "1080p @ 60 (Smooth)",
        captureResolution: withFrameRate(VideoPresets.h1080.resolution, 60),
        publishEncoding: { maxBitrate: 10_000_000, maxFramerate: 60 },
        contentHint: "motion",
    },
    {
        id: "1440p60",
        label: "1440p @ 60 (Ultra)",
        captureResolution: withFrameRate(VideoPresets.h1440.resolution, 60),
        publishEncoding: { maxBitrate: 14_000_000, maxFramerate: 60 },
        contentHint: "motion",
    },
];

const DEFAULT_SCREEN_SHARE_QUALITY_PROFILE_ID: ScreenShareQualityProfileId = "1080p60";

function areParticipantListsEqual(left: VoiceParticipantState[], right: VoiceParticipantState[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (
            left[index].identity !== right[index].identity ||
            left[index].matrixUserId !== right[index].matrixUserId ||
            left[index].isLocal !== right[index].isLocal ||
            left[index].isSpeaking !== right[index].isSpeaking ||
            left[index].isScreenSharing !== right[index].isScreenSharing
        ) {
            return false;
        }
    }
    return true;
}

function formatDeviceLabel(device: MediaDeviceInfo): string {
    return device.label && device.label.trim().length > 0 ? device.label : `${device.kind} (${device.deviceId.slice(0, 6)})`;
}

// NOTE: parseMatrixUserIdFromMetadata / resolveParticipantMatrixUserId are intentionally duplicated in
// heorot-voice-relay/src/services/livekit.ts. Both sides must parse LiveKit participant metadata the same way.
// parseMatrixUserIdFromIdentity additionally understands MatrixRTC "@user:server:DEVICEID" identities.
function parseMatrixUserIdFromMetadata(metadata: string | undefined): string | undefined {
    if (!metadata || metadata.trim().length === 0) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(metadata) as { matrixUserId?: unknown };
        if (typeof parsed.matrixUserId === "string" && parsed.matrixUserId.trim().length > 0) {
            return parsed.matrixUserId.trim();
        }
    } catch {
        // ignore malformed metadata
    }

    return undefined;
}

function resolveParticipantMatrixUserId(
    participant: Participant | LocalParticipant,
    rtcIdentityMap?: Map<string, string>,
): string | undefined {
    const metadata = (participant as { metadata?: unknown }).metadata;
    const metadataValue = typeof metadata === "string" ? metadata : undefined;
    const fromMetadata = parseMatrixUserIdFromMetadata(metadataValue);
    if (fromMetadata) {
        return fromMetadata;
    }
    return rtcIdentityMap?.get(participant.identity) ?? parseMatrixUserIdFromIdentity(participant.identity);
}

// Element Call clients on other homeservers can join our SFU as subscribers only, under a hashed identity
// (the JWT service's /get_token). Those are not call members, so leave them out of the participant list.
function isListedRemoteParticipant(participant: Participant, rtcIdentityMap: Map<string, string>): boolean {
    return (
        resolveParticipantMatrixUserId(participant, rtcIdentityMap) !== undefined ||
        participant.trackPublications.size > 0
    );
}

function getParticipantDisplayInfo(
    matrixRoom: MatrixRoom | null | undefined,
    identity: string,
    matrixUserId: string | undefined,
    isLocal: boolean,
    own?: { userId?: string; displayName?: string; avatarMxc?: string },
): { displayName: string; avatarMxc?: string; userId?: string } {
    // Your own tile: your profile, even before your call membership (which maps the LiveKit identity) has synced.
    const userId = (isLocal ? own?.userId : undefined) ?? matrixUserId ?? parseMatrixUserIdFromIdentity(identity);
    if (isLocal && own?.displayName) {
        const avatarMxc = own.avatarMxc || (userId ? matrixRoom?.getMember(userId)?.getMxcAvatarUrl?.() : undefined) || undefined;
        return { displayName: own.displayName, avatarMxc, userId };
    }
    if (!userId) {
        return { displayName: identity };
    }
    const member = matrixRoom?.getMember(userId);
    const displayName = member?.rawDisplayName || member?.name || userId;
    const avatarMxc = member?.getMxcAvatarUrl?.() ?? undefined;
    return { displayName, avatarMxc, userId };
}

type ScreenShareVideoTrack = { attach: (element: HTMLVideoElement) => unknown; detach: (element: HTMLVideoElement) => unknown };

// One stream in the side-by-side view shown when several people share at once; click to watch it large.
function ScreenShareTile({
    identity,
    label,
    getPublication,
    trackRevision,
    onFocus,
}: {
    identity: string;
    label: string;
    getPublication: (identity: string) => { videoTrack?: ScreenShareVideoTrack } | undefined;
    trackRevision: number;
    onFocus: () => void;
}): React.ReactElement {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    useEffect(() => {
        const video = videoRef.current;
        const track = getPublication(identity)?.videoTrack;
        if (!video || !track) {
            return undefined;
        }
        track.attach(video);
        return () => {
            track.detach(video);
            video.srcObject = null;
        };
    }, [getPublication, identity, trackRevision]);
    return (
        <button type="button" className="voice-room-stage-tile" onClick={onFocus} title={`Watch ${label}`} data-testid="screen-share-tile">
            {/* Muted: screen audio plays through its own audio element. */}
            <video ref={videoRef} className="voice-room-stage-video" autoPlay playsInline muted />
            <span className="voice-room-stage-tile-name">{label}</span>
        </button>
    );
}

function isParticipantScreenSharing(participant: Participant | LocalParticipant): boolean {
    const publication = participant.getTrackPublication?.(Track.Source.ScreenShare) as
        | { track?: unknown; isSubscribed?: boolean; isMuted?: boolean; videoTrack?: unknown }
        | undefined;
    if (!publication || publication.isMuted === true) {
        return false;
    }
    return Boolean(publication.track || publication.videoTrack || publication.isSubscribed);
}

function isUnsupportedScreenShareError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const normalized = `${error.name} ${error.message}`.toLowerCase();
    return normalized.includes("notsupported") || normalized.includes("not supported");
}

function withTimeout<T>(
    task: Promise<T>,
    timeoutMs: number,
    timeoutMessage: string,
    onTimeout?: () => void,
): Promise<T> {
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
    const timeoutTask = new Promise<T>((_, reject) => {
        timeoutId = globalThis.setTimeout(() => {
            onTimeout?.();
            reject(new Error(timeoutMessage));
        }, timeoutMs);
    });

    return Promise.race([task, timeoutTask]).finally(() => {
        if (timeoutId !== null) {
            globalThis.clearTimeout(timeoutId);
        }
    });
}

function isAbortError(error: unknown): boolean {
    return error instanceof DOMException && error.name === "AbortError";
}

function extractJoinErrorStatus(error: unknown): number | null {
    if (!error || typeof error !== "object") {
        return null;
    }
    const candidate = (error as { status?: unknown }).status;
    if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
        return null;
    }
    return candidate;
}

function extractJoinRetryAfterMs(error: unknown): number | null {
    if (!error || typeof error !== "object") {
        return null;
    }
    const candidate = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0) {
        return null;
    }
    return Math.round(candidate);
}

function isRecoverableVoiceJoinError(error: unknown): boolean {
    if (isAbortError(error)) {
        return false;
    }

    const status = extractJoinErrorStatus(error);
    if (status === 408 || status === 425 || status === 429) {
        return true;
    }
    if (status !== null && status >= 500) {
        return true;
    }

    if (!(error instanceof Error)) {
        return false;
    }

    if (error instanceof TypeError) {
        return true;
    }
    const normalizedMessage = `${error.name} ${error.message}`.toLowerCase();
    return (
        normalizedMessage.includes("timeout") ||
        normalizedMessage.includes("timed out") ||
        normalizedMessage.includes("network") ||
        normalizedMessage.includes("failed to fetch")
    );
}

function getVoiceJoinRetryDelayMs(error: unknown, attemptNumber: number): number {
    const retryAfterMs = extractJoinRetryAfterMs(error);
    if (retryAfterMs !== null) {
        return Math.min(Math.max(retryAfterMs, 0), VOICE_JOIN_RETRY_MAX_DELAY_MS);
    }

    const safeAttempt = Math.max(1, Math.floor(attemptNumber));
    const exponentialDelayMs = VOICE_JOIN_RETRY_BASE_DELAY_MS * 2 ** (safeAttempt - 1);
    const jitterMs = (safeAttempt * 37) % 120;
    return Math.min(exponentialDelayMs + jitterMs, VOICE_JOIN_RETRY_MAX_DELAY_MS);
}

function waitForAbortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
    if (delayMs <= 0) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        const timeoutId = globalThis.setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, delayMs);

        const onAbort = (): void => {
            globalThis.clearTimeout(timeoutId);
            signal.removeEventListener("abort", onAbort);
            reject(new DOMException("Voice join retry was cancelled.", "AbortError"));
        };

        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function isScreenShareQualityProfileId(value: string): value is ScreenShareQualityProfileId {
    return SCREEN_SHARE_QUALITY_PROFILES.some((profile) => profile.id === value);
}

function getScreenShareQualityProfile(profileId: ScreenShareQualityProfileId): ScreenShareQualityProfile {
    return SCREEN_SHARE_QUALITY_PROFILES.find((profile) => profile.id === profileId) ?? SCREEN_SHARE_QUALITY_PROFILES[0];
}

function getParticipantVolumeStorageKey(ownUserId: string | undefined, roomId: string): string {
    const encodedOwner = encodeURIComponent(ownUserId && ownUserId.length > 0 ? ownUserId : "anonymous");
    const encodedRoom = encodeURIComponent(roomId);
    return PARTICIPANT_VOLUME_STORAGE_KEY_PREFIX + "::" + encodedOwner + "::" + encodedRoom;
}

function clampParticipantVolumePercent(rawValue: number): number {
    if (!Number.isFinite(rawValue)) {
        return PARTICIPANT_VOLUME_DEFAULT_PERCENT;
    }
    return Math.min(PARTICIPANT_VOLUME_MAX_PERCENT, Math.max(PARTICIPANT_VOLUME_MIN_PERCENT, Math.round(rawValue)));
}

function normalizeParticipantVolumeMap(rawValue: unknown): ParticipantVolumeMap {
    if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
        return {};
    }

    const normalized: ParticipantVolumeMap = {};
    for (const [participantKey, value] of Object.entries(rawValue)) {
        if (participantKey.length === 0 || typeof value !== "number" || !Number.isFinite(value)) {
            continue;
        }

        const normalizedValue = clampParticipantVolumePercent(value);
        if (normalizedValue !== PARTICIPANT_VOLUME_DEFAULT_PERCENT) {
            normalized[participantKey] = normalizedValue;
        }
    }

    return normalized;
}

function loadParticipantVolumeMap(storageKey: string): ParticipantVolumeMap {
    if (typeof window === "undefined") {
        return {};
    }

    try {
        const rawJson = window.localStorage.getItem(storageKey);
        if (!rawJson) {
            return {};
        }
        return normalizeParticipantVolumeMap(JSON.parse(rawJson));
    } catch {
        return {};
    }
}

function saveParticipantVolumeMap(storageKey: string, participantVolumeMap: ParticipantVolumeMap): void {
    if (typeof window === "undefined") {
        return;
    }

    try {
        if (Object.keys(participantVolumeMap).length === 0) {
            window.localStorage.removeItem(storageKey);
            return;
        }
        window.localStorage.setItem(storageKey, JSON.stringify(participantVolumeMap));
    } catch {
        // ignore persistence failures
    }
}

function resolveVolumeParticipantKey(matrixUserId: string | undefined, identity: string): string {
    return matrixUserId && matrixUserId.trim().length > 0 ? matrixUserId.trim() : identity;
}

function loadStreamSystemAudioPreference(): boolean {
    if (typeof window === "undefined") {
        return false;
    }
    try {
        return window.localStorage.getItem(STREAM_SYSTEM_AUDIO_STORAGE_KEY) === "1";
    } catch {
        return false;
    }
}

function saveStreamSystemAudioPreference(enabled: boolean): void {
    if (typeof window === "undefined") {
        return;
    }
    try {
        window.localStorage.setItem(STREAM_SYSTEM_AUDIO_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
        // ignore persistence failures
    }
}

function buildScreenShareCaptureOptions(audio: boolean, profile: ScreenShareQualityProfile) {
    return {
        audio,
        contentHint: profile.contentHint,
        surfaceSwitching: "include" as const,
        resolution: profile.captureResolution,
    };
}

function buildScreenSharePublishOptions(profile: ScreenShareQualityProfile): ScreenSharePublishOptions {
    const degradationPreference: RTCDegradationPreference =
        profile.contentHint === "motion" ? "maintain-framerate" : "maintain-resolution";
    return {
        screenShareEncoding: profile.publishEncoding,
        degradationPreference,
        // No simulcast for screen shares: Chromium encodes simulcast VP8 screen content at 2-5 fps whatever frame
        // rate is asked for (measured against a LiveKit server: 3 fps at 1080p60 with simulcast, 57 fps without,
        // with and without E2EE). That was the "choppy at any FPS" stream.
        simulcast: false,
    };
}

function buildMicrophoneCaptureOptions(settings: AudioSettings): MicrophoneCaptureOptions {
    const capture: MicrophoneCaptureOptions = {
        autoGainControl: settings.autoGainControlEnabled,
        echoCancellation: settings.echoCancellationEnabled,
        noiseSuppression: settings.noiseSuppressionEnabled,
    };
    if (settings.preferredAudioInputId && settings.preferredAudioInputId !== "default") {
        capture.deviceId = { exact: settings.preferredAudioInputId };
    }
    capture.voiceIsolation = settings.voiceIsolationEnabled;
    return capture;
}

function buildMicrophonePublishOptions(settings: AudioSettings): MicrophonePublishOptions {
    return {
        audioPreset: settings.micProfile === "music" ? AudioPresets.music : AudioPresets.speech,
    };
}

function getMicProcessingSignature(settings: AudioSettings): string {
    return [
        settings.autoGainControlEnabled ? "agc1" : "agc0",
        settings.echoCancellationEnabled ? "ec1" : "ec0",
        settings.noiseSuppressionEnabled ? "ns1" : "ns0",
        settings.voiceIsolationEnabled ? "vi1" : "vi0",
        settings.micProfile === "music" ? "music" : "speech",
        settings.preferredAudioInputId || "default",
    ].join("|");
}

export const VoiceRoom = React.forwardRef<VoiceRoomHandle, VoiceRoomProps>(function VoiceRoom(
    {
        client,
        matrixRoomId,
        matrixRoom,
        audioSettings,
        onAudioSettingsChange,
        autoJoinNonce,
        joinMuted = false,
        joinDeafened = false,
        announceCall = null,
        onSessionStateChange,
        onLiveParticipantsChange,
        onControlsStateChange,
        ringing,
    }: VoiceRoomProps,
    ref,
): React.ReactElement {
    const joinMutedRef = useRef(joinMuted);
    joinMutedRef.current = joinMuted;
    const joinDeafenedRef = useRef(joinDeafened);
    joinDeafenedRef.current = joinDeafened;
    const { config } = useMatrix();
    const ownUserId = client.getUserId() ?? undefined;
    const roomRef = useRef<Room | null>(null);
    const connectedRoomIdRef = useRef<string | null>(null);
    // "matrixrtc" when joined via MatrixRTC (Element Call compatible), "relay" for the heorot-voice-relay fallback.
    const voiceBackendRef = useRef<"matrixrtc" | "relay" | null>(null);
    const rtcIdentityMapRef = useRef<Map<string, string>>(new Map());
    const rtcTeardownRef = useRef<(() => void) | null>(null);
    const joinAbortControllerRef = useRef<AbortController | null>(null);
    const joinRequestIdRef = useRef(0);
    const expectedDisconnectReasonByRoomIdRef = useRef<Map<string, VoiceDisconnectReason>>(new Map());
    const lastAutoJoinNonceRef = useRef<number | null>(null);
    const audioSinkRef = useRef<HTMLDivElement | null>(null);
    const screenShareVideoRef = useRef<HTMLVideoElement | null>(null);
    const stageVideoWrapRef = useRef<HTMLDivElement | null>(null);
    const remoteAudioElementsByTrackSidRef = useRef<Map<string, HTMLAudioElement>>(new Map());
    const screenShareAudioTrackSidsRef = useRef<Set<string>>(new Set());
    const screenShareAudioEnabledRef = useRef(false);
    const appliedMicProcessingSignatureRef = useRef<string | null>(null);
    const [screenShareTrackRevision, setScreenShareTrackRevision] = useState(0);
    const [screenShareAudioMuted, setScreenShareAudioMuted] = useState(true);

    const [joining, setJoining] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [connectionState, setConnectionState] = useState<ConnectionState>(ConnectionState.Disconnected);
    const [micMuted, setMicMuted] = useState(true);
    const [audioMuted, setAudioMuted] = useState(false);
    const [participants, setParticipants] = useState<VoiceParticipantState[]>([]);
    const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
    const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([]);
    const [cameraOn, setCameraOn] = useState(false);
    // Turning the camera on shows a preview first (only you see it), with the camera picker.
    const [cameraPreviewOpen, setCameraPreviewOpen] = useState(false);
    const [cameraBusy, setCameraBusy] = useState(false);
    const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
    const [audioPlaybackBlocked, setAudioPlaybackBlocked] = useState(false);
    const [localAudioPublished, setLocalAudioPublished] = useState(false);
    const [remoteAudioSubscribedCount, setRemoteAudioSubscribedCount] = useState(0);
    const [micTrackSettingsSummary, setMicTrackSettingsSummary] = useState<string | null>(null);
    const [localScreenSharing, setLocalScreenSharing] = useState(false);
    const [activeScreenShareIdentity, setActiveScreenShareIdentity] = useState<string | null>(null);
    // With several people sharing, show every stream side by side until one is picked.
    const [screenShareGridView, setScreenShareGridView] = useState(true);
    const [screenShareQualityProfileId, setScreenShareQualityProfileId] = useState<ScreenShareQualityProfileId>(
        DEFAULT_SCREEN_SHARE_QUALITY_PROFILE_ID,
    );
    const [streamSystemAudioEnabled, setStreamSystemAudioEnabled] = useState<boolean>(() => loadStreamSystemAudioPreference());
    const [participantVolumeByUserKey, setParticipantVolumeByUserKey] = useState<ParticipantVolumeMap>({});
    const [stageFullscreen, setStageFullscreen] = useState(false);
    const [desktopCaptureDialogOpen, setDesktopCaptureDialogOpen] = useState(false);
    const [desktopCaptureSources, setDesktopCaptureSources] = useState<DesktopCaptureSource[]>([]);
    const [desktopCapturePreviewsLoading, setDesktopCapturePreviewsLoading] = useState(false);
    const [desktopCaptureListLoading, setDesktopCaptureListLoading] = useState(false);
    const [selectedDesktopCaptureSourceId, setSelectedDesktopCaptureSourceId] = useState<string | null>(null);
    const [submittingDesktopCaptureSource, setSubmittingDesktopCaptureSource] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [soundboardOpen, setSoundboardOpen] = useState(false);
    const isPhone = useMediaQuery("(max-width: 760px)");
    const canShareScreen = !isPhone && currentPlatform() !== "mobile" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
    const [callMoreMenu, setCallMoreMenu] = useState<{ x: number; y: number } | null>(null);
    // Sharing (Settings → Privacy & Safety): share your sounds and import .meadhall sounds from the call too.
    const sharingEnabled = useSharingEnabled();
    const [sharingSound, setSharingSound] = useState<CustomSound | null>(null);
    useLanguage(); // labels follow the chosen language
    const [soundboardNotice, setSoundboardNotice] = useState<string | null>(null);
    const pttHeldRef = useRef(false);
    const pttChainRef = useRef<Promise<void>>(Promise.resolve());
    const [pttHeld, setPttHeld] = useState(false);
    const [pttNotice, setPttNotice] = useState(false);
    const [capturingPttKey, setCapturingPttKey] = useState(false);
    // Why push to talk can't work in other apps here (Wayland, an unsupported key, ...), or null.
    const [pttEverywhereProblem, setPttEverywhereProblem] = useState<string | null>(null);
    const [soundboardVersion, setSoundboardVersion] = useState(0);
    // People in the Matrix call other than us (MatrixRTC memberships), whichever call server they're on.
    const [rtcOtherMembers, setRtcOtherMembers] = useState(0);
    // Rejoining after an unexpected drop: how many tries so far, and the pending one.
    const reconnectRef = useRef<{ attempts: number; timer: number | null }>({ attempts: 0, timer: null });
    const joinVoiceRef = useRef<() => Promise<void>>(async () => undefined);
    // Every error the call view shows also goes to Settings → Logs.
    useEffect(() => {
        if (error && error !== ALONE_LEFT_MESSAGE) logAppError("call", error);
    }, [error]);
    // The soundboard's own audio track, published the first time a sound is played in this call.
    // The soundboard's own track for this call (voice/soundboard/soundboardTrack.ts), created on the first sound.
    const soundboardRef = useRef<SoundboardTrack | null>(null);
    const soundCooldownRef = useRef(new SoundCooldown());
    // Bumped when the mic gets Meadhall's processor, so the speaking indicator follows the processed (mixed) audio.
    const [micProcessorRevision, setMicProcessorRevision] = useState(0);
    // Per-person soundboard volume (0-100), remembered on this device.
    const [soundVolumeByUserKey, setSoundVolumeByUserKey] = useState<Record<string, number>>(() => {
        try {
            return JSON.parse(window.localStorage.getItem("meadhall.call_sound_volumes.v1") ?? "{}") as Record<string, number>;
        } catch {
            return {};
        }
    });
    const setSoundVolume = (participantKey: string, percent: number): void => {
        setSoundVolumeByUserKey((current) => {
            const next = { ...current, [participantKey]: Math.max(0, Math.min(100, Math.round(percent))) };
            if (next[participantKey] === 100) delete next[participantKey];
            try {
                window.localStorage.setItem("meadhall.call_sound_volumes.v1", JSON.stringify(next));
            } catch {
                // This call only.
            }
            return next;
        });
    };
    const [callAccessFixPending, setCallAccessFixPending] = useState(false);
    const [callAccessFixedRoomId, setCallAccessFixedRoomId] = useState<string | null>(null);
    const desktopCaptureSelectionResolverRef = useRef<((selected: boolean) => void) | null>(null);
    const supportsAudioOutputSelection = useMemo(() => "setSinkId" in HTMLMediaElement.prototype, []);
    const selectedScreenShareQualityProfile = useMemo(
        () => getScreenShareQualityProfile(screenShareQualityProfileId),
        [screenShareQualityProfileId],
    );
    const micProcessingSignature = useMemo(
        () => getMicProcessingSignature(audioSettings),
        [
            audioSettings.autoGainControlEnabled,
            audioSettings.echoCancellationEnabled,
            audioSettings.noiseSuppressionEnabled,
            audioSettings.voiceIsolationEnabled,
            audioSettings.micProfile,
            audioSettings.preferredAudioInputId,
        ],
    );
    const participantVolumeStorageKey = useMemo(
        () => getParticipantVolumeStorageKey(ownUserId, matrixRoomId),
        [matrixRoomId, ownUserId],
    );

    const refreshDevices = async (): Promise<void> => {
        try {
            const [inputs, outputs, cameras] = await Promise.all([
                Room.getLocalDevices("audioinput"),
                Room.getLocalDevices("audiooutput"),
                Room.getLocalDevices("videoinput").catch(() => [] as MediaDeviceInfo[]),
            ]);
            setAudioInputs(inputs);
            setAudioOutputs(outputs);
            setVideoInputs(cameras);
        } catch (deviceError) {
            setError(deviceError instanceof Error ? deviceError.message : "Unable to enumerate audio devices.");
        }
    };

    const speakingSidsRef = useRef<Set<string>>(new Set());
    // Listen-only connections to the other call servers in the call (listenerRooms.ts), and how to update them.
    const listenerRoomsRef = useRef<ListenerRooms | null>(null);
    const syncListenersRef = useRef<(() => void) | null>(null);

    const syncParticipants = useCallback((): void => {
        const room = roomRef.current;
        if (!room) {
            setParticipants((current) => (current.length === 0 ? current : []));
            return;
        }

        if ("activeSpeakers" in room && Array.isArray(room.activeSpeakers)) {
            speakingSidsRef.current = new Set(
                [...(room.activeSpeakers as Participant[]), ...(listenerRoomsRef.current?.activeSpeakers() ?? [])].map((p) => p.sid),
            );
        }
        const speakingSids = speakingSidsRef.current;
        const isParticipantSpeaking = (participant: Participant | LocalParticipant): boolean => {
            // Measured locally first (reacts in ~50 ms); the server's speaker updates are the fallback.
            if (voiceActivityRef.current?.isSpeaking(participant.sid) || voiceActivityRef.current?.isSpeaking(`${participant.sid}:soundboard`)) {
                return true;
            }
            const byEvent = speakingSids.has(participant.sid);
            const byFlag = typeof participant.isSpeaking === "boolean" ? participant.isSpeaking : false;
            const byLevel = typeof participant.audioLevel === "number" && participant.audioLevel > SPEAKING_LEVEL_THRESHOLD;
            return byEvent || byFlag || byLevel;
        };
        const next: VoiceParticipantState[] = [];
        const rtcIdentityMap = rtcIdentityMapRef.current;

        if (room.localParticipant.identity) {
            next.push({
                participant: room.localParticipant,
                identity: room.localParticipant.identity,
                // Our own ID, even before our call membership (which maps hashed LiveKit identities) has synced.
                matrixUserId: client.getUserId() ?? resolveParticipantMatrixUserId(room.localParticipant, rtcIdentityMap),
                isLocal: true,
                isSpeaking: isParticipantSpeaking(room.localParticipant),
                isScreenSharing: isParticipantScreenSharing(room.localParticipant),
                hasCamera: participantHasCamera(room.localParticipant),
            });
        }
        const remotes = new Map<string, RemoteParticipant>();
        for (const participant of [...room.remoteParticipants.values(), ...(listenerRoomsRef.current?.remoteParticipants() ?? [])]) {
            if (participant.identity === room.localParticipant.identity) continue;
            const known = remotes.get(participant.identity);
            if (!known || (known.trackPublications.size === 0 && participant.trackPublications.size > 0)) remotes.set(participant.identity, participant);
        }
        for (const participant of remotes.values()) {
            if (!isListedRemoteParticipant(participant, rtcIdentityMap)) {
                continue;
            }
            next.push({
                participant,
                identity: participant.identity,
                matrixUserId: resolveParticipantMatrixUserId(participant, rtcIdentityMap),
                isLocal: false,
                isSpeaking: isParticipantSpeaking(participant),
                isScreenSharing: isParticipantScreenSharing(participant),
                hasCamera: participantHasCamera(participant),
            });
        }
        setParticipants((current) => (areParticipantListsEqual(current, next) ? current : next));
    }, []);

    // Local voice-activity detection for the speaking campfire/ring, keyed by participant sid.
    const voiceActivityRef = useRef<VoiceActivityMonitor | null>(null);
    voiceActivityRef.current ??= new VoiceActivityMonitor(() => syncParticipants());
    const voiceActivityTrackOwnerRef = useRef<Map<string, string>>(new Map());
    useEffect(() => () => voiceActivityRef.current?.clear(), []);

    // Leaves the MatrixRTC session (if any) so other clients stop showing us in the call.
    const teardownMatrixRtc = (): void => {
        const teardown = rtcTeardownRef.current;
        rtcTeardownRef.current = null;
        rtcIdentityMapRef.current = new Map();
        teardown?.();
    };

    useEffect(() => {
        void refreshDevices();
    }, []);

    useEffect(
        () => () => {
            lastAutoJoinNonceRef.current = null;
            joinAbortControllerRef.current?.abort();
            joinAbortControllerRef.current = null;
            joinRequestIdRef.current += 1;
            const room = roomRef.current;
            const roomId = connectedRoomIdRef.current ?? matrixRoomId;
            roomRef.current = null;
            connectedRoomIdRef.current = null;
            clearRemoteAudioElements();
            clearScreenSharePreview();
            if (room) {
                expectedDisconnectReasonByRoomIdRef.current.set(roomId, "component_unmount");
                void room.disconnect();
            }
            teardownMatrixRtc();
        },
        [matrixRoomId],
    );

    // Speaker changes apply mid-call, including going back to "System default". (Microphone changes are applied by
    // restarting the mic track below.) Boosted (>100%) voices play through Web Audio, which follows the same speaker.
    useEffect(() => {
        setVolumeBoostSinkId(audioSettings.preferredAudioOutputId || "default");
    }, [audioSettings.preferredAudioOutputId]);

    // Your own speaking indicator: measured from your microphone while it's on.
    useEffect(() => {
        const room = roomRef.current;
        const monitor = voiceActivityRef.current;
        const localSid = room?.localParticipant.sid;
        if (!room || !monitor || !localSid) {
            return undefined;
        }
        const micTrack = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack;
        if (connectionState !== ConnectionState.Connected || micMuted || !micTrack) {
            monitor.untrack(localSid);
            return undefined;
        }
        monitor.track(localSid, micTrack);
        return () => monitor.untrack(localSid);
    }, [connectionState, micMuted, localAudioPublished, micProcessorRevision]);

    // Voice changer: applied to the published mic as soon as there is one, and changed live mid-call.
    useEffect(() => {
        const room = roomRef.current;
        if (!room || connectionState !== ConnectionState.Connected || micMuted) {
            return;
        }
        const track = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack;
        if (!track) {
            return;
        }
        void applyVoiceEffect(track, audioSettings.voiceEffect)
            .then(() => setMicProcessorRevision((revision) => revision + 1))
            .catch((effectError) => {
            setError(effectError instanceof Error ? `Voice changer: ${effectError.message}` : "Voice changer failed.");
        });
    }, [audioSettings.voiceEffect, connectionState, micMuted]);

    useEffect(() => {
        const room = roomRef.current;
        if (!room || connectionState !== ConnectionState.Connected || !supportsAudioOutputSelection) {
            return;
        }
        void room
            .switchActiveDevice("audiooutput", audioSettings.preferredAudioOutputId || "default")
            .catch(() => undefined);
    }, [audioSettings.preferredAudioOutputId, connectionState, supportsAudioOutputSelection]);

    useEffect(() => {
        const room = roomRef.current;
        if (!room || connectionState !== ConnectionState.Connected || micMuted) {
            return;
        }
        if (appliedMicProcessingSignatureRef.current === micProcessingSignature) {
            return;
        }

        let disposed = false;
        const applyMicProcessing = async (): Promise<void> => {
            try {
                // Device and processing changes restart the published track in place, so the others keep hearing
                // us without a gap or a rejoin. Only the speech/music profile (an encoding setting) republishes.
                const micTrack = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track as
                    | { restartTrack?: (options?: MicrophoneCaptureOptions) => Promise<void> }
                    | undefined;
                const appliedProfile = appliedMicProcessingSignatureRef.current?.split("|")[4];
                const profileChanged = appliedProfile !== (audioSettings.micProfile === "music" ? "music" : "speech");
                if (micTrack?.restartTrack && !profileChanged) {
                    await micTrack.restartTrack(buildMicrophoneCaptureOptions(audioSettings));
                    if (!disposed) {
                        appliedMicProcessingSignatureRef.current = micProcessingSignature;
                        setError(null);
                        refreshAudioDiagnostics(room);
                    }
                    return;
                }
                await room.localParticipant.setMicrophoneEnabled(false);
                if (disposed) {
                    return;
                }
                await room.localParticipant.setMicrophoneEnabled(
                    true,
                    buildMicrophoneCaptureOptions(audioSettings),
                    buildMicrophonePublishOptions(audioSettings),
                );
                if (disposed) {
                    return;
                }
                appliedMicProcessingSignatureRef.current = micProcessingSignature;
                setError(null);
                refreshAudioDiagnostics(room);
            } catch (processingError) {
                if (!disposed) {
                    setError(
                        processingError instanceof Error
                            ? processingError.message
                            : "Unable to apply microphone processing settings.",
                    );
                }
            }
        };

        void applyMicProcessing();
        return () => {
            disposed = true;
        };
    }, [
        connectionState,
        micMuted,
        micProcessingSignature,
        audioSettings.autoGainControlEnabled,
        audioSettings.echoCancellationEnabled,
        audioSettings.noiseSuppressionEnabled,
        audioSettings.voiceIsolationEnabled,
        audioSettings.micProfile,
        audioSettings.preferredAudioInputId,
    ]);

    useEffect(() => {
        if (connectionState !== ConnectionState.Connected) {
            return;
        }
        const intervalId = window.setInterval(() => {
            syncParticipants();
        }, SPEAKING_POLL_INTERVAL_MS);
        return () => {
            window.clearInterval(intervalId);
        };
    }, [connectionState, syncParticipants]);

    const getScreenShareVideoPublicationForIdentity = useCallback(
        (identity: string):
            | {
                  videoTrack?: {
                      attach: (element: HTMLVideoElement) => unknown;
                      detach: (element: HTMLVideoElement) => unknown;
                  };
              }
            | undefined => {
            const room = roomRef.current;
            if (!room) {
                return undefined;
            }

            if (room.localParticipant.identity === identity) {
                return room.localParticipant.getTrackPublication?.(Track.Source.ScreenShare) as
                    | {
                          videoTrack?: {
                              attach: (element: HTMLVideoElement) => unknown;
                              detach: (element: HTMLVideoElement) => unknown;
                          };
                      }
                    | undefined;
            }

            for (const participant of room.remoteParticipants.values()) {
                if (participant.identity !== identity) {
                    continue;
                }
                return participant.getTrackPublication?.(Track.Source.ScreenShare) as
                    | {
                          videoTrack?: {
                              attach: (element: HTMLVideoElement) => unknown;
                              detach: (element: HTMLVideoElement) => unknown;
                          };
                      }
                    | undefined;
            }

            return undefined;
        },
        [],
    );

    const screenShareParticipants = useMemo(
        () => participants.filter((participant) => participant.isScreenSharing),
        [participants],
    );

    const hasScreenShareAudio = useMemo(() => {
        const room = roomRef.current;
        if (!room) return false;
        for (const participant of room.remoteParticipants.values()) {
            for (const publication of participant.trackPublications.values()) {
                if (publication.source === Track.Source.ScreenShareAudio && publication.isSubscribed) return true;
            }
        }
        return false;
    }, [screenShareTrackRevision]);

    const pendingStreamFocusRef = useRef<string | null>(null);
    useEffect(() => {
        const wanted = pendingStreamFocusRef.current;
        if (!wanted) return;
        const match = screenShareParticipants.find((participant) => participant.matrixUserId === wanted || participant.identity.startsWith(`${wanted}:`));
        if (match) {
            pendingStreamFocusRef.current = null;
            setActiveScreenShareIdentity(match.identity);
            setScreenShareGridView(false);
        }
    }, [screenShareParticipants]);

    useEffect(() => {
        if (screenShareParticipants.length === 0) {
            if (activeScreenShareIdentity !== null) {
                setActiveScreenShareIdentity(null);
            }
            return;
        }
        if (!activeScreenShareIdentity || !screenShareParticipants.some((p) => p.identity === activeScreenShareIdentity)) {
            setActiveScreenShareIdentity(screenShareParticipants[0]?.identity ?? null);
        }
    }, [activeScreenShareIdentity, screenShareParticipants]);

    const showScreenShareGrid = screenShareParticipants.length > 1 && screenShareGridView;
    useEffect(() => {
        if (screenShareParticipants.length <= 1) {
            setScreenShareGridView(true);
        }
    }, [screenShareParticipants.length]);

    useEffect(() => {
        const stageVideo = screenShareVideoRef.current;
        if (!stageVideo) {
            return;
        }
        if (!activeScreenShareIdentity || connectionState !== ConnectionState.Connected) {
            stageVideo.srcObject = null;
            return;
        }

        const publication = getScreenShareVideoPublicationForIdentity(activeScreenShareIdentity);
        const videoTrack = publication?.videoTrack;
        if (!videoTrack) {
            stageVideo.srcObject = null;
            return;
        }

        videoTrack.attach(stageVideo);
        stageVideo.autoplay = true;
        stageVideo.playsInline = true;
        stageVideo.muted = audioMuted;
        return () => {
            videoTrack.detach(stageVideo);
            stageVideo.srcObject = null;
        };
    }, [
        activeScreenShareIdentity,
        audioMuted,
        connectionState,
        getScreenShareVideoPublicationForIdentity,
        screenShareTrackRevision,
        showScreenShareGrid,
    ]);

    useEffect(() => {
        for (const [sid, audioElement] of remoteAudioElementsByTrackSidRef.current.entries()) {
            if (screenShareAudioTrackSidsRef.current.has(sid)) {
                audioElement.muted = audioMuted || screenShareAudioMuted;
            } else {
                audioElement.muted = audioMuted;
            }
        }

        const stageVideo = screenShareVideoRef.current;
        if (stageVideo) {
            stageVideo.muted = audioMuted;
        }
    }, [audioMuted, screenShareAudioMuted]);

    useEffect(() => {
        setParticipantVolumeByUserKey(loadParticipantVolumeMap(participantVolumeStorageKey));
    }, [participantVolumeStorageKey]);

    useEffect(() => {
        saveParticipantVolumeMap(participantVolumeStorageKey, participantVolumeByUserKey);
    }, [participantVolumeByUserKey, participantVolumeStorageKey]);

    useEffect(() => {
        for (const audioElement of remoteAudioElementsByTrackSidRef.current.values()) {
            const participantKey = audioElement.dataset.voiceParticipantKey || "";
            const volumePercent = participantVolumeByUserKey[participantKey] ?? PARTICIPANT_VOLUME_DEFAULT_PERCENT;
            setElementVolumePercent(audioElement, audioElement.dataset.source === "soundboard" ? soundboardVolumeFor(participantKey) : volumePercent);
        }
    }, [participantVolumeByUserKey, soundVolumeByUserKey, audioSettings.othersSoundboardVolume]);

    useEffect(() => {
        const handleFullscreenChange = (): void => {
            setStageFullscreen(document.fullscreenElement === stageVideoWrapRef.current);
        };
        document.addEventListener("fullscreenchange", handleFullscreenChange);
        return () => {
            document.removeEventListener("fullscreenchange", handleFullscreenChange);
        };
    }, []);

    useEffect(
        () => () => {
            if (desktopCaptureSelectionResolverRef.current) {
                desktopCaptureSelectionResolverRef.current(false);
                desktopCaptureSelectionResolverRef.current = null;
            }
        },
        [],
    );

    const joinVoice = async (attemptNumber = 1, firstAttemptStartedAtMs = Date.now()): Promise<void> => {
        const normalizedAttemptNumber = Math.max(1, Math.floor(attemptNumber));
        const joinStartedAtMs = firstAttemptStartedAtMs;
        const targetRoomId = matrixRoomId;
        if (!targetRoomId) {
            return;
        }
        // Joining yourself starts a new call in the history; rejoining after a drop continues the same one.
        if (normalizedAttemptNumber === 1 && reconnectRef.current.attempts === 0) {
            beginCallLog();
            logCallEvent("Joining", targetRoomId);
        }
        if (
            connectionState === ConnectionState.Connected &&
            roomRef.current &&
            connectedRoomIdRef.current === targetRoomId
        ) {
            setJoining(false);
            setError(null);
            onSessionStateChange?.({ roomId: targetRoomId, status: "connected" });
            return;
        }
        joinAbortControllerRef.current?.abort();
        const joinAbortController = new AbortController();
        joinAbortControllerRef.current = joinAbortController;
        const requestId = joinRequestIdRef.current + 1;
        joinRequestIdRef.current = requestId;
        const isCurrentJoinRequest = (): boolean => joinRequestIdRef.current === requestId;
        const ensureCurrentJoinRequest = (): void => {
            if (isCurrentJoinRequest()) {
                return;
            }
            throw new DOMException("Voice join request was cancelled.", "AbortError");
        };
        const runIfCurrentJoin = (callback: () => void): void => {
            if (!isCurrentJoinRequest()) {
                return;
            }
            callback();
        };

        setJoining(true);
        setError(null);
        setAudioMuted(joinDeafenedRef.current);
        if (normalizedAttemptNumber === 1) {
            onSessionStateChange?.({ roomId: targetRoomId, status: "joining" });
        }
        let inFlightRoom: Room | null = null;
        try {
            const previousRoom = roomRef.current;
            const previousRoomId = connectedRoomIdRef.current;
            roomRef.current = null;
            connectedRoomIdRef.current = null;
            clearRemoteAudioElements();
            if (previousRoom) {
                if (previousRoomId) {
                    expectedDisconnectReasonByRoomIdRef.current.set(previousRoomId, "switch_room");
                }
                void previousRoom.disconnect().catch(() => undefined);
            }
            teardownMatrixRtc();
            ensureCurrentJoinRequest();

            const targetMatrixRoom = client.getRoom(targetRoomId);
            const credentials = await withTimeout(
                (async () => {
                    const transport = targetMatrixRoom ? await discoverLiveKitTransport(client, config) : null;
                    if (transport && targetMatrixRoom && !canJoinCalls(targetMatrixRoom, client.getSafeUserId())) {
                        throw new Error(
                            "Your role can't join calls in this channel yet. Ask a channel admin to allow members to join calls.",
                        );
                    }
                    // Join the call where it already is (maybe another homeserver's call server) when that server lets
                    // us talk; since lk-jwt-service 0.7 a server lets only its own users talk, so then we talk on ours
                    // and listen on theirs (ListenerRooms). Our membership still names our own server, as Element
                    // Call's does.
                    const active = targetMatrixRoom ? activeCallTransport(client, targetMatrixRoom) : null;
                    if (active && active.livekit_service_url !== transport?.livekit_service_url) {
                        try {
                            const remote = await fetchSfuCredentials(client, active, targetRoomId, { signal: joinAbortController.signal });
                            const canTalk = tokenCanPublish(remote.jwt);
                            if (canTalk || !transport) {
                                // No call server of our own: listen there (and say why we can't talk).
                                return { backend: "matrixrtc" as const, wsUrl: remote.url, token: remote.jwt, transport: transport ?? active, talkingOn: active, listenOnly: !canTalk };
                            }
                            logCallEvent("Other homeserver's call server only lets its own users talk; talking on ours", active.livekit_service_url);
                        } catch (remoteError) {
                            logCallEvent("Other homeserver's call server refused; using ours", `${active.livekit_service_url}: ${remoteError instanceof Error ? remoteError.message : String(remoteError)}`);
                        }
                    }
                    if (!transport) {
                        const relay = await fetchLiveKitToken(client, config, targetRoomId, {
                            signal: joinAbortController.signal,
                        });
                        return { backend: "relay" as const, wsUrl: relay.wsUrl, token: relay.token, transport: null, talkingOn: null, listenOnly: false };
                    }
                    const sfu = await fetchSfuCredentials(client, transport, targetRoomId, {
                        signal: joinAbortController.signal,
                    });
                    return { backend: "matrixrtc" as const, wsUrl: sfu.url, token: sfu.jwt, transport, talkingOn: transport, listenOnly: false };
                })(),
                VOICE_JOIN_TOKEN_TIMEOUT_MS,
                "Voice token request timed out.",
                () => {
                    joinAbortController.abort();
                },
            );
            ensureCurrentJoinRequest();
            voiceBackendRef.current = credentials.backend;

            let rtcSession: MatrixRTCSession | null = null;
            let keyProvider: MatrixRtcKeyProvider | null = null;
            let e2eeWorker: Worker | null = null;
            if (credentials.transport && targetMatrixRoom) {
                rtcSession = client.matrixRTC.getRoomSession(targetMatrixRoom);
                if (targetMatrixRoom.hasEncryptionStateEvent()) {
                    keyProvider = new MatrixRtcKeyProvider();
                    e2eeWorker = await createLiveKitE2EEWorker();
                    if (!isCurrentJoinRequest()) {
                        e2eeWorker.terminate();
                    }
                    ensureCurrentJoinRequest();
                }
                const session = rtcSession;
                const sessionKeyProvider = keyProvider;
                const sessionWorker = e2eeWorker;
                const onEncryptionKeyChanged = (
                    key: Uint8Array<ArrayBuffer>,
                    encryptionKeyIndex: number,
                    _membership: unknown,
                    rtcBackendIdentity: string,
                ): void => {
                    void sessionKeyProvider?.setRawKey(key, rtcBackendIdentity, encryptionKeyIndex);
                };
                const onMembershipsChanged = (): void => {
                    rtcIdentityMapRef.current = buildRtcIdentityMap(session.memberships);
                    syncListenersRef.current?.();
                    runIfCurrentJoin(() => {
                        setRtcOtherMembers(countOtherMembers(session.memberships, client.getUserId()));
                        syncParticipants();
                    });
                };
                // Without a membership the others neither see us nor send us media keys, so don't stay connected.
                const onMembershipManagerError = (membershipError: unknown): void => {
                    runIfCurrentJoin(() => {
                        const reason = membershipError instanceof Error ? membershipError.message : "unknown error";
                        logCallEvent("Left: call membership failed", reason);
                        announceCallEnded(`Meadhall couldn't keep you in the call (${reason}).`);
                        void leaveVoice().then(() => setError(`Left the call: the call membership failed (${reason}).`));
                    });
                };
                session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, onEncryptionKeyChanged);
                session.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);
                session.on(MatrixRTCSessionEvent.MembershipManagerError, onMembershipManagerError);
                rtcIdentityMapRef.current = buildRtcIdentityMap(session.memberships);
                setRtcOtherMembers(countOtherMembers(session.memberships, client.getUserId()));
                rtcTeardownRef.current = () => {
                    session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, onEncryptionKeyChanged);
                    session.off(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);
                    session.off(MatrixRTCSessionEvent.MembershipManagerError, onMembershipManagerError);
                    if (session.isJoined()) {
                        void session.leave().catch(() => undefined);
                    }
                    sessionWorker?.terminate();
                };
            }

            const room = new Room({
                adaptiveStream: true,
                dynacast: true,
                audioCaptureDefaults: buildMicrophoneCaptureOptions(audioSettings),
                publishDefaults: buildMicrophonePublishOptions(audioSettings),
                // `e2ee` rather than `encryption`: the latter also encrypts data channels, which Element Call does not.
                ...(keyProvider && e2eeWorker ? { e2ee: { keyProvider, worker: e2eeWorker } } : {}),
            });
            inFlightRoom = room;

            room
                .on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
                    runIfCurrentJoin(() => {
                        setConnectionState(state);
                        if (state === ConnectionState.Reconnecting) {
                        } else if (state === ConnectionState.Connected) {
                        }
                    });
                })
                .on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
                    runIfCurrentJoin(() => {
                        speakingSidsRef.current = new Set(speakers.map((p) => p.sid));
                        syncParticipants();
                    });
                })
                .on(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
                    runIfCurrentJoin(() => {
                        if (isListedRemoteParticipant(participant, rtcIdentityMapRef.current)) {
                            void playParticipantJoinSound().catch(() => undefined);
                        }
                        syncParticipants();
                        refreshAudioDiagnostics(room);
                    });
                })
                .on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
                    runIfCurrentJoin(() => {
                        if (isListedRemoteParticipant(participant, rtcIdentityMapRef.current)) {
                            void playParticipantLeaveSound().catch(() => undefined);
                        }
                        syncParticipants();
                        refreshAudioDiagnostics(room);
                    });
                })
                .on(RoomEvent.TrackPublished, (publication: RemoteTrackPublication) => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    if (
                        (publication.kind === Track.Kind.Audio ||
                            publication.source === Track.Source.ScreenShare ||
                            publication.source === Track.Source.ScreenShareAudio ||
                            publication.source === Track.Source.Camera) &&
                        !publication.isSubscribed
                    ) {
                        publication.setSubscribed(true);
                    }
                    if (
                        publication.source === Track.Source.ScreenShare ||
                        publication.source === Track.Source.ScreenShareAudio ||
                        publication.source === Track.Source.Camera
                    ) {
                        setScreenShareTrackRevision((current) => current + 1);
                    }
                    if (publication.source === Track.Source.ScreenShare) {
                        void playScreenShareStartSound().catch(() => undefined);
                    }
                    // A first publication can make a previously unlisted participant listed.
                    syncParticipants();
                    refreshAudioDiagnostics(room);
                })
                .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    attachRemoteAudioTrack(track, publication, participant);
                    if (track.kind === Track.Kind.Audio) {
                    }
                    if (
                        publication.source === Track.Source.ScreenShare ||
                        publication.source === Track.Source.ScreenShareAudio ||
                        publication.source === Track.Source.Camera
                    ) {
                        setScreenShareTrackRevision((current) => current + 1);
                        syncParticipants();
                    }
                    if (!room.canPlaybackAudio) {
                        setAudioPlaybackBlocked(true);
                    }
                    refreshAudioDiagnostics(room);
                })
                .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, publication: RemoteTrackPublication) => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    detachRemoteAudioTrack(track, publication);
                    if (
                        publication.source === Track.Source.ScreenShare ||
                        publication.source === Track.Source.ScreenShareAudio ||
                        publication.source === Track.Source.Camera
                    ) {
                        setScreenShareTrackRevision((current) => current + 1);
                        syncParticipants();
                    }
                    if (publication.source === Track.Source.ScreenShare) {
                        void playScreenShareStopSound().catch(() => undefined);
                    }
                    refreshAudioDiagnostics(room);
                })
                .on(RoomEvent.TrackSubscriptionFailed, (trackSid: string, participant: RemoteParticipant) => {
                    runIfCurrentJoin(() => {
                        setError(`Audio subscribe failed for ${participant.identity} (${trackSid}).`);
                    });
                })
                .on(RoomEvent.LocalAudioSilenceDetected, () => {
                    runIfCurrentJoin(() => {
                        setError("Local microphone is publishing silence. Check selected input device and OS mic permissions.");
                    });
                })
                .on(RoomEvent.LocalTrackPublished, (publication: { source?: Track.Source }) => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    if (
                        publication.source === Track.Source.ScreenShare ||
                        publication.source === Track.Source.ScreenShareAudio ||
                        publication.source === Track.Source.Camera
                    ) {
                        setScreenShareTrackRevision((current) => current + 1);
                        syncParticipants();
                    }
                    if (publication.source === Track.Source.ScreenShare) {
                        void playScreenShareStartSound().catch(() => undefined);
                    }
                    refreshAudioDiagnostics(room);
                })
                .on(RoomEvent.LocalTrackUnpublished, (publication: { source?: Track.Source }) => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    if (
                        publication.source === Track.Source.ScreenShare ||
                        publication.source === Track.Source.ScreenShareAudio ||
                        publication.source === Track.Source.Camera
                    ) {
                        setScreenShareTrackRevision((current) => current + 1);
                        syncParticipants();
                    }
                    if (publication.source === Track.Source.ScreenShare) {
                        void playScreenShareStopSound().catch(() => undefined);
                    }
                    refreshAudioDiagnostics(room);
                })
                .on(RoomEvent.Disconnected, (serverReason?: DisconnectReason) => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    const reason =
                        expectedDisconnectReasonByRoomIdRef.current.get(targetRoomId) ?? "network_or_server";
                    expectedDisconnectReasonByRoomIdRef.current.delete(targetRoomId);
                    if (reason === "network_or_server") {
                        // Not something we did: LiveKit had already tried to resume. Say why, and rejoin.
                        const why = describeDisconnectReason(serverReason);
                        logCallEvent("Dropped by the network or call server", why);
                        scheduleReconnect(targetRoomId, why);
                    }
                    setConnectionState(ConnectionState.Disconnected);
                    setMicMuted(true);
                    setAudioPlaybackBlocked(false);
                    setParticipants([]);
                    setLocalAudioPublished(false);
                    setRemoteAudioSubscribedCount(0);
                    setMicTrackSettingsSummary(null);
                    setLocalScreenSharing(false);
                    setActiveScreenShareIdentity(null);
                    setScreenShareTrackRevision(0);
                    connectedRoomIdRef.current = null;
                    appliedMicProcessingSignatureRef.current = null;
                    clearRemoteAudioElements();
                    clearScreenSharePreview();
                    teardownMatrixRtc();
                    onSessionStateChange?.({ roomId: targetRoomId, status: "disconnected" });
                })
                .on(RoomEvent.MediaDevicesChanged, () => {
                    if (!isCurrentJoinRequest()) {
                        return;
                    }
                    void refreshDevices();
                })
                .on(RoomEvent.MediaDevicesError, (mediaError: Error) => {
                    runIfCurrentJoin(() => {
                        setError(mediaError.message);
                    });
                })
                .on(RoomEvent.AudioPlaybackStatusChanged, (playing: boolean) => {
                    runIfCurrentJoin(() => {
                        setAudioPlaybackBlocked(!playing);
                    });
                });

            await withTimeout(
                room.connect(credentials.wsUrl, credentials.token),
                VOICE_JOIN_CONNECT_TIMEOUT_MS,
                "Voice connection timed out.",
                () => {
                    expectedDisconnectReasonByRoomIdRef.current.set(targetRoomId, "join_failed");
                    void room.disconnect().catch(() => undefined);
                },
            );
            if (!isCurrentJoinRequest()) {
                void room.disconnect().catch(() => undefined);
                return;
            }
            roomRef.current = room;
            connectedRoomIdRef.current = targetRoomId;

            if (rtcSession && credentials.transport) {
                if (keyProvider) {
                    await room.setE2EEEnabled(true);
                }
                joinMatrixRtcSession(client, rtcSession, credentials.transport, targetRoomId, {
                    manageMediaKeys: keyProvider !== null,
                    announce: announceCall,
                });
                ensureCurrentJoinRequest();
                const session = rtcSession;
                const talkingOnUrl = credentials.talkingOn?.livekit_service_url ?? "";
                const listeners = new ListenerRooms(client, targetRoomId, keyProvider, {
                    onTrackSubscribed: (track, publication, participant) => runIfCurrentJoin(() => attachRemoteAudioTrack(track, publication, participant)),
                    onTrackUnsubscribed: (track, publication) => runIfCurrentJoin(() => detachRemoteAudioTrack(track, publication)),
                    onChange: () =>
                        runIfCurrentJoin(() => {
                            setScreenShareTrackRevision((current) => current + 1);
                            syncParticipants();
                        }),
                    onError: (serviceUrl, listenError) =>
                        logCallEvent("Couldn't listen on another call server", `${serviceUrl}: ${listenError instanceof Error ? listenError.message : String(listenError)}`),
                });
                listenerRoomsRef.current = listeners;
                const syncListeners = (): void =>
                    listeners.sync(transportsToListenOn(session.memberships, { userId: client.getSafeUserId(), deviceId: client.getDeviceId() ?? "" }, talkingOnUrl));
                syncListenersRef.current = syncListeners;
                syncListeners();
                const previousTeardown = rtcTeardownRef.current;
                rtcTeardownRef.current = () => {
                    syncListenersRef.current = null;
                    listenerRoomsRef.current = null;
                    listeners.closeAll();
                    previousTeardown?.();
                };
            }

            try {
                await room.startAudio();
                setAudioPlaybackBlocked(false);
            } catch {
                setAudioPlaybackBlocked(!room.canPlaybackAudio);
            }
            attachExistingRemoteAudioTracks(room);
            tryPlayAttachedRemoteAudioElements();
            ensureCurrentJoinRequest();
            if (!isCurrentJoinRequest()) {
                void room.disconnect().catch(() => undefined);
                return;
            }

            if (audioSettings.preferredAudioInputId && audioSettings.preferredAudioInputId !== "default") {
                await room.switchActiveDevice("audioinput", audioSettings.preferredAudioInputId);
            }
            if (
                supportsAudioOutputSelection &&
                audioSettings.preferredAudioOutputId &&
                audioSettings.preferredAudioOutputId !== "default"
            ) {
                await room.switchActiveDevice("audiooutput", audioSettings.preferredAudioOutputId);
            }
            ensureCurrentJoinRequest();
            if (!isCurrentJoinRequest()) {
                void room.disconnect().catch(() => undefined);
                return;
            }

            // Joining muted (or deafened) never opens the mic; unmuting later publishes it.
            if (credentials.listenOnly) {
                setError("You can listen, but not talk: this call's server only lets its own homeserver's users talk, and your homeserver has no call server.");
            }
            const startMuted = joinMutedRef.current || joinDeafenedRef.current || audioSettings.pushToTalk || credentials.listenOnly;
            if (!startMuted) {
                await withTimeout(
                    room.localParticipant.setMicrophoneEnabled(
                        true,
                        buildMicrophoneCaptureOptions(audioSettings),
                        buildMicrophonePublishOptions(audioSettings),
                    ),
                    VOICE_JOIN_MEDIA_SETUP_TIMEOUT_MS,
                    "Microphone setup timed out.",
                );
                ensureCurrentJoinRequest();
                if (!isCurrentJoinRequest()) {
                    void room.disconnect().catch(() => undefined);
                    return;
                }
                appliedMicProcessingSignatureRef.current = micProcessingSignature;
            }
            setMicMuted(startMuted);
            syncParticipants();
            refreshAudioDiagnostics(room);
            void playVoiceJoinSound().catch(() => undefined);
            onSessionStateChange?.({ roomId: targetRoomId, status: "connected" });
        } catch (joinError) {
            if (inFlightRoom) {
                void inFlightRoom.disconnect().catch(() => undefined);
                inFlightRoom = null;
            }
            if (!isCurrentJoinRequest()) {
                return;
            }
            teardownMatrixRtc();
            const elapsedMs = Date.now() - joinStartedAtMs;
            const withinRetryBudget = elapsedMs < VOICE_JOIN_RETRY_BUDGET_MS;
            const shouldRetry =
                normalizedAttemptNumber < VOICE_JOIN_MAX_ATTEMPTS &&
                withinRetryBudget &&
                isRecoverableVoiceJoinError(joinError);
            if (shouldRetry) {
                const retryDelayMs = Math.min(
                    getVoiceJoinRetryDelayMs(joinError, normalizedAttemptNumber),
                    Math.max(0, VOICE_JOIN_RETRY_BUDGET_MS - elapsedMs),
                );
                setError(
                    `Voice connection failed. Retrying (${normalizedAttemptNumber + 1}/${VOICE_JOIN_MAX_ATTEMPTS})...`,
                );
                expectedDisconnectReasonByRoomIdRef.current.set(targetRoomId, "join_failed");
                roomRef.current?.disconnect();
                roomRef.current = null;
                connectedRoomIdRef.current = null;
                setConnectionState(ConnectionState.Disconnected);
                setLocalAudioPublished(false);
                setRemoteAudioSubscribedCount(0);
                setMicTrackSettingsSummary(null);
                setLocalScreenSharing(false);
                setActiveScreenShareIdentity(null);
                setScreenShareTrackRevision(0);
                appliedMicProcessingSignatureRef.current = null;
                clearRemoteAudioElements();
                clearScreenSharePreview();

                try {
                    await waitForAbortableDelay(retryDelayMs, joinAbortController.signal);
                } catch {
                    return;
                }
                if (!isCurrentJoinRequest()) {
                    return;
                }
                return joinVoice(normalizedAttemptNumber + 1, joinStartedAtMs);
            }
            const message = joinError instanceof Error ? joinError.message : "Unable to join voice room.";
            setError(message);
            expectedDisconnectReasonByRoomIdRef.current.set(targetRoomId, "join_failed");
            roomRef.current?.disconnect();
            roomRef.current = null;
            connectedRoomIdRef.current = null;
            setConnectionState(ConnectionState.Disconnected);
            setLocalAudioPublished(false);
            setRemoteAudioSubscribedCount(0);
            setMicTrackSettingsSummary(null);
            setLocalScreenSharing(false);
            setActiveScreenShareIdentity(null);
            setScreenShareTrackRevision(0);
            appliedMicProcessingSignatureRef.current = null;
            clearRemoteAudioElements();
            clearScreenSharePreview();
            onSessionStateChange?.({ roomId: targetRoomId, status: "disconnected" });
        } finally {
            if (isCurrentJoinRequest()) {
                setJoining(false);
            }
            if (joinRequestIdRef.current === requestId && joinAbortControllerRef.current === joinAbortController) {
                joinAbortControllerRef.current = null;
            }
        }
    };

    const clearRemoteAudioElements = (): void => {
        for (const audioElement of remoteAudioElementsByTrackSidRef.current.values()) {
            releaseElementVolume(audioElement);
            audioElement.srcObject = null;
            audioElement.remove();
        }
        remoteAudioElementsByTrackSidRef.current.clear();
        screenShareAudioTrackSidsRef.current.clear();
        screenShareAudioEnabledRef.current = false;
        setScreenShareAudioMuted(true);

        const sink = audioSinkRef.current;
        if (sink) {
            sink.replaceChildren();
        }
    };

    const tryPlayAttachedRemoteAudioElements = (): void => {
        for (const audioElement of remoteAudioElementsByTrackSidRef.current.values()) {
            void Promise.resolve()
                .then(() => audioElement.play())
                .catch(() => {
                    setAudioPlaybackBlocked(true);
                });
        }
    };

    const clearScreenSharePreview = (): void => {
        const stageVideo = screenShareVideoRef.current;
        if (!stageVideo) {
            return;
        }
        stageVideo.pause();
        stageVideo.srcObject = null;
    };

    const refreshAudioDiagnostics = (room: Room): void => {
        let remoteSubscribed = 0;
        for (const participant of room.remoteParticipants.values()) {
            for (const publication of participant.trackPublications.values()) {
                if (publication.kind === Track.Kind.Audio && publication.isSubscribed) {
                    remoteSubscribed += 1;
                }
            }
        }

        let localPublished = false;
        let localSharing = false;
        for (const publication of room.localParticipant.trackPublications.values()) {
            if (publication.kind === Track.Kind.Audio && publication.track) {
                localPublished = true;
            }
            if (publication.source === Track.Source.ScreenShare && publication.track) {
                localSharing = true;
            }
        }

        const micPublication = room.localParticipant.getTrackPublication?.(Track.Source.Microphone) as
            | { track?: { mediaStreamTrack?: MediaStreamTrack } }
            | undefined;
        const micTrackSettings = micPublication?.track?.mediaStreamTrack?.getSettings?.();
        const voiceIsolation =
            micTrackSettings && "voiceIsolation" in micTrackSettings
                ? (micTrackSettings as MediaTrackSettings & { voiceIsolation?: boolean }).voiceIsolation
                : undefined;
        const micSummaryParts: string[] = [];
        if (micTrackSettings) {
            micSummaryParts.push(
                `EC:${micTrackSettings.echoCancellation === true ? "on" : micTrackSettings.echoCancellation === false ? "off" : "n/a"}`,
            );
            micSummaryParts.push(
                `NS:${micTrackSettings.noiseSuppression === true ? "on" : micTrackSettings.noiseSuppression === false ? "off" : "n/a"}`,
            );
            micSummaryParts.push(
                `AGC:${micTrackSettings.autoGainControl === true ? "on" : micTrackSettings.autoGainControl === false ? "off" : "n/a"}`,
            );
            micSummaryParts.push(`VI:${voiceIsolation === true ? "on" : voiceIsolation === false ? "off" : "n/a"}`);
        }

        setRemoteAudioSubscribedCount(remoteSubscribed);
        setLocalAudioPublished(localPublished);
        setLocalScreenSharing(localSharing);
        setMicTrackSettingsSummary(micSummaryParts.length > 0 ? micSummaryParts.join(" | ") : null);
    };

    // Someone's soundboard: their voice volume x "Other people's soundboards" (Settings → Audio) x their own "Sounds"
    // slider (in the participant list).
    const soundboardVolumeFor = (participantKey: string): number => {
        const voice = participantVolumeByUserKey[participantKey] ?? PARTICIPANT_VOLUME_DEFAULT_PERCENT;
        const theirs = soundVolumeByUserKey[participantKey] ?? 100;
        return Math.round((voice * (audioSettings.othersSoundboardVolume / 100) * theirs) / 100);
    };

    const getParticipantVolumePercent = useCallback(
        (participantKey: string): number => participantVolumeByUserKey[participantKey] ?? PARTICIPANT_VOLUME_DEFAULT_PERCENT,
        [participantVolumeByUserKey],
    );

    const setParticipantVolumePercent = useCallback((participantKey: string, rawVolumePercent: number): void => {
        const normalizedVolumePercent = clampParticipantVolumePercent(rawVolumePercent);

        setParticipantVolumeByUserKey((current) => {
            const currentVolumePercent = current[participantKey] ?? PARTICIPANT_VOLUME_DEFAULT_PERCENT;
            if (currentVolumePercent === normalizedVolumePercent) {
                return current;
            }

            const next: ParticipantVolumeMap = { ...current };
            if (normalizedVolumePercent === PARTICIPANT_VOLUME_DEFAULT_PERCENT) {
                delete next[participantKey];
            } else {
                next[participantKey] = normalizedVolumePercent;
            }
            return next;
        });

        for (const audioElement of remoteAudioElementsByTrackSidRef.current.values()) {
            if (audioElement.dataset.voiceParticipantKey !== participantKey) {
                continue;
            }
            setElementVolumePercent(audioElement, normalizedVolumePercent);
        }
    }, []);

    const resetParticipantVolume = useCallback(
        (participantKey: string): void => {
            setParticipantVolumePercent(participantKey, PARTICIPANT_VOLUME_DEFAULT_PERCENT);
        },
        [setParticipantVolumePercent],
    );

    const resetAllParticipantVolumes = useCallback((): void => {
        setParticipantVolumeByUserKey({});
        for (const audioElement of remoteAudioElementsByTrackSidRef.current.values()) {
            setElementVolumePercent(audioElement, PARTICIPANT_VOLUME_DEFAULT_PERCENT);
        }
    }, []);

    const hasCustomParticipantVolumes = useMemo(
        () => Object.keys(participantVolumeByUserKey).length > 0,
        [participantVolumeByUserKey],
    );

    const attachRemoteAudioTrack = (track: RemoteTrack, publication: RemoteTrackPublication, participant?: RemoteParticipant): void => {
        if (track.kind !== Track.Kind.Audio) {
            return;
        }

        const isScreenShareAudio = publication.source === Track.Source.ScreenShareAudio;
        const trackSid = publication.trackSid || track.sid;

        if (isScreenShareAudio) {
            if (trackSid) screenShareAudioTrackSidsRef.current.add(trackSid);
            if (!screenShareAudioEnabledRef.current) return;
        }

        if (!trackSid || remoteAudioElementsByTrackSidRef.current.has(trackSid)) {
            return;
        }

        const participantMatrixUserId = participant ? resolveParticipantMatrixUserId(participant) : undefined;
        const participantIdentity = participant?.identity ?? trackSid;
        const participantVolumeKey = resolveVolumeParticipantKey(participantMatrixUserId, participantIdentity);
        const participantVolumePercent = getParticipantVolumePercent(participantVolumeKey);

        const element = track.attach();
        if (!(element instanceof HTMLAudioElement)) {
            element.remove();
            return;
        }

        element.autoplay = true;
        element.setAttribute("playsinline", "true");
        element.muted = audioMuted || (isScreenShareAudio && screenShareAudioMuted);
        setElementVolumePercent(element, participantVolumePercent);
        element.dataset.lkTrackSid = trackSid;
        element.dataset.source = isSoundboardTrack(publication.trackName) ? "soundboard" : publication.source;
        if (element.dataset.source === "soundboard") {
            setElementVolumePercent(element, soundboardVolumeFor(participantVolumeKey));
            if (participant) {
                voiceActivityTrackOwnerRef.current.set(trackSid, `${participant.sid}:soundboard`);
                voiceActivityRef.current?.track(`${participant.sid}:soundboard`, track.mediaStreamTrack);
            }
        }
        element.dataset.voiceParticipantKey = participantVolumeKey;
        if (participant && publication.source === Track.Source.Microphone) {
            voiceActivityTrackOwnerRef.current.set(trackSid, participant.sid);
            voiceActivityRef.current?.track(participant.sid, track.mediaStreamTrack);
        }
        audioSinkRef.current?.appendChild(element);
        remoteAudioElementsByTrackSidRef.current.set(trackSid, element);

        void Promise.resolve()
            .then(() => element.play())
            .catch(() => {
                setAudioPlaybackBlocked(true);
            });
    };

    const detachRemoteAudioTrack = (track: RemoteTrack, publication: RemoteTrackPublication): void => {
        if (track.kind !== Track.Kind.Audio) {
            return;
        }

        const trackSid = publication.trackSid || track.sid;
        if (trackSid) {
            const owner = voiceActivityTrackOwnerRef.current.get(trackSid);
            if (owner) {
                voiceActivityTrackOwnerRef.current.delete(trackSid);
                voiceActivityRef.current?.untrack(owner);
            }
            const attachedElement = remoteAudioElementsByTrackSidRef.current.get(trackSid);
            if (attachedElement) {
                releaseElementVolume(attachedElement);
                track.detach(attachedElement);
                attachedElement.remove();
                remoteAudioElementsByTrackSidRef.current.delete(trackSid);
            }
            screenShareAudioTrackSidsRef.current.delete(trackSid);
            if (screenShareAudioTrackSidsRef.current.size === 0) {
                screenShareAudioEnabledRef.current = false;
                setScreenShareAudioMuted(true);
            }
            return;
        }

        for (const element of track.detach()) {
            element.remove();
        }
    };

    const toggleScreenShareAudio = (): void => {
        if (!screenShareAudioEnabledRef.current) {
            screenShareAudioEnabledRef.current = true;
            const room = roomRef.current;
            if (room) {
                for (const participant of room.remoteParticipants.values()) {
                    for (const publication of participant.trackPublications.values()) {
                        if (publication.source === Track.Source.ScreenShareAudio && publication.track) {
                            attachRemoteAudioTrack(
                                publication.track as RemoteTrack,
                                publication as RemoteTrackPublication,
                                participant,
                            );
                        }
                    }
                }
            }
            setScreenShareAudioMuted(false);
        } else {
            setScreenShareAudioMuted((prev) => !prev);
        }
    };

    const attachExistingRemoteAudioTracks = (room: Room): void => {
        let hasScreenSharePublication = false;
        for (const participant of room.remoteParticipants.values()) {
            for (const publication of participant.trackPublications.values()) {
                if (
                    (publication.kind === Track.Kind.Audio ||
                        publication.source === Track.Source.ScreenShare ||
                        publication.source === Track.Source.ScreenShareAudio ||
                        publication.source === Track.Source.Camera) &&
                    !publication.isSubscribed
                ) {
                    publication.setSubscribed(true);
                }
                if (
                    publication.source === Track.Source.ScreenShare ||
                    publication.source === Track.Source.ScreenShareAudio ||
                    publication.source === Track.Source.Camera
                ) {
                    hasScreenSharePublication = true;
                }
                if (!publication.track) {
                    continue;
                }
                attachRemoteAudioTrack(publication.track, publication, participant);
            }
        }
        if (hasScreenSharePublication) {
            setScreenShareTrackRevision((current) => current + 1);
        }
    };

    const leaveVoice = async (): Promise<void> => {
        // Leaving on purpose (or being made to) cancels any pending rejoin.
        if (reconnectRef.current.timer !== null) window.clearTimeout(reconnectRef.current.timer);
        reconnectRef.current = { attempts: 0, timer: null };
        joinAbortControllerRef.current?.abort();
        joinAbortControllerRef.current = null;
        joinRequestIdRef.current += 1;
        const currentRoomId = connectedRoomIdRef.current ?? matrixRoomId;
        if (voiceBackendRef.current === "relay") {
            void updateVoiceParticipantState(client, config, {
                matrixRoomId: currentRoomId,
                audioMuted: false,
            }).catch(() => undefined);
        }
        const room = roomRef.current;
        roomRef.current = null;
        connectedRoomIdRef.current = null;
        setJoining(false);
        void playVoiceLeaveSound().catch(() => undefined);
        teardownMatrixRtc();
        if (room) {
            expectedDisconnectReasonByRoomIdRef.current.set(currentRoomId, "user_left");
            await room.disconnect();
        } else {
        }
        clearRemoteAudioElements();
        clearScreenSharePreview();
        void soundboardRef.current?.close();
        soundboardRef.current = null;
        setCameraOn(false);
        setSoundboardOpen(false);
        setConnectionState(ConnectionState.Disconnected);
        setParticipants([]);
        setMicMuted(true);
        setAudioPlaybackBlocked(false);
        setLocalAudioPublished(false);
        setRemoteAudioSubscribedCount(0);
        setMicTrackSettingsSummary(null);
        setLocalScreenSharing(false);
        setActiveScreenShareIdentity(null);
        setScreenShareTrackRevision(0);
        appliedMicProcessingSignatureRef.current = null;
        onSessionStateChange?.({ roomId: currentRoomId, status: "disconnected" });
    };

    const toggleMute = async (): Promise<void> => {
        await setMicrophoneOn(micMuted);
    };

    const setMicrophoneOn = async (on: boolean): Promise<void> => {
        const room = roomRef.current;
        if (!room) {
            return;
        }
        const nextMuted = !on;
        if (nextMuted) {
            await room.localParticipant.setMicrophoneEnabled(false);
        } else {
            await room.localParticipant.setMicrophoneEnabled(
                true,
                buildMicrophoneCaptureOptions(audioSettings),
                buildMicrophonePublishOptions(audioSettings),
            );
            appliedMicProcessingSignatureRef.current = micProcessingSignature;
        }
        setMicMuted(nextMuted);
        refreshAudioDiagnostics(room);
    };

    // Push to talk: the mic follows the key. Presses are queued so a quick tap can't leave it on.
    const connectedForPtt = connectionState === ConnectionState.Connected && audioSettings.pushToTalk;
    const syncPttMicrophone = (): void => {
        pttChainRef.current = pttChainRef.current
            .then(() => (roomRef.current?.localParticipant.isMicrophoneEnabled ?? false) === pttHeldRef.current ? undefined : setMicrophoneOn(pttHeldRef.current))
            .catch((pttError: unknown) => setError(pttError instanceof Error ? pttError.message : "Push to talk couldn't turn the mic on."));
    };
    const syncPttMicrophoneRef = useRef(syncPttMicrophone);
    syncPttMicrophoneRef.current = syncPttMicrophone;

    useEffect(() => {
        if (!connectedForPtt) {
            setPttEverywhereProblem(null);
            return undefined;
        }
        // Turning push to talk on mid-call closes the mic until the key is held.
        pttHeldRef.current = false;
        setPttHeld(false);
        syncPttMicrophoneRef.current();
        const key = audioSettings.pushToTalkKey;
        const press = (held: boolean): void => {
            if (pttHeldRef.current === held) return;
            pttHeldRef.current = held;
            setPttHeld(held);
            if (held) setPttNotice(false);
            syncPttMicrophoneRef.current();
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.code !== key || event.repeat || capturingPttKeyRef.current) return;
            // A letter/number key types in the chat box instead (Shift, Ctrl, ` etc. still talk).
            if (event.key.length === 1 && /[\p{L}\p{N}]/u.test(event.key) && isTypingTarget(event.target)) return;
            press(true);
        };
        const onKeyUp = (event: KeyboardEvent): void => {
            if (event.code === key) press(false);
        };
        // Desktop app: the key also works while another app is focused (globalPushToTalk.ts). While Meadhall is
        // focused its own key events decide (so typing a letter in the chat box doesn't talk).
        const desktop = window.heorotDesktop;
        let everywhere = false;
        let cancelled = false;
        let stopEverywhere: (() => void) | undefined;
        if (audioSettings.pushToTalkEverywhere && desktop?.setGlobalPushToTalk && desktop.onGlobalPushToTalk) {
            stopEverywhere = desktop.onGlobalPushToTalk((held) => {
                if (!held || !document.hasFocus()) press(held);
            });
            void desktop.setGlobalPushToTalk(key).then((result) => {
                // A newer key or setting already replaced this one.
                if (cancelled) return;
                everywhere = result.ok;
                setPttEverywhereProblem(result.ok ? null : result.reason);
            });
        } else {
            setPttEverywhereProblem(null);
        }
        // Switching to another app lets go of the key, unless it's watched there too (its release will come).
        const release = (): void => {
            if (!everywhere) press(false);
        };
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("keyup", onKeyUp, true);
        window.addEventListener("blur", release);
        return () => {
            cancelled = true;
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keyup", onKeyUp, true);
            window.removeEventListener("blur", release);
            if (stopEverywhere) {
                stopEverywhere();
                void desktop?.setGlobalPushToTalk?.(null);
            }
            pttHeldRef.current = false;
            setPttHeld(false);
            setPttNotice(false);
        };
    }, [connectedForPtt, audioSettings.pushToTalkKey, audioSettings.pushToTalkEverywhere]);

    // "You're talking but push to talk is on": a private level meter on the mic while the key isn't held.
    useEffect(() => {
        if (!connectedForPtt || pttHeld || audioMuted || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
            return undefined;
        }
        let stopped = false;
        let stream: MediaStream | null = null;
        let context: AudioContext | null = null;
        let timer: number | undefined;
        let hideTimer: number | undefined;
        const deviceId = audioSettings.preferredAudioInputId;
        void navigator.mediaDevices
            .getUserMedia({ audio: deviceId && deviceId !== "default" ? { deviceId: { exact: deviceId } } : true })
            .then((mediaStream) => {
                if (stopped) {
                    mediaStream.getTracks().forEach((track) => track.stop());
                    return;
                }
                stream = mediaStream;
                context = new AudioContext();
                const analyser = context.createAnalyser();
                analyser.fftSize = 1024;
                context.createMediaStreamSource(mediaStream).connect(analyser);
                const samples = new Float32Array(analyser.fftSize);
                const recent: boolean[] = [];
                timer = window.setInterval(() => {
                    analyser.getFloatTimeDomainData(samples);
                    let sum = 0;
                    for (const sample of samples) sum += sample * sample;
                    const level = Math.sqrt(sum / samples.length);
                    recent.push(level >= PTT_TALK_LEVEL);
                    if (recent.length > PTT_TALK_WINDOW) recent.shift();
                    if (recent.filter(Boolean).length >= PTT_TALK_LOUD_TICKS) {
                        recent.length = 0;
                        setPttNotice(true);
                        window.clearTimeout(hideTimer);
                        hideTimer = window.setTimeout(() => setPttNotice(false), 4000);
                    }
                }, 100);
            })
            .catch(() => undefined);
        return () => {
            stopped = true;
            window.clearInterval(timer);
            window.clearTimeout(hideTimer);
            stream?.getTracks().forEach((track) => track.stop());
            void context?.close().catch(() => undefined);
        };
    }, [connectedForPtt, pttHeld, audioMuted, audioSettings.preferredAudioInputId]);

    // Choosing the key: the next key pressed (Escape cancels).
    const capturingPttKeyRef = useRef(false);
    capturingPttKeyRef.current = capturingPttKey;
    useEffect(() => {
        if (!capturingPttKey) return undefined;
        const onKeyDown = (event: KeyboardEvent): void => {
            event.preventDefault();
            event.stopPropagation();
            setCapturingPttKey(false);
            if (event.code === "Escape" || !/^[A-Za-z0-9]{1,32}$/.test(event.code)) return;
            onAudioSettingsChange({ ...audioSettings, pushToTalkKey: event.code });
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [capturingPttKey, audioSettings, onAudioSettingsChange]);

    const toggleAudioMute = async (): Promise<void> => {
        const nextAudioMuted = !audioMuted;
        setAudioMuted(nextAudioMuted);
        const currentRoomId = connectedRoomIdRef.current ?? matrixRoomId;
        if (voiceBackendRef.current !== "relay") {
            return;
        }
        void updateVoiceParticipantState(client, config, {
            matrixRoomId: currentRoomId,
            audioMuted: nextAudioMuted,
        }).catch(() => undefined);
    };

    const closeDesktopCaptureDialog = (selected: boolean): void => {
        setDesktopCaptureDialogOpen(false);
        setSubmittingDesktopCaptureSource(false);
        const resolver = desktopCaptureSelectionResolverRef.current;
        desktopCaptureSelectionResolverRef.current = null;
        resolver?.(selected);
    };

    const openDesktopCaptureSourceDialog = (sources: DesktopCaptureSource[]): Promise<boolean> => {
        if (desktopCaptureSelectionResolverRef.current) {
            desktopCaptureSelectionResolverRef.current(false);
            desktopCaptureSelectionResolverRef.current = null;
        }
        setDesktopCaptureSources(sources);
        setSelectedDesktopCaptureSourceId(sources[0]?.id ?? null);
        setDesktopCaptureDialogOpen(true);
        return new Promise((resolve) => {
            desktopCaptureSelectionResolverRef.current = resolve;
        });
    };

    const confirmDesktopCaptureSourceSelection = async (): Promise<void> => {
        const bridge = window.heorotDesktop;
        if (!selectedDesktopCaptureSourceId || !bridge?.setPreferredDisplayMediaSource) {
            closeDesktopCaptureDialog(false);
            return;
        }
        setSubmittingDesktopCaptureSource(true);
        try {
            await bridge.setPreferredDisplayMediaSource(selectedDesktopCaptureSourceId);
            setError(null);
            closeDesktopCaptureDialog(true);
        } catch (selectionError) {
            setSubmittingDesktopCaptureSource(false);
            setError(selectionError instanceof Error ? selectionError.message : "Unable to set stream source.");
        }
    };

    const prepareDesktopCaptureSourceSelection = async (): Promise<boolean> => {
        const bridge = window.heorotDesktop;
        if (!bridge?.getDesktopCapturerSources || !bridge?.setPreferredDisplayMediaSource) {
            return true;
        }

        // The picker opens at once ("Finding screens and windows..."): listing sources can take seconds (Linux), and
        // previews longer still, so both are filled in as they arrive.
        setDesktopCaptureListLoading(true);
        const chosen = openDesktopCaptureSourceDialog([]);
        const ourDialog = desktopCaptureSelectionResolverRef.current;
        try {
            const sources = await bridge.getDesktopCapturerSources({ previews: false });
            setDesktopCaptureListLoading(false);
            // Cancelled while we were looking.
            if (desktopCaptureSelectionResolverRef.current !== ourDialog) return await chosen;
            if (sources.length === 0) {
                closeDesktopCaptureDialog(false);
                setError("No stream source is available.");
                return false;
            }

            if (sources.length === 1) {
                await bridge.setPreferredDisplayMediaSource(sources[0].id);
                closeDesktopCaptureDialog(true);
                return true;
            }

            setDesktopCaptureSources(sources.map((source) => ({ ...source, name: source.name || source.id })));
            setSelectedDesktopCaptureSourceId(sources[0]?.id ?? null);
            if (sources.some((source) => !source.thumbnail)) {
                setDesktopCapturePreviewsLoading(true);
                void bridge
                    .getDesktopCapturerSources({ previews: true })
                    .then((withPreviews) => setDesktopCaptureSources((current) => mergeCapturePreviews(current, withPreviews)))
                    .catch(() => undefined)
                    .finally(() => setDesktopCapturePreviewsLoading(false));
            }
            return await chosen;
        } catch (captureSourceError) {
            setDesktopCaptureListLoading(false);
            if (desktopCaptureSelectionResolverRef.current === ourDialog) closeDesktopCaptureDialog(false);
            setError(captureSourceError instanceof Error ? captureSourceError.message : "Unable to prepare stream source selection.");
            return false;
        }
    };

    // Webcam: on/off for everyone in the call (simulcast, so people on slow links get a smaller version).
    const toggleCamera = async (): Promise<void> => {
        const room = roomRef.current;
        if (!room || cameraBusy) return;
        const enable = !cameraOn;
        setCameraBusy(true);
        try {
            const deviceId = audioSettings.preferredVideoInputId && audioSettings.preferredVideoInputId !== "default" ? audioSettings.preferredVideoInputId : undefined;
            await room.localParticipant.setCameraEnabled(
                enable,
                enable ? { deviceId, resolution: VideoPresets.h720.resolution } : undefined,
                enable ? { simulcast: true, videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360] } : undefined,
            );
            setCameraOn(enable);
            setScreenShareTrackRevision((current) => current + 1);
            syncParticipants();
            if (enable) void refreshDevices();
        } catch (cameraError) {
            const name = (cameraError as { name?: string }).name;
            setError(
                name === "NotAllowedError"
                    ? "Meadhall isn't allowed to use your camera. Allow it in your system's privacy settings, then try again."
                    : name === "NotFoundError" || name === "NotReadableError"
                      ? "No camera is available (it may be in use by another app)."
                      : `Camera: ${cameraError instanceof Error ? cameraError.message : "couldn't start"}`,
            );
        } finally {
            setCameraBusy(false);
        }
    };

    // Switching cameras in settings mid-call moves the video to the new one (only on a change:
    // switching restarts the camera, which would end the track just published).
    const appliedVideoInputRef = useRef(audioSettings.preferredVideoInputId);
    useEffect(() => {
        const id = audioSettings.preferredVideoInputId;
        if (appliedVideoInputRef.current === id) return;
        appliedVideoInputRef.current = id;
        const room = roomRef.current;
        if (!room || !cameraOn) return;
        void room
            .switchActiveDevice("videoinput", id && id !== "default" ? id : "default")
            .then(() => setScreenShareTrackRevision((current) => current + 1))
            .catch(() => undefined);
    }, [audioSettings.preferredVideoInputId, cameraOn]);

    const toggleScreenShare = async (): Promise<void> => {
        const room = roomRef.current;
        if (!room) {
            return;
        }
        const enableScreenShare = !localScreenSharing;
        try {
            if (enableScreenShare) {
                const hasSourceSelection = await prepareDesktopCaptureSourceSelection();
                if (!hasSourceSelection) {
                    return;
                }
                await room.localParticipant.setScreenShareEnabled(
                    true,
                    buildScreenShareCaptureOptions(streamSystemAudioEnabled, selectedScreenShareQualityProfile),
                    buildScreenSharePublishOptions(selectedScreenShareQualityProfile),
                );
            } else {
                await room.localParticipant.setScreenShareEnabled(false);
            }
            setError(null);
            setScreenShareTrackRevision((current) => current + 1);
            syncParticipants();
            refreshAudioDiagnostics(room);
        } catch (screenShareError) {
            if (enableScreenShare && streamSystemAudioEnabled && isUnsupportedScreenShareError(screenShareError)) {
                try {
                    await room.localParticipant.setScreenShareEnabled(
                        true,
                        buildScreenShareCaptureOptions(false, selectedScreenShareQualityProfile),
                        buildScreenSharePublishOptions(selectedScreenShareQualityProfile),
                    );
                    setError("Screen audio is not supported in this environment. Sharing video without audio.");
                    setScreenShareTrackRevision((current) => current + 1);
                    syncParticipants();
                    refreshAudioDiagnostics(room);
                    return;
                } catch (fallbackError) {
                    setError(fallbackError instanceof Error ? fallbackError.message : "Unable to toggle screen sharing.");
                    return;
                }
            }
            setError(screenShareError instanceof Error ? screenShareError.message : "Unable to toggle screen sharing.");
        }
    };

    const toggleStageFullscreen = async (): Promise<void> => {
        const stageElement = stageVideoWrapRef.current;
        if (!stageElement) {
            return;
        }

        const legacyRequestFullscreen = (stageElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void })
            .webkitRequestFullscreen;
        const legacyExitFullscreen = (document as Document & { webkitExitFullscreen?: () => Promise<void> | void })
            .webkitExitFullscreen;
        const requestFullscreen = stageElement.requestFullscreen?.bind(stageElement) ?? legacyRequestFullscreen?.bind(stageElement);
        const exitFullscreen = document.exitFullscreen?.bind(document) ?? legacyExitFullscreen?.bind(document);

        if (!requestFullscreen || !exitFullscreen) {
            setError("Fullscreen is not supported in this environment.");
            return;
        }

        try {
            if (document.fullscreenElement === stageElement) {
                await exitFullscreen();
            } else {
                await requestFullscreen();
            }
        } catch {
            setError("Unable to toggle fullscreen for screen share.");
        }
    };

    const connected = connectionState === ConnectionState.Connected;

    useEffect(() => {
        soundboardRef.current?.player.setVolume(audioSettings.soundboardVolume);
    }, [audioSettings.soundboardVolume]);

    joinVoiceRef.current = () => joinVoice();
    // After an unexpected drop: rejoin a few times with growing waits, then stop and say so.
    const scheduleReconnect = (roomId: string, why: string): void => {
        const state = reconnectRef.current;
        if (state.timer !== null) return;
        const delay = RECONNECT_DELAYS_MS[state.attempts];
        if (delay === undefined) {
            logCallEvent("Gave up rejoining", why);
            announceCallEnded(`The call dropped (${why}) and Meadhall couldn't get back in.`);
            reconnectRef.current = { attempts: 0, timer: null };
            setError(`Lost the call connection (${why}) and couldn't get back in. Join again when you're ready.`);
            return;
        }
        state.attempts += 1;
        setError(`Lost the call connection (${why}). Rejoining…`);
        state.timer = window.setTimeout(() => {
            state.timer = null;
            logCallEvent("Rejoining", `attempt ${state.attempts} for ${roomId}`);
            void joinVoiceRef.current();
        }, delay);
    };
    // A connection that holds for 30 seconds counts as recovered: later drops get the full set of retries again.
    useEffect(() => {
        if (connectionState !== ConnectionState.Connected) return undefined;
        logCallEvent("Connected", matrixRoomId);
        if (reconnectRef.current.attempts > 0) setError(null);
        const timer = window.setTimeout(() => {
            reconnectRef.current.attempts = 0;
        }, 30_000);
        return () => window.clearTimeout(timer);
    }, [connectionState, matrixRoomId]);
    useEffect(
        () => () => {
            if (reconnectRef.current.timer !== null) window.clearTimeout(reconnectRef.current.timer);
        },
        [],
    );
    // Sounds go out on their own track, so others can turn them down separately from your voice (and they play
    // even with your microphone muted).
    const playSoundboardSound = async (choice: SoundChoice): Promise<void> => {
        const room = roomRef.current;
        if (!room) return;
        // A few seconds between sounds, whichever button or shortcut asked (voice/soundboard/cooldown.ts).
        if (!soundCooldownRef.current.tryStart()) return;
        if (!soundboardRef.current) {
            soundboardRef.current = new SoundboardTrack(room);
            const localSid = room.localParticipant.sid;
            const monitor = voiceActivityRef.current;
            if (monitor && localSid) monitor.track(`${localSid}:soundboard`, soundboardRef.current.mediaStreamTrack);
        }
        const soundboard = soundboardRef.current;
        soundboard.player.setVolume(audioSettings.soundboardVolume);
        soundboard.player.setHearOwnSounds(!audioMuted);
        const buffer =
            choice.kind === "builtin"
                ? await renderBuiltinSound(choice.id, soundboard.player.context.sampleRate)
                : await decodeCustomSound(client, choice.sound, soundboard.player.context);
        await soundboard.play(buffer);
    };
    // Others in the call: whoever we can see on the call server, or in the Matrix call (people on another
    // homeserver's call server aren't visible to LiveKit here, and counting only those made calls with them
    // "alone" and end after 5 minutes).
    const othersInCall = Math.max(participants.filter((participant) => !participant.isLocal).length, rtcOtherMembers);
    const leaveVoiceRef = useRef(leaveVoice);
    leaveVoiceRef.current = leaveVoice;
    const aloneWatcherRef = useRef<AloneWatcher | null>(null);
    useEffect(() => {
        const watcher = createAloneWatcher(() => {
            logCallEvent("Left: alone in the call for 5 minutes");
            announceCallEnded("Nobody else was in it for 5 minutes.");
            void leaveVoiceRef.current().then(() => setError(ALONE_LEFT_MESSAGE));
        });
        aloneWatcherRef.current = watcher;
        return () => {
            watcher.dispose();
            aloneWatcherRef.current = null;
        };
    }, []);
    useEffect(() => {
        aloneWatcherRef.current?.update(connected, othersInCall);
    }, [connected, othersInCall]);
    // Voice channels created before call memberships were allowed: offer whoever can edit power levels a fix.
    const callAccessRoom = connected && voiceBackendRef.current === "matrixrtc" ? client.getRoom(matrixRoomId) : null;
    const showCallAccessFix =
        callAccessRoom !== null &&
        callAccessFixedRoomId !== matrixRoomId &&
        ownUserId !== undefined &&
        !canMembersJoinCalls(callAccessRoom) &&
        callAccessRoom.currentState.maySendStateEvent(EventType.RoomPowerLevels, ownUserId);

    const ownUser = ownUserId ? client.getUser(ownUserId) ?? undefined : undefined;
    const ownDisplayName = ownUser?.displayName ?? ownUserId ?? "You";
    const ownProfile = { userId: ownUserId, displayName: ownDisplayName, avatarMxc: ownUser?.avatarUrl };
    const activeScreenShareParticipant = screenShareParticipants.find(
        (participant) => participant.identity === activeScreenShareIdentity,
    );
    const hasScreenShareStreams = screenShareParticipants.length > 0;
    const micProcessingFlags = useMemo(() => {
        if (!micTrackSettingsSummary) {
            return [];
        }

        return micTrackSettingsSummary
            .split("|")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0)
            .map((entry) => {
                const separatorIndex = entry.indexOf(":");
                if (separatorIndex < 0) {
                    return { key: entry, label: entry, value: "n/a" };
                }
                const label = entry.slice(0, separatorIndex).trim();
                const value = entry.slice(separatorIndex + 1).trim().toLowerCase();
                return {
                    key: label || entry,
                    label: label || entry,
                    value: value || "n/a",
                };
            });
    }, [micTrackSettingsSummary]);
    const activeScreenShareDisplayName = activeScreenShareParticipant
        ? getParticipantDisplayInfo(
              matrixRoom,
              activeScreenShareParticipant.identity,
              activeScreenShareParticipant.matrixUserId,
              activeScreenShareParticipant.isLocal,
              ownProfile,
          ).displayName
        : null;

    useEffect(() => {
        if (typeof autoJoinNonce !== "number" || autoJoinNonce <= 0) {
            return;
        }
        if (lastAutoJoinNonceRef.current === autoJoinNonce) {
            return;
        }
        lastAutoJoinNonceRef.current = autoJoinNonce;
        void joinVoice();
    }, [autoJoinNonce]);

    useEffect(() => {
        if (!onLiveParticipantsChange) {
            return;
        }

        onLiveParticipantsChange({
            roomId: connectedRoomIdRef.current ?? matrixRoomId,
            participants: participants.map((participant) => ({
                identity: participant.identity,
                userId: participant.matrixUserId,
                isSpeaking: participant.isSpeaking,
                isScreenSharing: participant.isScreenSharing,
            })),
        });
    }, [matrixRoomId, onLiveParticipantsChange, participants]);

    useEffect(() => {
        if (!onControlsStateChange) {
            return;
        }

        onControlsStateChange({
            joining,
            connected: connectionState === ConnectionState.Connected,
            micMuted,
            audioMuted,
            cameraOn,
            screenSharing: localScreenSharing,
        });
    }, [audioMuted, cameraOn, connectionState, joining, localScreenSharing, micMuted, onControlsStateChange]);

    // "Streaming Now" snapshots for the channel list while you share (core/voice/streamPreview.ts).
    useEffect(() => {
        if (!localScreenSharing) return undefined;
        const post = (): void => {
            const track = (roomRef.current?.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track as { mediaStreamTrack?: MediaStreamTrack } | undefined)
                ?.mediaStreamTrack;
            if (track && track.readyState === "live") void postStreamPreview(client, matrixRoomId, track).catch(() => undefined);
        };
        const first = window.setTimeout(post, 2_000);
        const timer = window.setInterval(post, STREAM_PREVIEW_INTERVAL_MS);
        return () => {
            window.clearTimeout(first);
            window.clearInterval(timer);
        };
    }, [client, localScreenSharing, matrixRoomId]);

    useImperativeHandle(ref, () => ({
        join: joinVoice,
        leave: leaveVoice,
        toggleMute,
        toggleAudioMute,
        toggleCamera: () => toggleCamera(),
        toggleScreenShare: () => toggleScreenShare(),
        openSoundboard: () => setSoundboardOpen(true),
        openVoiceSettings: () => setSettingsOpen(true),
        playSound: async (key: string) => {
            const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
            if (kind === "builtin") {
                const sound = BUILTIN_SOUNDS.find((item) => item.id === id);
                if (sound) await playSoundboardSound({ kind: "builtin", id: sound.id, name: sound.name });
            } else if (kind === "custom") {
                const sound = loadCustomSounds(client).find((item) => item.id === id);
                if (sound) await playSoundboardSound({ kind: "custom", sound });
            }
        },
        setUserVolume: (userId: string, percent: number) => setParticipantVolumePercent(userId, percent),
        getUserVolume: (userId: string) => getParticipantVolumePercent(userId),
        focusScreenShare: (userId: string) => {
            const match = screenShareParticipants.find((participant) => participant.matrixUserId === userId || participant.identity.startsWith(`${userId}:`));
            if (match) {
                setActiveScreenShareIdentity(match.identity);
                setScreenShareGridView(false);
            } else {
                pendingStreamFocusRef.current = userId;
            }
        },
    }));

    return (
        <section className="voice-room-panel">
            {pttNotice ? (
                <div className="voice-room-ptt-notice" role="status" data-testid="ptt-notice">
                    Push to talk is on: hold <kbd>{formatPushToTalkKey(audioSettings.pushToTalkKey)}</kbd> to talk
                </div>
            ) : null}
            {/* Main scrollable content */}
            <div className="voice-room-content">
                {/* Screen share stage */}
                {connected && hasScreenShareStreams ? (
                    <div className="voice-room-stage">
                        <div className="voice-room-stage-header">
                            <h3>Screen share</h3>
                            <div className="voice-room-stage-header-actions">
                                <span className="voice-room-stage-status">
                                    {showScreenShareGrid
                                        ? `${screenShareParticipants.length} streams live`
                                        : activeScreenShareParticipant
                                        ? `${
                                              activeScreenShareParticipant.isLocal ||
                                              activeScreenShareParticipant.matrixUserId === ownUserId
                                                  ? "You"
                                                  : activeScreenShareDisplayName ?? activeScreenShareParticipant.identity
                                          } is live`
                                        : "No active stream"}
                                </span>
                                {hasScreenShareAudio && (
                                    <button
                                        type="button"
                                        className={`voice-room-stage-audio-button${screenShareAudioMuted ? " is-muted" : ""}`}
                                        onClick={toggleScreenShareAudio}
                                        title={screenShareAudioMuted ? "Enable screen audio" : "Mute screen audio"}
                                        aria-pressed={!screenShareAudioMuted}
                                    >
                                        {screenShareAudioMuted ? (
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                                                <line x1="23" y1="9" x2="17" y2="15"/>
                                                <line x1="17" y1="9" x2="23" y2="15"/>
                                            </svg>
                                        ) : (
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                                                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                                                <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
                                            </svg>
                                        )}
                                        {screenShareAudioMuted ? "Enable audio" : "Mute audio"}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="voice-room-stage-fullscreen-button"
                                    onClick={() => void toggleStageFullscreen()}
                                    disabled={!activeScreenShareParticipant}
                                >
                                    {stageFullscreen ? "Exit fullscreen" : "Fullscreen"}
                                </button>
                            </div>
                        </div>
                        <div
                            ref={stageVideoWrapRef}
                            className={`voice-room-stage-video-wrap${stageFullscreen ? " is-fullscreen" : ""}${showScreenShareGrid ? " is-grid" : ""}`}
                            style={showScreenShareGrid ? stageGridStyle(screenShareParticipants.length) : undefined}
                        >
                            {showScreenShareGrid ? (
                                <div className="voice-room-stage-grid">
                                    {screenShareParticipants.map((participant) => (
                                        <ScreenShareTile
                                            key={`screen-share-tile-${participant.identity}`}
                                            identity={participant.identity}
                                            label={
                                                participant.isLocal || participant.matrixUserId === ownUserId
                                                    ? "You"
                                                    : getParticipantDisplayInfo(
                                                          matrixRoom,
                                                          participant.identity,
                                                          participant.matrixUserId,
                                                          participant.isLocal,
                                                          ownProfile,
                                                      ).displayName
                                            }
                                            getPublication={getScreenShareVideoPublicationForIdentity}
                                            trackRevision={screenShareTrackRevision}
                                            onFocus={() => {
                                                setActiveScreenShareIdentity(participant.identity);
                                                setScreenShareGridView(false);
                                            }}
                                        />
                                    ))}
                                </div>
                            ) : activeScreenShareParticipant ? (
                                <video ref={screenShareVideoRef} className="voice-room-stage-video" autoPlay playsInline />
                            ) : (
                                <div className="voice-room-stage-empty">Preparing screen share...</div>
                            )}
                        </div>
                        {screenShareParticipants.length > 1 ? (
                            <div className="voice-room-stage-picker">
                                <button
                                    type="button"
                                    className={`voice-room-stage-picker-button${showScreenShareGrid ? " is-active" : ""}`}
                                    onClick={() => setScreenShareGridView(true)}
                                >
                                    Show all
                                </button>
                                {screenShareParticipants.map((participant) => {
                                    const info = getParticipantDisplayInfo(
                                        matrixRoom,
                                        participant.identity,
                                        participant.matrixUserId,
                                        participant.isLocal,
                                        ownProfile,
                                    );
                                    const isActive = !showScreenShareGrid && participant.identity === activeScreenShareIdentity;
                                    return (
                                        <button
                                            key={`screen-share-${participant.identity}`}
                                            type="button"
                                            className={`voice-room-stage-picker-button${isActive ? " is-active" : ""}`}
                                            onClick={() => {
                                                setActiveScreenShareIdentity(participant.identity);
                                                setScreenShareGridView(false);
                                            }}
                                        >
                                            {participant.isLocal || participant.matrixUserId === ownUserId
                                                ? "You"
                                                : info.displayName}
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}
                    </div>
                ) : null}

                {/* Participant tile grid */}
                {connected ? (
                    <>
                        {participants.some((participant) => participant.hasCamera) ? (
                            <div className="voice-room-camera-grid" style={stageGridStyle(participants.filter((participant) => participant.hasCamera).length)} data-testid="camera-grid">
                                {participants
                                    .filter((participant) => participant.hasCamera)
                                    .map((participant) => (
                                        <CameraTile
                                            key={`camera-${participant.identity}`}
                                            participant={participant.participant}
                                            label={getParticipantDisplayInfo(matrixRoom, participant.identity, participant.matrixUserId, participant.isLocal, ownProfile).displayName}
                                            isLocal={participant.isLocal}
                                            revision={screenShareTrackRevision}
                                        />
                                    ))}
                            </div>
                        ) : null}
                        <div className="voice-room-participants-toolbar">
                            <p className="voice-room-participants-toolbar-note">
                                Per-user volume is saved for this channel.
                            </p>
                            {hasCustomParticipantVolumes ? (
                                <button
                                    type="button"
                                    className="voice-room-participants-toolbar-reset"
                                    onClick={resetAllParticipantVolumes}
                                >
                                    Reset all volumes
                                </button>
                            ) : null}
                        </div>
                        <ul className="voice-room-participants-list">
                        {participants.map((p) => {
                            const info = getParticipantDisplayInfo(
                                matrixRoom,
                                p.identity,
                                p.matrixUserId,
                                p.isLocal,
                                ownProfile,
                            );
                            const isYou = p.isLocal || p.matrixUserId === ownUserId;
                            const avatarSources = info.avatarMxc
                                ? [thumbnailFromMxc(client, info.avatarMxc, 240, 240, "crop"), mediaFromMxc(client, info.avatarMxc)].filter(
                                      (url): url is string => Boolean(url),
                                  )
                                : [];
                            const participantVolumeKey = resolveVolumeParticipantKey(p.matrixUserId, p.identity);
                            const participantVolumePercent = getParticipantVolumePercent(participantVolumeKey);
                            return (
                                <li
                                    key={p.identity}
                                    data-testid="call-participant"
                                    data-identity={p.identity}
                                    className={`voice-room-participant${p.isSpeaking ? " is-speaking" : ""}${p.isScreenSharing ? " is-sharing" : ""}`}
                                >
                                    <div className="voice-room-participant-avatar-wrap">
                                        <Avatar
                                            className="voice-room-participant-avatar avatar"
                                            name={info.displayName}
                                            src={avatarSources[0] ?? null}
                                            sources={avatarSources}
                                            seed={info.userId}
                                            userId={info.userId}
                                        />
                                        <SpeakingCampfire
                                            client={client}
                                            userId={info.userId}
                                            active={p.isSpeaking}
                                            ringClassName="voice-room-speaking-indicator"
                                        />
                                    </div>
                                    <span className="voice-room-participant-name">{info.displayName}</span>
                                    {p.isScreenSharing ? (
                                        <span className="voice-room-participant-live">LIVE</span>
                                    ) : null}
                                    <span
                                        className={`voice-room-speaking-bars${p.isSpeaking ? " is-speaking" : ""}`}
                                        aria-hidden="true"
                                    >
                                        <span />
                                        <span />
                                        <span />
                                    </span>
                                    {!isYou ? (
                                        <label className="voice-room-participant-volume">
                                            <span className="voice-room-participant-volume-label">Volume</span>
                                            <input
                                                className="voice-room-participant-volume-slider"
                                                type="range"
                                                min={PARTICIPANT_VOLUME_MIN_PERCENT}
                                                max={PARTICIPANT_VOLUME_MAX_PERCENT}
                                                step={5}
                                                value={participantVolumePercent}
                                                onChange={(event) =>
                                                    setParticipantVolumePercent(participantVolumeKey, Number(event.target.value))
                                                }
                                            />
                                            {participantVolumePercent !== PARTICIPANT_VOLUME_DEFAULT_PERCENT ? (
                                                <button
                                                    type="button"
                                                    className="voice-room-participant-volume-reset"
                                                    onClick={() => resetParticipantVolume(participantVolumeKey)}
                                                >
                                                    Reset
                                                </button>
                                            ) : null}
                                            <span className="voice-room-participant-volume-value">{participantVolumePercent}%</span>
                                        </label>
                                    ) : null}
                                    {!isYou ? (
                                        <label className="voice-room-participant-volume">
                                            <span className="voice-room-participant-volume-label">Sounds</span>
                                            <input
                                                className="voice-room-participant-volume-slider"
                                                type="range"
                                                min={0}
                                                max={100}
                                                step={5}
                                                value={soundVolumeByUserKey[participantVolumeKey] ?? 100}
                                                aria-label={`${info.displayName}'s soundboard volume`}
                                                data-testid="participant-sounds-volume"
                                                onChange={(event) => setSoundVolume(participantVolumeKey, Number(event.target.value))}
                                            />
                                            <span className="voice-room-participant-volume-value">{soundVolumeByUserKey[participantVolumeKey] ?? 100}%</span>
                                        </label>
                                    ) : null}
                                </li>
                            );
                        })}
                        {(ringing ?? [])
                            .filter((person) => !participants.some((p) => p.matrixUserId === person.userId))
                            .map((person) => {
                                const member = matrixRoom?.getMember(person.userId);
                                const name = member?.name ?? person.userId;
                                const mxc = member?.getMxcAvatarUrl() ?? null;
                                return (
                                    <li key={`ringing-${person.userId}`} className={`voice-room-participant is-ringing is-${person.state}`} data-testid="call-ringing">
                                        <div className="voice-room-participant-avatar-wrap">
                                            <Avatar
                                                className="voice-room-participant-avatar avatar"
                                                name={name}
                                                src={mxc ? thumbnailFromMxc(client, mxc, 240, 240, "crop") : null}
                                                seed={person.userId}
                                                userId={person.userId}
                                            />
                                        </div>
                                        <span className="voice-room-participant-name">{name}</span>
                                        <span className="voice-room-ringing-label">
                                            {person.state === "ringing" ? "Ringing…" : person.state === "declined" ? "Declined" : "No answer"}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                    </>
                ) : (
                    <div className="voice-room-idle">
                        {joining ? (
                            <p className="voice-room-idle-hint">Connecting...</p>
                        ) : (
                            <p className="voice-room-idle-hint">You are not connected to this voice channel.</p>
                        )}
                    </div>
                )}

                {audioPlaybackBlocked && connected ? (
                    <div className="voice-room-audio-warning">
                        <p>Audio playback is blocked by browser policy.</p>
                        <button
                            type="button"
                            className="settings-button settings-button-secondary"
                            onClick={() => {
                                void roomRef.current
                                    ?.startAudio()
                                    .then(() => {
                                        setAudioPlaybackBlocked(false);
                                        tryPlayAttachedRemoteAudioElements();
                                    })
                                    .catch(() => undefined);
                            }}
                        >
                            Enable audio
                        </button>
                    </div>
                ) : null}

                {showCallAccessFix && callAccessRoom ? (
                    <div className="voice-room-audio-warning">
                        <p>Members can't join calls in this channel yet, so only moderators are in the call.</p>
                        <button
                            type="button"
                            className="settings-button settings-button-secondary"
                            disabled={callAccessFixPending}
                            onClick={() => {
                                setCallAccessFixPending(true);
                                void allowMembersToJoinCalls(client, callAccessRoom)
                                    .then(() => setCallAccessFixedRoomId(callAccessRoom.roomId))
                                    .catch((fixError: unknown) =>
                                        setError(fixError instanceof Error ? fixError.message : "Unable to update permissions."),
                                    )
                                    .finally(() => setCallAccessFixPending(false));
                            }}
                        >
                            Allow members to join calls
                        </button>
                    </div>
                ) : null}

                {error ? <p className="settings-inline-error">{error}</p> : null}
            </div>

            {/* Settings panel (collapsible) */}
            {connected && settingsOpen ? (
                <div className="voice-settings-panel">
                    {/* Its own close button: on phones the Settings button is in the "More" menu, not on the bar. */}
                    <div className="voice-settings-panel-header">
                        <h3>{t("Voice settings")}</h3>
                        <button type="button" className="voice-settings-close" onClick={() => setSettingsOpen(false)} aria-label="Close voice settings" data-testid="voice-settings-close">
                            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                                <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                            </svg>
                        </button>
                    </div>
                    <div className="voice-room-device-grid">
                        <label className="settings-field">
                            <span>Microphone</span>
                            <select
                                className="room-dialog-input"
                                value={audioSettings.preferredAudioInputId}
                                onChange={(event) =>
                                    onAudioSettingsChange({
                                        ...audioSettings,
                                        preferredAudioInputId: event.target.value,
                                    })
                                }
                            >
                                <option value="default">System default</option>
                                {audioInputs.map((device) => (
                                    <option key={device.deviceId} value={device.deviceId}>
                                        {formatDeviceLabel(device)}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="settings-field">
                            <span>Camera</span>
                            <select
                                className="room-dialog-input"
                                value={audioSettings.preferredVideoInputId}
                                aria-label="Camera"
                                onChange={(event) => onAudioSettingsChange({ ...audioSettings, preferredVideoInputId: event.target.value })}
                            >
                                <option value="default">System default</option>
                                {videoInputs.map((device) => (
                                    <option key={device.deviceId} value={device.deviceId}>
                                        {formatDeviceLabel(device)}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="settings-field">
                            <span>Speaker</span>
                            <select
                                className="room-dialog-input"
                                value={audioSettings.preferredAudioOutputId}
                                onChange={(event) =>
                                    onAudioSettingsChange({
                                        ...audioSettings,
                                        preferredAudioOutputId: event.target.value,
                                    })
                                }
                                disabled={!supportsAudioOutputSelection}
                            >
                                <option value="default">System default</option>
                                {audioOutputs.map((device) => (
                                    <option key={device.deviceId} value={device.deviceId}>
                                        {formatDeviceLabel(device)}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <details className="voice-call-log" data-testid="call-log">
                            <summary>This call&apos;s history (drops and rejoins)</summary>
                            <pre>{formatCallLog(readCallLog(currentCallLogId()).slice(-15)) || "Nothing yet."}</pre>
                            <p className="voice-call-log-note">Earlier calls are in Settings → Logs.</p>
                            <button
                                type="button"
                                className="settings-button settings-button-secondary"
                                onClick={() => void navigator.clipboard?.writeText(formatCallLog(readCallLog(currentCallLogId())))}
                            >
                                Copy for a bug report
                            </button>
                        </details>
                        <div className="voice-room-ptt-settings">
                            <label className="voice-room-ptt-toggle">
                                <input
                                    type="checkbox"
                                    checked={audioSettings.pushToTalk}
                                    data-testid="call-ptt-toggle"
                                    onChange={(event) => onAudioSettingsChange({ ...audioSettings, pushToTalk: event.target.checked })}
                                />
                                <span>Push to talk</span>
                            </label>
                            <button
                                type="button"
                                className="voice-room-ptt-key"
                                data-testid="call-ptt-key"
                                aria-label="Push to talk key"
                                onClick={() => setCapturingPttKey(true)}
                            >
                                {capturingPttKey ? "Press a key…" : <>Key: <kbd>{formatPushToTalkKey(audioSettings.pushToTalkKey)}</kbd></>}
                            </button>
                            {canPushToTalkEverywhere() ? (
                                <label className="voice-room-ptt-toggle">
                                    <input
                                        type="checkbox"
                                        checked={audioSettings.pushToTalkEverywhere}
                                        data-testid="call-ptt-everywhere"
                                        onChange={(event) => onAudioSettingsChange({ ...audioSettings, pushToTalkEverywhere: event.target.checked })}
                                    />
                                    <span>Also in other apps (games)</span>
                                </label>
                            ) : null}
                            <small className="voice-room-ptt-hint" data-testid="call-ptt-hint">
                                {!audioSettings.pushToTalk
                                    ? "When on, your mic only sends while you hold the key."
                                    : pttEverywhereProblem ??
                                      (canPushToTalkEverywhere() && audioSettings.pushToTalkEverywhere
                                          ? "Your mic only sends while you hold the key, in Meadhall or any other app."
                                          : "Your mic only sends while you hold the key (while Meadhall is focused).")}
                            </small>
                        </div>
                        <label className="settings-field">
                            <span>Other people&apos;s soundboards: {audioSettings.othersSoundboardVolume}%</span>
                            <input
                                type="range"
                                min={0}
                                max={100}
                                step={5}
                                value={audioSettings.othersSoundboardVolume}
                                aria-label="Other people's soundboards"
                                data-testid="call-others-soundboard-volume"
                                onChange={(event) =>
                                    onAudioSettingsChange({ ...audioSettings, othersSoundboardVolume: Number(event.target.value) })
                                }
                            />
                        </label>
                        <label className="settings-field">
                            <span>Your soundboard volume: {audioSettings.soundboardVolume}%</span>
                            <input
                                type="range"
                                min={0}
                                max={100}
                                step={5}
                                value={audioSettings.soundboardVolume}
                                aria-label="Soundboard volume"
                                data-testid="call-soundboard-volume"
                                onChange={(event) =>
                                    onAudioSettingsChange({ ...audioSettings, soundboardVolume: Number(event.target.value) })
                                }
                            />
                        </label>
                        <label className="settings-field">
                            <span>Voice changer</span>
                            <select
                                className="room-dialog-input"
                                value={audioSettings.voiceEffect}
                                onChange={(event) =>
                                    onAudioSettingsChange({
                                        ...audioSettings,
                                        voiceEffect: normalizeVoiceEffect(event.target.value),
                                    })
                                }
                                data-testid="call-voice-effect"
                            >
                                {VOICE_EFFECTS.map((effect) => (
                                    <option key={effect.id} value={effect.id}>
                                        {effect.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </div>
                    {!supportsAudioOutputSelection ? (
                        <p className="settings-inline-note">Speaker output switching is not supported in this browser.</p>
                    ) : null}
                    {/* Applied live: changing these never requires leaving the call. */}
                    <div className="voice-room-processing-toggles" role="group" aria-label="Microphone processing">
                        {(
                            [
                                ["noiseSuppressionEnabled", "Noise suppression"],
                                ["echoCancellationEnabled", "Echo cancellation"],
                                ["autoGainControlEnabled", "Automatic gain"],
                                ["voiceIsolationEnabled", "Voice isolation"],
                            ] as const
                        ).map(([key, label]) => (
                            <label key={key} className="settings-toggle">
                                <input
                                    type="checkbox"
                                    checked={audioSettings[key]}
                                    onChange={(event) => onAudioSettingsChange({ ...audioSettings, [key]: event.target.checked })}
                                />
                                {label}
                            </label>
                        ))}
                    </div>
                    <label className="settings-field voice-room-stream-profile-field">
                        <span>Stream quality</span>
                        <select
                            className="room-dialog-input"
                            value={screenShareQualityProfileId}
                            onChange={(event) => {
                                const nextValue = event.target.value;
                                if (!isScreenShareQualityProfileId(nextValue)) {
                                    return;
                                }
                                setScreenShareQualityProfileId(nextValue);
                            }}
                        >
                            {SCREEN_SHARE_QUALITY_PROFILES.map((profile) => (
                                <option key={profile.id} value={profile.id}>
                                    {profile.label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="voice-room-stream-audio-toggle">
                        <input
                            type="checkbox"
                            checked={streamSystemAudioEnabled}
                            onChange={(event) => {
                                const enabled = event.target.checked;
                                setStreamSystemAudioEnabled(enabled);
                                saveStreamSystemAudioPreference(enabled);
                            }}
                        />
                        <span>Include system audio in stream</span>
                    </label>
                    {!streamSystemAudioEnabled ? (
                        <p className="settings-inline-note">
                            Recommended for voice channels: prevents OS-wide mute behavior and voice bleed into the stream.
                        </p>
                    ) : null}
                    {streamSystemAudioEnabled && typeof window !== "undefined" && window.heorotDesktop?.platform === "win32" ? (
                        <p className="settings-inline-note">
                            Windows may still alter local playback behavior for full-screen audio capture.
                        </p>
                    ) : null}
                    {localScreenSharing ? (
                        <p className="settings-inline-note">Quality changes apply after restarting stream.</p>
                    ) : null}
                    <details className="voice-room-diagnostics">
                        <summary className="voice-room-diagnostics-summary">
                            <span className="voice-room-diagnostics-title">Voice diagnostics</span>
                            <span className={`voice-room-diag-chip ${localAudioPublished ? "is-good" : "is-bad"}`}>
                                Mic {localAudioPublished ? "published" : "missing"}
                            </span>
                            <span className={`voice-room-diag-chip ${remoteAudioSubscribedCount > 0 ? "is-good" : "is-neutral"}`}>
                                Remote subs {remoteAudioSubscribedCount}
                            </span>
                        </summary>
                        <div className="voice-room-diagnostics-body">
                            {micProcessingFlags.length > 0 ? (
                                <div className="voice-room-diag-chip-row">
                                    {micProcessingFlags.map((flag) => (
                                        <span
                                            key={flag.key}
                                            className={`voice-room-diag-chip ${
                                                flag.value === "on" ? "is-good" : flag.value === "off" ? "is-bad" : "is-neutral"
                                            }`}
                                        >
                                            {flag.label}: {flag.value}
                                        </span>
                                    ))}
                                </div>
                            ) : (
                                <p className="settings-inline-note">No mic processing metadata.</p>
                            )}
                        </div>
                    </details>
                </div>
            ) : null}

            {/* Controls bar */}
            {connected ? (
                <div className="voice-controls-bar">
                    {/* Mute mic */}
                    <button
                        type="button"
                        className={`voice-ctrl-btn${micMuted ? " is-muted" : ""}`}
                        onClick={() => void toggleMute()}
                        title={micMuted ? "Unmute microphone" : "Mute microphone"}
                        aria-pressed={!micMuted}
                    >
                        {micMuted ? (
                            <img src={micMutedIcon} className="voice-ctrl-icon" alt="" aria-hidden="true" />
                        ) : (
                            <svg className="voice-ctrl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                                <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
                                    d="M12 2a4 4 0 0 0-4 4v6a4 4 0 0 0 8 0V6a4 4 0 0 0-4-4ZM4 11a8 8 0 0 0 16 0M12 19v3m0 0h3m-3 0H9" />
                            </svg>
                        )}
                        <span className="voice-ctrl-label">
                            {audioSettings.pushToTalk && micMuted ? `PTT ${formatPushToTalkKey(audioSettings.pushToTalkKey)}` : micMuted ? t("Unmute") : t("Mute")}
                        </span>
                    </button>

                    {/* Camera */}
                    <button
                        type="button"
                        className={`voice-ctrl-btn${cameraOn ? " is-active" : ""}`}
                        onClick={() => (cameraOn ? void toggleCamera() : setCameraPreviewOpen(true))}
                        title={cameraOn ? "Turn camera off" : "Turn camera on"}
                        aria-pressed={cameraOn}
                        disabled={cameraBusy}
                        data-testid="camera-toggle"
                    >
                        <span className="voice-ctrl-icon"><PixelIcon name="camera" slashed={!cameraOn} size={20} /></span>
                        <span className="voice-ctrl-label">{cameraOn ? t("Camera off") : t("Camera")}</span>
                    </button>
                    <CameraPreviewDialog
                        open={cameraPreviewOpen}
                        deviceId={audioSettings.preferredVideoInputId}
                        cameras={videoInputs}
                        onDeviceChange={(id) => onAudioSettingsChange({ ...audioSettings, preferredVideoInputId: id })}
                        onClose={() => setCameraPreviewOpen(false)}
                        onConfirm={() => {
                            setCameraPreviewOpen(false);
                            // Let the preview give the camera back first (some cameras open only once at a time).
                            window.setTimeout(() => void toggleCamera(), 50);
                        }}
                    />

                    {/* Screen share (computers only: phones can't share their screen from the app) */}
                    {canShareScreen ? (
                    <button
                        type="button"
                        className={`voice-ctrl-btn${localScreenSharing ? " is-active" : ""}`}
                        onClick={() => void toggleScreenShare()}
                        title={localScreenSharing ? "Stop screen share" : "Share screen"}
                        aria-pressed={localScreenSharing}
                    >
                        <svg className="voice-ctrl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                            {localScreenSharing ? (
                                <path fill="currentColor"
                                    d="M4 5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H4Zm0 2h16v9H4V7Zm4 11v2H6a1 1 0 1 0 0 2h12a1 1 0 1 0 0-2h-2v-2H8Z" />
                            ) : (
                                <path fill="currentColor"
                                    d="M4 5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h6v2H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-2v-2h6a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H4Zm0 2h16v9H4V7Zm8.7 2.3a1 1 0 0 0-1.4 1.4l.6.6H8a1 1 0 1 0 0 2h3.9l-.6.6a1 1 0 1 0 1.4 1.4l2.3-2.3a1 1 0 0 0 0-1.4l-2.3-2.3Z" />
                            )}
                        </svg>
                        <span className="voice-ctrl-label">{localScreenSharing ? t("Stop") : t("Share")}</span>
                    </button>
                    ) : null}

                    {/* Soundboard */}
                    <div className="voice-soundboard-anchor">
                        <button
                            type="button"
                            className={`voice-ctrl-btn voice-ctrl-wide-only${soundboardOpen ? " is-active" : ""}`}
                            onClick={() => setSoundboardOpen((open) => !open)}
                            title="Soundboard"
                            aria-pressed={soundboardOpen}
                            data-soundboard-toggle
                            data-testid="soundboard-toggle"
                        >
                            <span className="voice-ctrl-icon"><PixelIcon name="soundboard" size={20} /></span>
                            <span className="voice-ctrl-label">{t("Sounds")}</span>
                        </button>
                        {soundboardOpen ? (
                            <SoundboardPanel
                                key={soundboardVersion}
                                client={client}
                                onPlay={playSoundboardSound}
                                cooldown={soundCooldownRef.current}
                                onClose={() => setSoundboardOpen(false)}
                                volume={audioSettings.soundboardVolume}
                                onVolumeChange={(soundboardVolume) => onAudioSettingsChange({ ...audioSettings, soundboardVolume })}
                                onShareSound={sharingEnabled ? setSharingSound : undefined}
                                hint={soundboardNotice ?? undefined}
                                footer={
                                    sharingEnabled ? (
                                        <label className="soundboard-import">
                                            <span>Import a .meadhall sound</span>
                                            <input
                                                type="file"
                                                accept=".meadhall,application/x-meadhall"
                                                data-testid="call-meadhall-import"
                                                onChange={(event) => {
                                                    const file = event.target.files?.[0];
                                                    event.currentTarget.value = "";
                                                    if (!file) return;
                                                    void readMeadhallFile(file)
                                                        .then(async (item) => {
                                                            if (item.kind !== "sound") throw new Error("That's a style profile: import it in Settings → Appearance.");
                                                            await adoptSharedSound(client, item);
                                                            setSoundboardVersion((value) => value + 1);
                                                            setSoundboardNotice(`Added "${item.name}" to your soundboard.`);
                                                        })
                                                        .catch((importError: unknown) => setSoundboardNotice(importError instanceof Error ? importError.message : "Couldn't import that file."));
                                                }}
                                            />
                                        </label>
                                    ) : null
                                }
                            />
                        ) : null}
                    </div>

                    {/* Deafen */}
                    <button
                        type="button"
                        className={`voice-ctrl-btn voice-ctrl-wide-only${audioMuted ? " is-muted" : ""}`}
                        onClick={() => void toggleAudioMute()}
                        title={audioMuted ? "Undeafen" : "Deafen"}
                        aria-pressed={audioMuted}
                    >
                        {audioMuted ? (
                            <img src={volumeMutedIcon} className="voice-ctrl-icon" alt="" aria-hidden="true" />
                        ) : (
                            <svg className="voice-ctrl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                                <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
                                    d="M11.553 3.064A.75.75 0 0 1 12 3.75v16.5a.75.75 0 0 1-1.255.555L5.46 16H2.75A1.75 1.75 0 0 1 1 14.25v-4.5C1 8.784 1.784 8 2.75 8H5.46l5.285-4.805a.75.75 0 0 1 .808-.13ZM18.5 12a6.5 6.5 0 0 0-1.905-4.628 1 1 0 0 0-1.395 1.437A4.5 4.5 0 0 1 16.5 12a4.5 4.5 0 0 1-1.3 3.192 1 1 0 1 0 1.395 1.436A6.5 6.5 0 0 0 18.5 12Z" />
                            </svg>
                        )}
                        <span className="voice-ctrl-label">{audioMuted ? t("Undeafen") : t("Deafen")}</span>
                    </button>

                    {/* Settings */}
                    <button
                        type="button"
                        className={`voice-ctrl-btn voice-ctrl-wide-only${settingsOpen ? " is-active" : ""}`}
                        onClick={() => setSettingsOpen((prev) => !prev)}
                        title="Voice settings"
                        aria-pressed={settingsOpen}
                    >
                        <svg className="voice-ctrl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                            <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
                                d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 0 1 0 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 0 1 0-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
                        </svg>
                        <span className="voice-ctrl-label">{t("Settings")}</span>
                    </button>

                    {/* Phones: Sounds, Deafen and Settings in one "More" menu, so the bar fits (Mute, Camera, More, Leave). */}
                    {isPhone ? (
                        <button
                            type="button"
                            className={`voice-ctrl-btn${callMoreMenu || audioMuted ? " is-active" : ""}`}
                            onClick={(event) => {
                                const box = event.currentTarget.getBoundingClientRect();
                                setCallMoreMenu((open) => (open ? null : { x: box.left, y: box.top - 8 }));
                            }}
                            title="More call options"
                            aria-haspopup="menu"
                            aria-expanded={Boolean(callMoreMenu)}
                            data-testid="call-more"
                        >
                            <span className="voice-ctrl-icon voice-ctrl-more-icon" aria-hidden="true">
                                ···
                            </span>
                            <span className="voice-ctrl-label">{audioMuted ? t("Deafened") : t("More")}</span>
                        </button>
                    ) : null}
                    {callMoreMenu ? (
                        <ContextMenu
                            x={callMoreMenu.x}
                            y={callMoreMenu.y}
                            label="Call options"
                            onClose={() => setCallMoreMenu(null)}
                            items={[
                                { label: "Sounds", testId: "call-more-sounds", onSelect: () => setSoundboardOpen(true) },
                                { label: audioMuted ? "Undeafen" : "Deafen", testId: "call-more-deafen", onSelect: () => void toggleAudioMute() },
                                { label: settingsOpen ? "Hide voice settings" : "Voice settings", testId: "call-more-settings", onSelect: () => setSettingsOpen((open) => !open) },
                            ]}
                        />
                    ) : null}

                    {/* Leave */}
                    <button
                        type="button"
                        className="voice-ctrl-btn voice-ctrl-leave"
                        onClick={() => void leaveVoice()}
                        title="Leave voice channel"
                    >
                        <svg className="voice-ctrl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                            <path fill="currentColor"
                                d="M10.68 5.146a1 1 0 0 1 .096 1.412L8.374 9H15.5a6.5 6.5 0 0 1 0 13H12a1 1 0 1 1 0-2h3.5a4.5 4.5 0 0 0 0-9H8.374l2.402 2.442a1 1 0 0 1-1.428 1.402l-4.1-4.167a1 1 0 0 1 .019-1.423l4.1-3.833a1 1 0 0 1 1.313.725Z" />
                        </svg>
                        <span className="voice-ctrl-label">{t("Leave")}</span>
                    </button>
                </div>
            ) : null}

            <div ref={audioSinkRef} aria-hidden="true" style={{ display: "none" }} />

            {sharingSound ? (
                <ShareDialog
                    client={client}
                    title={`Share "${sharingSound.name}"`}
                    prepare={() => soundToShare(client, sharingSound)}
                    onExport={async () => downloadMeadhallFile(await soundToShare(client, sharingSound))}
                    onClose={() => setSharingSound(null)}
                    onToast={(toast) => setSoundboardNotice(toast.message)}
                />
            ) : null}

            <RoomDialog
                open={desktopCaptureDialogOpen}
                title="Choose stream source"
                onClose={() => closeDesktopCaptureDialog(false)}
                footer={
                    <>
                        <button
                            type="button"
                            className="room-dialog-button room-dialog-button-secondary"
                            onClick={() => closeDesktopCaptureDialog(false)}
                            disabled={submittingDesktopCaptureSource}
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            className="room-dialog-button room-dialog-button-primary"
                            onClick={() => void confirmDesktopCaptureSourceSelection()}
                            disabled={!selectedDesktopCaptureSourceId || submittingDesktopCaptureSource}
                        >
                            {submittingDesktopCaptureSource ? "Starting..." : "Stream this"}
                        </button>
                    </>
                }
            >
                <ScreenSharePicker
                    sources={desktopCaptureSources}
                    previewsLoading={desktopCapturePreviewsLoading}
                    listLoading={desktopCaptureListLoading}
                    selectedId={selectedDesktopCaptureSourceId}
                    onSelect={setSelectedDesktopCaptureSourceId}
                    onConfirm={() => void confirmDesktopCaptureSourceSelection()}
                />
            </RoomDialog>
        </section>
    );
});

VoiceRoom.displayName = "VoiceRoom";


