export interface HeorotDesktopMediaAuthState {
    accessToken?: string;
    homeserverUrl?: string;
    versions?: string[];
}

export interface HeorotDesktopCaptureSource {
    id: string;
    name: string;
    // Older desktop apps send only id and name.
    kind?: "screen" | "window";
    thumbnail?: string | null;
    icon?: string | null;
}

// Mirrors DesktopUpdateStatus in apps/desktop/electron/updater.ts.
export type HeorotDesktopUpdateStatus =
    | { state: "idle" }
    | { state: "checking" }
    | { state: "up-to-date"; currentVersion: string }
    | { state: "available"; version: string }
    | { state: "downloading"; version: string; percent: number }
    | { state: "downloaded"; version: string }
    | { state: "error"; message: string };

export interface HeorotDesktopBridge {
    openExternal?: (url: string) => Promise<void>;
    setMediaAuthState?: (state: HeorotDesktopMediaAuthState) => Promise<void>;
    clearMediaAuthState?: () => Promise<void>;
    setCloseOnWindowCloseMinimize?: (enabled: boolean) => Promise<void>;
    showWindow?: () => Promise<void>;
    getSystemIdleSeconds?: () => Promise<number>;
    getActivity?: () => Promise<{ name: string; appId: string; source: "steam" } | null>;
    // Desktop 0.4.0+: Steam, Rich Presence apps, recognised games and Linux media, each only when asked for.
    getActivities?: (options: { steam: boolean; richPresence: boolean; games: boolean; media: boolean }) => Promise<
        Array<{ source: "rpc" | "steam" | "game" | "media"; kind: "playing" | "listening" | "watching" | "competing"; name: string; details?: string; state?: string; appId?: string; startedAt?: number }>
    >;
    // Starts/stops the local Discord Rich Presence server.
    setRichPresence?: (enabled: boolean) => Promise<void>;
    setUnreadBadge?: (badge: { count: number; icon: string | null }) => Promise<void>;
    setTrayState?: (state: { muted: boolean; deafened: boolean; status: string }) => Promise<void>;
    onTrayAction?: (listener: (action: { type: string; status?: string }) => void) => () => void;
    showNotification?: (payload: { title: string; body: string; roomId?: string; urgent?: boolean }) => Promise<boolean>;
    // Closes a conversation's notifications (all of them without a room). Desktop 0.4.0+.
    clearNotifications?: (roomId?: string) => Promise<void>;
    onNotificationClicked?: (listener: (roomId: string) => void) => () => void;
    takePendingLink?: () => Promise<string | null>;
    onOpenLink?: (listener: (link: string) => void) => () => void;
    setTitleBarColors?: (colors: { color: string; symbolColor: string }) => Promise<void>;
    quitApp?: () => Promise<void>;
    // The game overlay (Shift+`, apps/desktop/electron/overlay.ts).
    setOverlayState?: (state: unknown) => Promise<void>;
    getOverlayState?: () => Promise<unknown>;
    onOverlayState?: (listener: (state: unknown) => void) => () => void;
    overlayCommand?: (command: unknown) => Promise<void>;
    onOverlayCommand?: (listener: (command: unknown) => void) => () => void;
    // Push to talk while another app is focused (apps/desktop/electron/globalPushToTalk.ts).
    setGlobalPushToTalk?: (code: string | null) => Promise<{ ok: true } | { ok: false; reason: string }>;
    onGlobalPushToTalk?: (listener: (held: boolean) => void) => () => void;
    closeOverlay?: () => Promise<void>;
    setOverlayPinned?: (pinned: boolean) => Promise<void>;
    toggleOverlay?: () => Promise<void>;
    getOverlayShortcut?: () => Promise<string | null>;
    getOverlayMode?: () => Promise<string>;
    onOverlayMode?: (listener: (mode: string) => void) => () => void;
    // previews: false returns at once without thumbnails (desktop 0.3.4+; older apps ignore it and include them).
    getDesktopCapturerSources?: (options?: { previews?: boolean }) => Promise<HeorotDesktopCaptureSource[]>;
    setPreferredDisplayMediaSource?: (sourceId: string) => Promise<void>;
    getStartAtLogin?: () => Promise<boolean>;
    setStartAtLogin?: (enabled: boolean) => Promise<boolean>;
    getUpdateStatus?: () => Promise<HeorotDesktopUpdateStatus | null>;
    onUpdateStatus?: (listener: (status: HeorotDesktopUpdateStatus) => void) => () => void;
    // Downloads the available update if needed, then installs it and restarts.
    installUpdate?: () => Promise<void>;
    installVersion?: (version: string) => Promise<{ ok: boolean; message?: string }>;
    checkForUpdates?: () => Promise<HeorotDesktopUpdateStatus | null>;
    getAppVersion?: () => Promise<string>;
    platform?: string;
    versions?: {
        electron?: string;
        chrome?: string;
        node?: string;
    };
}

declare global {
    interface Window {
        heorotDesktop?: HeorotDesktopBridge;
    }
}
