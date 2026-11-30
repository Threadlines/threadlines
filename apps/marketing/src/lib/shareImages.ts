import { type Agent, AGENTS } from "./agents";
import { SHARE_IMAGE_VERSION, SITE_SOCIAL_IMAGE } from "./site";

/**
 * The share images: the picture a link to the site shows on X, Slack,
 * iMessage and Discord. One main card for every page, and one per agent page
 * in that agent's thread color. Each is a 1200x630 artboard (src/share/,
 * served by `astro dev` only) rendered at 2x to a PNG in public/ by
 * `vp run marketing:share-images`.
 */
export interface ShareCard {
  /** The artboard's name: "main", or an agent's slug. */
  readonly id: string;
  /** Where the PNG lives under public/, and so its path on the site. */
  readonly file: string;
  readonly headline: string;
  readonly line: string;
  readonly alt: string;
  /** The agent whose thread the card brings forward; null for the main card. */
  readonly agent: Agent | null;
}

/** The PNG's size: a 1200x630 card at 2x. */
export const SHARE_IMAGE_SIZE = { width: 2400, height: 1260 } as const;
/** Anything larger is slow to unfurl on a phone. */
export const SHARE_IMAGE_MAX_BYTES = 900 * 1024;

const NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
];
/** The agent count as a word ("nine"), so the cards' words stay true as agents are added. */
const AGENT_COUNT = NUMBER_WORDS[AGENTS.length] ?? String(AGENTS.length);

export const MAIN_SHARE_CARD: ShareCard = {
  id: "main",
  file: "og.png",
  headline: "A desktop app for every coding agent you use.",
  line: "Free and open source · macOS, Windows, Linux",
  alt: `A dark Threadlines card reading "A desktop app for every coding agent you use." beside ${AGENT_COUNT} agent logos whose colored threads braid into the app window.`,
  agent: null,
};

export function agentShareCard(agent: Agent): ShareCard {
  return {
    id: agent.slug,
    file: `og/${agent.slug}.png`,
    headline: agent.headline,
    line: `Free, open-source desktop app for ${AGENT_COUNT} agents.`,
    alt: `A dark Threadlines card reading "${agent.headline}", with ${agent.name}'s logo and colored thread highlighted among ${AGENT_COUNT} agent threads braiding into the app window.`,
    agent,
  };
}

export const SHARE_CARDS: ReadonlyArray<ShareCard> = [
  MAIN_SHARE_CARD,
  ...AGENTS.map(agentShareCard),
];

/** What a page's head needs: the image's path on the site (versioned) and its alt text. */
export function shareImage(card: ShareCard): { readonly path: string; readonly alt: string } {
  const path = card.agent ? `/${card.file}?v=${SHARE_IMAGE_VERSION}` : SITE_SOCIAL_IMAGE;
  return { path, alt: card.alt };
}
