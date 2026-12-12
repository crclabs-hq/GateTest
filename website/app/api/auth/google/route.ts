/**
 * Customer Google OAuth — initiate login.
 *
 * GET /api/auth/google?next=<path> → redirect to Google OAuth consent screen.
 * After consent, Google redirects to /api/auth/google/callback.
 */

import type { NextRequest } from "next/server";
import { getGoogleOAuthConfig } from "../../../lib/customer-session";
import { startOAuth } from "../../../lib/oauth-start";

export async function GET(request: NextRequest) {
  return startOAuth(request, {
    label: "Google",
    prefix: "goog",
    status: getGoogleOAuthConfig(),
    build: ({ clientId, redirectUri }, state) => ({
      url: `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state,
        access_type: "online",
        prompt: "select_account",
      })}`,
    }),
  });
}
