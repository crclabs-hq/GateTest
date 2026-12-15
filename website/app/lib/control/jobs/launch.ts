/**
 * Launch SEO job handler (ADR-015 A18 / ADR-038 Stage 5, GT-C.40).
 * `launch_poll` is retired (replaced by `community_poll` thread-watch, GT-C.37) and
 * `launch_draft` is renamed to `community_draft` (`jobs/community-draft.ts`, GT-C.39).
 */
import path from "path";
import { isRecord } from "../contracts";
import { SEO_KIND } from "../launch-shared";
import type { JobHandler } from "./registry";

/* eslint-disable @typescript-eslint/no-require-imports */
const { submitUrls, isValidKey } = require("@/app/lib/seo/indexnow.js") as {
  submitUrls: (a: { urls: string[]; key: string }) => Promise<unknown>;
  isValidKey: (key: string) => boolean;
};
const { pingAllEngines } = require("@/app/lib/seo/sitemap-ping.js") as { pingAllEngines: () => Promise<unknown> };
const { buildAllUrls } = require("@/app/lib/seo/all-urls.js") as { buildAllUrls: (a?: { modulesDataPath?: string }) => string[] };
/* eslint-enable @typescript-eslint/no-require-imports */

const seoHandler: JobHandler = async (job) => {
  if (!isRecord(job.input)) throw new Error("the job input is missing");
  const key = process.env.INDEXNOW_KEY;
  if (!key || !isValidKey(key)) throw new Error("INDEXNOW_KEY is not configured (8 to 128 letters, digits or hyphens)");
  const urls = buildAllUrls({ modulesDataPath: path.resolve(process.cwd(), "website/app/components/howitworks/modules-data.ts") });
  const [indexNow, sitemapPings] = await Promise.all([submitUrls({ urls, key }), pingAllEngines()]);
  return { urlCount: urls.length, indexNow, sitemapPings };
};

export const handlers: Record<string, JobHandler> = { [SEO_KIND]: seoHandler };
