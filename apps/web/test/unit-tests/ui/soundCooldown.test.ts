// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from "vitest";

import { SOUNDBOARD_COOLDOWN_MS, SoundCooldown } from "../../../src/ui/voice/soundboard/cooldown";

describe("soundboard cooldown", () => {
    it("lets one sound start, then refuses others until the cooldown ends", () => {
        const cooldown = new SoundCooldown();
        expect(cooldown.tryStart(1_000)).toBe(true);
        expect(cooldown.remaining(1_000)).toBe(SOUNDBOARD_COOLDOWN_MS);
        expect(cooldown.tryStart(2_000)).toBe(false);
        // A refused sound doesn't extend the wait.
        expect(cooldown.remaining(2_000)).toBe(SOUNDBOARD_COOLDOWN_MS - 1_000);
        expect(cooldown.tryStart(1_000 + SOUNDBOARD_COOLDOWN_MS)).toBe(true);
    });

    it("tells listeners when a cooldown starts", () => {
        const cooldown = new SoundCooldown(500);
        const listener = vi.fn();
        const unsubscribe = cooldown.subscribe(listener);
        cooldown.tryStart(0);
        cooldown.tryStart(100);
        expect(listener).toHaveBeenCalledOnce();
        unsubscribe();
        cooldown.tryStart(600);
        expect(listener).toHaveBeenCalledOnce();
    });
});
