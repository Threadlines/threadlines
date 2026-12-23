import { createFileRoute } from "@tanstack/react-router";

/**
 * `/ci/<host>/<owner>/<repo>/<run>`, where a phone's alert leads. The page
 * around it (_chat.ci.tsx) reads the address and draws the run.
 */
export const Route = createFileRoute("/_chat/ci/$")({});
