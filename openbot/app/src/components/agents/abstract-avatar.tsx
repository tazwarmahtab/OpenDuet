import { useState } from "react";
import tazAvatar from "@/assets/taz-avatar.webp";
import { MicOrb } from "@/components/duet/mic-orb";
import type { OrbColour } from "@/components/duet/mic-orb-draw";
import { isTenantBot } from "@/lib/agents/primary-bot";

/**
 * The tenant Bot's photorealistic avatar (local trial, 2026-12-11): Taz in the navy dragon
 * souvenir jacket, square head/upper-body crop of the full-body image in
 * `src/assets/taz-avatar-full.webp`. Revert by drawing the Ocean mic orb for the tenant Bot
 * again in `AbstractAvatar` and `ChannelAvatar`'s `Face`.
 */
export function PhotorealAvatar({ size }: { size: number }) {
  const [failed, setFailed] = useState(false);
  // A failed asset falls back to the orb, never a broken-image disc (C-D8).
  if (failed) return <MicOrb size={size} still />;
  return (
    <img
      alt=""
      className="shrink-0 rounded-full object-cover"
      height={size}
      onError={() => setFailed(true)}
      src={tazAvatar}
      width={size}
    />
  );
}

/** The orb's colours another Bot can wear: every one but Ocean, which no Bot wears while the tenant's own Bot has its photo. */
const OTHER_COLOURS: readonly OrbColour[] = ["ember", "lime", "graphite"];

/**
 * The same colour for the same Bot, every time and everywhere it is drawn.
 *
 * FNV-1a rather than a running `* 31`: short ids that differ only near their end, `your-agent` and
 * `support-desk`, all landed on one colour with the simpler hash, and a roster of Bots in one colour
 * says nothing about which is which.
 */
export function orbColourFor(id: string): OrbColour {
  let hash = 0x811c9dc5;
  for (const char of id) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return OTHER_COLOURS[hash % OTHER_COLOURS.length] ?? "ember";
}

/**
 * A Bot's face: the tenant's own Bot wears its photorealistic avatar; every other Bot wears the
 * mic orb, still, its glow left unclipped, in one of the orb's colours picked from its id, so a
 * roster reads as one family. It used to be an abstract gradient disc, which on the onboarding
 * roster sat beside the tenant Bot's orb as something from another product.
 */
export function AbstractAvatar({
  id,
  name,
  size = 40,
}: {
  /** The Bot's id: whether this is the tenant's own Bot, and which colour any other Bot wears. */
  id: string;
  name: string;
  /**
   * Kept for callers. The colour follows `id` instead, so a Bot is the same colour here as in the
   * conversation list (`ChannelAvatar`), which only has its id.
   */
  seed?: string;
  size?: number;
}) {
  const own = isTenantBot(id);
  return (
    <span
      role="img"
      aria-label={name}
      className="inline-flex shrink-0"
      style={{ height: size, width: size }}
    >
      {/* The drawing carries its own role; hidden so the coworker is announced once, by name. */}
      <span aria-hidden="true" className="contents">
        {own ? (
          <PhotorealAvatar size={size} />
        ) : (
          <MicOrb colour={orbColourFor(id)} size={size} still />
        )}
      </span>
    </span>
  );
}
