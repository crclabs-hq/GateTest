/**
 * Customer GitHub OAuth — initiate login.
 *
 * GET /api/auth/github → redirect to GitHub OAuth consent screen.
 * After consent, GitHub redirects to /api/auth/callback.
 */

import type { NextRequest } from "next/server";
import { getOAuthConfig } from "../../../lib/customer-session";
import { startOAuth } from "../../../lib/oauth-start";

export async function GET(request: NextRequest) {
  return startOAuth(request, {
    label: "GitHub",
    prefix: "gh",
    status: getOAuthConfig(),
    build: ({ clientId, redirectUri }, state) => ({
      url: `https://github.com/login/oauth/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "read:user user:email",
        state,
      })}`,
    }),
  });
}
