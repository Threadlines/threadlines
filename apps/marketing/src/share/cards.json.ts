import type { APIRoute } from "astro";

import { SHARE_CARDS } from "../lib/shareImages";

/** The cards to render and where each PNG goes (scripts/render-share-images.ts reads this). */
export const GET: APIRoute = () =>
  Response.json(SHARE_CARDS.map((card) => ({ id: card.id, file: card.file })));
