/**
 * An App installation token for one repository, from the App only: never the
 * server's env token. Null when the App is not installed on the repository, is
 * not configured, or cannot be asked (an App that cannot be asked proves nothing).
 * Kept apart from customer-repo-credential.ts (which reads the request's cookies)
 * so the scan worker's paths can import it.
 */

import { githubApi, createAppJwt, getInstallationToken } from "./github-app";

/** Installation token for owner/repo, from the App only (no env token): null when not installed or the App is not configured. */
export async function appInstallationToken(owner: string, repo: string): Promise<string | null> {
  if (!process.env.GATETEST_APP_ID || !process.env.GATETEST_PRIVATE_KEY) return null;
  try {
    const inst = await githubApi("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`, createAppJwt());
    const id = inst.status === 200 ? (inst.data as { id?: number }).id : undefined;
    return id ? await getInstallationToken(id) : null;
  } catch { // error-ok: an App that cannot be asked proves nothing; the caller says so
    return null;
  }
}
