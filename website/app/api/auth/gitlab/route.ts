/**
 * Customer GitLab OAuth — initiate login.
 *
 * GET /api/auth/gitlab?next=<path> → redirect to GitLab OAuth consent screen.
 * After consent, GitLab redirects to /api/auth/gitlab/callback.
 */

import type { NextRequest } from "next/server";
import { getGitLabOAuthConfig } from "../../../lib/customer-session";
import { startOAuth } from "../../../lib/oauth-start";

export async function GET(request: NextRequest) {
  return startOAuth(request, {
    label: "GitLab",
    prefix: "gl",
    status: getGitLabOAuthConfig(),
    build: ({ clientId, redirectUri }, state) => ({
      url: `https://gitlab.com/oauth/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "read_user",
        state,
      })}`,
    }),
  });
}
