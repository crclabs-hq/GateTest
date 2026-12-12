/**
 * Customer Merjax OAuth — initiate login.
 *
 * GET /api/auth/gluecron?next=<path> → redirect to Merjax's authorize page. // retired-ok — route path
 * After consent, Merjax redirects to /api/auth/gluecron/callback. // retired-ok — route path
 *
 * Same shape as the GitHub / Google / GitLab routes (lib/oauth-start.ts) plus
 * PKCE S256, which Merjax requires: the verifier travels in its own httpOnly
 * cookie next to the state and is only ever sent back to Merjax's token
 * endpoint by the callback. The pure half (PKCE pair, endpoint discovery,
 * authorize URL) is lib/gluecron-oauth.js. // retired-ok — existing filename
 */

import type { NextRequest } from "next/server";
import { getGluecronOAuthConfig } from "../../../lib/customer-session"; // retired-ok — existing identifier
import { startOAuth } from "../../../lib/oauth-start";
import { pkcePair, discoverEndpoints, authorizeUrl } from "../../../lib/gluecron-oauth"; // retired-ok — existing identifier

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return startOAuth(request, {
    label: "Merjax",
    prefix: "glc",
    status: getGluecronOAuthConfig(), // retired-ok — existing identifier
    build: async ({ clientId, redirectUri, gluecronBaseUrl }, state) => { // retired-ok — existing identifier
      const { verifier, challenge } = pkcePair();
      // Metadata document once per process (5 s), fixed URLs if unreachable.
      const endpoints = await discoverEndpoints(gluecronBaseUrl); // retired-ok — existing identifier
      return {
        url: authorizeUrl(endpoints, { clientId, redirectUri, state, challenge }),
        cookies: { pkce: verifier },
      };
    },
  });
}
