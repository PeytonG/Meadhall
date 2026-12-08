// SPDX-License-Identifier: AGPL-3.0-only
// Push to talk while Meadhall isn't the focused window (a game, a browser). Electron's globalShortcut only reports
// presses and swallows the key, so this uses libuiohook (uiohook-napi, prebuilt N-API binaries) to see the key go down
// and up without taking it from the other app.
//
// Privacy: the hook runs only while the app asks for it (in a call, push to talk on, "Works in other apps" on), and
// only the one chosen key is passed on; every other key is dropped right here and never reaches the web app.
// Limits: Wayland sessions don't let apps watch keys (X11 and XWayland apps only); macOS asks for Accessibility
// permission (Input Monitoring) the first time.

type Hook = {
    on(event: "keydown" | "keyup", listener: (event: { keycode: number }) => void): unknown;
    removeAllListeners(event?: string): unknown;
    start(): void;
    stop(): void;
};

// KeyboardEvent.code (what the call settings store) → libuiohook key code. Only keys the code map can name work.
export function uiohookKeycode(code: string, keys: Readonly<Record<string, number>>): number | null {
    const aliases: Record<string, string> = {
        ShiftLeft: "Shift",
        ControlLeft: "Ctrl",
        ControlRight: "CtrlRight",
        AltLeft: "Alt",
        MetaLeft: "Meta",
        OSLeft: "Meta",
        OSRight: "MetaRight",
    };
    const name = aliases[code] ?? code.replace(/^Key([A-Z])$/, "$1").replace(/^Digit([0-9])$/, "$1");
    const keycode = keys[name];
    return typeof keycode === "number" ? keycode : null;
}

let hook: Hook | null = null;
let running = false;
let held = false;

export type GlobalPushToTalkResult = { ok: true } | { ok: false; reason: string };

// `code` null stops the hook. `send(true/false)` is called when the chosen key goes down/up anywhere.
export async function setGlobalPushToTalk(code: string | null, send: (held: boolean) => void): Promise<GlobalPushToTalkResult> {
    stopHook();
    if (code === null) return { ok: true };
    if (process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland") {
        return { ok: false, reason: "Wayland doesn't let apps see keys pressed in other apps. Push to talk works while Meadhall is focused." };
    }
    let keys: Readonly<Record<string, number>>;
    try {
        const module = (await import("uiohook-napi")) as unknown as { uIOhook: Hook; UiohookKey: Record<string, number> };
        hook = module.uIOhook;
        keys = module.UiohookKey;
    } catch (error) {
        console.warn("[push to talk] key listener couldn't load", error);
        return { ok: false, reason: "Meadhall couldn't watch keys in other apps on this computer. Push to talk works while Meadhall is focused." };
    }
    const keycode = uiohookKeycode(code, keys);
    if (keycode === null) return { ok: false, reason: "That key can't be watched outside Meadhall. Choose another key." };
    hook.on("keydown", (event) => {
        if (event.keycode !== keycode || held) return;
        held = true;
        send(true);
    });
    hook.on("keyup", (event) => {
        if (event.keycode !== keycode || !held) return;
        held = false;
        send(false);
    });
    try {
        hook.start();
        running = true;
        return { ok: true };
    } catch (error) {
        stopHook();
        console.warn("[push to talk] key listener couldn't start", error);
        return {
            ok: false,
            reason:
                process.platform === "darwin"
                    ? "Allow Meadhall in System Settings → Privacy & Security → Input Monitoring, then turn this on again."
                    : "Meadhall couldn't watch keys in other apps on this computer. Push to talk works while Meadhall is focused.",
        };
    }
}

export function stopHook(): void {
    held = false;
    if (!hook) return;
    hook.removeAllListeners("keydown");
    hook.removeAllListeners("keyup");
    if (running) {
        try {
            hook.stop();
        } catch {
            // Already stopped.
        }
    }
    running = false;
}
