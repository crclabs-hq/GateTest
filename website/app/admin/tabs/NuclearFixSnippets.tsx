"use client";

import { CopyButton } from "../_ui/CopyId";
import type { ServerFix } from "./ServerScanTab";

/** Shared categorized ready-to-paste config snippet list for Server Scan and Forensic tabs. */
export function FixSnippetGroups({ fixes, keyPrefix, headingClass = "text-xs font-bold uppercase tracking-wide text-gray-500 mb-2", cardBgClass = "bg-white" }: {
  fixes: Record<string, ServerFix[]>;
  keyPrefix: string;
  headingClass?: string;
  cardBgClass?: string;
}) {
  return (
    <div className="space-y-5">
      {Object.entries(fixes).map(([category, fixList]) => (
        <div key={category}>
          <h4 className={headingClass}>{category}</h4>
          <div className="space-y-3">
            {fixList.map((f, idx) => (
              <div key={`${keyPrefix}-${category}-${idx}`} className="rounded-lg border border-gray-200 overflow-hidden">
                <div className="flex items-center justify-between px-3 py-2 bg-gray-50 border-b border-gray-200">
                  <div>
                    <span className="text-xs font-bold text-gray-800">{f.platform}</span>
                    <span className="text-xs text-gray-500 ml-2">{f.title}</span>
                  </div>
                  <CopyButton text={f.code} ariaLabel={`Copy ${f.platform} snippet`} />
                </div>
                <pre className={`p-3 text-xs font-mono text-gray-700 ${cardBgClass} overflow-x-auto whitespace-pre-wrap`}>{f.code}</pre>
                <p className="px-3 py-2 bg-amber-50 text-xs text-amber-700 border-t border-amber-200">{f.instructions}</p>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// Ready-to-paste config snippets for the Forensic tab's "Fix Everything"
// fallback path (used when SSH auto-heal isn't available).
export function NuclearFixSnippets({ fixResult }: { fixResult: Record<string, unknown> }) {
  const fixes = fixResult.fixes as Record<string, ServerFix[]> || {};
  const total = (fixResult.totalFixes as number) || 0;
  const cats = (fixResult.categories as number) || 0;

  return (
    <div>
      <div className="flex items-center gap-2 mb-1">
        <h3 className="font-bold text-gray-900">
          {total} ready-to-paste fix{total !== 1 ? "es" : ""} across {cats} categor{cats !== 1 ? "ies" : "y"}
        </h3>
      </div>
      <p className="text-xs text-gray-500 mb-4">Copy each snippet and apply it to your server config. No SSH credentials needed — paste and deploy.</p>
      <FixSnippetGroups fixes={fixes} keyPrefix="nuclear" />
    </div>
  );
}
