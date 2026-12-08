// SPDX-License-Identifier: AGPL-3.0-only
// Soundboard cooldown, like Discord's: after you play a sound in a call, the next one can start a few seconds later.
// Every way of playing a sound in a call (the panel, the voice dock, the overlay, shortcuts) goes through one
// VoiceRoom function that checks this, so nothing can spam the call.
import { useEffect, useState } from "react";

export const SOUNDBOARD_COOLDOWN_MS = 3_000;

export class SoundCooldown {
    private until = 0;
    private readonly listeners = new Set<() => void>();

    public constructor(private readonly lengthMs = SOUNDBOARD_COOLDOWN_MS) {}

    /** Milliseconds until the next sound may play (0 = now). */
    public remaining(now = Date.now()): number {
        return Math.max(0, this.until - now);
    }

    /** Starts the cooldown if it isn't running. Returns false (and changes nothing) while it is. */
    public tryStart(now = Date.now()): boolean {
        if (this.remaining(now) > 0) return false;
        this.until = now + this.lengthMs;
        for (const listener of this.listeners) listener();
        return true;
    }

    public subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
}

/** Seconds left (rounded up) for a countdown in the UI; 0 when sounds can play. */
export function useCooldownSeconds(cooldown: SoundCooldown | undefined): number {
    const read = (): number => (cooldown ? Math.ceil(cooldown.remaining() / 1000) : 0);
    const [seconds, setSeconds] = useState(read);
    useEffect(() => {
        if (!cooldown) return undefined;
        let timer: number | undefined;
        const tick = (): void => {
            const next = read();
            setSeconds(next);
            window.clearTimeout(timer);
            if (next > 0) timer = window.setTimeout(tick, Math.min(250, cooldown.remaining()));
        };
        tick();
        const unsubscribe = cooldown.subscribe(tick);
        return () => {
            unsubscribe();
            window.clearTimeout(timer);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cooldown]);
    return seconds;
}
