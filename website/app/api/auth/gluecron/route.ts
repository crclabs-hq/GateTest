/**
 * Customer Gluecron OAuth — initiate login.
 *
 * GET /api/auth/gluecron?next=<path> → redirect to Gluecron's authorize page.
 * After consent, Gluecron redirects to /api/auth/gluecron/callback.
 *
 * Same shape as the GitHub / Google / GitLab routes (lib/oauth-start.ts) plus
 * PKCE S256, which Gluecron requires: the verifier travels in its own httpOnly
 * cookie next to the state and is only ever sent back to Gluecron's token
 * endpoint by the callback. The pure half (PKCE pair, endpoint discovery,
 * authorize URL) is lib/gluecron-oauth.js.
 */

import type { NextRequest } from "next/server";
import { getGluecronOAuthConfig } from "../../../lib/customer-session";
import { startOAuth } from "../../../lib/oauth-start";
import { pkcePair, discoverEndpoints, authorizeUrl } from "../../../lib/gluecron-oauth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return startOAuth(request, {
    label: "Merjax",
    prefix: "glc",
    status: getGluecronOAuthConfig(),
    build: async ({ clientId, redirectUri, gluecronBaseUrl }, state) => {
      const { verifier, challenge } = pkcePair();
      // Metadata document once per process (5 s), fixed URLs if unreachable.
      const endpoints = await discoverEndpoints(gluecronBaseUrl);
      return {
        url: authorizeUrl(endpoints, { clientId, redirectUri, state, challenge }),
        cookies: { pkce: verifier },
      };
    },
  });
}
