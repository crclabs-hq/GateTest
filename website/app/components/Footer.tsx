import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import Image from "next/image";
import Link from "next/link";
import { PaidOnly, SalesLine } from "./ScanCtaView";
import type { ServerSalesState } from "../lib/sales-state";
import StackBar from "./StackBar";
import { distribution } from "../lib/distribution";

/**
 * `stackBar` is false on onboarding routes (/login, /checkout): a visitor
 * part-way through signing in or paying is not shown the sister-product
 * banner (onboarding audit 05-synthesis.md §2 and PR 6).
 */
export default function Footer({ stackBar = true, salesState }: { stackBar?: boolean; salesState: ServerSalesState }) {
  return (
    <footer className="relative mt-16 py-12 px-6 bg-background">
      <div className="footer-accent-bar absolute top-0 left-0 right-0" aria-hidden="true" />
      <div className="mx-auto max-w-6xl">
        {stackBar && <StackBar currentProduct="GateTest" />}
        {/* Link columns: 4 (Product, Learn, Ecosystem, Company), 5 with Resources. The brand
            block takes its own full row until xl so no column wraps onto a second row
            and leaves an empty band; at xl it joins the row as one more column. */}
        <div className={`${stackBar ? "mt-12 " : ""}grid grid-cols-1 sm:grid-cols-2 ${distribution.actionPublic ? "lg:grid-cols-5 xl:grid-cols-6" : "lg:grid-cols-4 xl:grid-cols-5"} gap-10 mb-12`}>
          <div className="sm:col-span-2 lg:col-span-full xl:col-span-1">
            <div className="flex items-center gap-2 mb-4">
              <Image src="/icon.svg" alt="" width={24} height={24} unoptimized />
              <span className="font-semibold">
                Gate<span className="gradient-text">Test</span>
              </span>
            </div>
            <p className="text-sm text-foreground-secondary leading-relaxed">
              A CI gate for AI-written code: deterministic checks, published precision, optional fix PRs.
            </p>
          </div>

          <div>
            <h4 className="font-semibold text-sm mb-4 text-foreground">Product</h4>
            <ul className="space-y-2">
              {/* Real routes, not homepage anchors — /modules, /pricing and
                  /enterprise are pages in their own right. /#features has no
                  page of its own, so it stays an anchor. */}
              <li><Link href="/how-it-works" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Features</Link></li>
              <li><Link href="/developers" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Docs</Link></li>
              <li><Link href="/modules" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Modules</Link></li>
              <li><Link href="/pricing" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Pricing</Link></li>
              <li><Link href="/enterprise" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Enterprise</Link></li>
              <li><Link href="/precision" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Precision benchmark</Link></li>
              <li><Link href="/changelog" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Changelog</Link></li>
              <li><Link href="/status" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Status</Link></li>
              <li><Link href="/noise" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Rule noise</Link></li>
              <li><Link href="/web" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Website Scanner</Link></li>
              <li><Link href="/wp" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">WordPress Scanner</Link></li>
              <li><Link href="/billing" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Manage Subscription</Link></li>
            </ul>
          </div>

          <div>
            <h4 className="font-semibold text-sm mb-4 text-foreground">Learn</h4>
            <ul className="space-y-2">
              <li><Link href="/glossary" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Glossary</Link></li>
              <li><Link href="/use-cases" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Use cases</Link></li>
              <li><Link href="/blog" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Blog</Link></li>
              <li><Link href="/compare" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Comparisons</Link></li>
              <li><Link href="/find" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">CWE Top 25</Link></li>
            </ul>
          </div>

          {/* The source repository is private until distribution.actionPublic:
              every link into it is a 404 for a visitor, so the column hides. */}
          {distribution.actionPublic && (<div>
            <h4 className="font-semibold text-sm mb-4 text-foreground">Resources</h4>
            <ul className="space-y-2">
              <li><a href="https://github.com/crclabs-hq/GateTest#readme" target="_blank" rel="noopener noreferrer" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Documentation</a></li>
              <li><a href="https://github.com/crclabs-hq/GateTest" target="_blank" rel="noopener noreferrer" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">GitHub</a></li>
              <li><a href="https://github.com/crclabs-hq/GateTest/releases" target="_blank" rel="noopener noreferrer" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Changelog</a></li>
              <li><a href="https://github.com/crclabs-hq/GateTest/issues" target="_blank" rel="noopener noreferrer" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Report Issue</a></li>
            </ul>
          </div>)}

          <div>
            <h4 className="font-semibold text-sm mb-4 text-foreground">Ecosystem</h4>
            <ul className="space-y-2">
              <li><a href="https://merjax.com" rel="noopener noreferrer" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Merjax — git hosting, with its own CI gate</a></li>
              <li><a href={PLATFORM_SITE_URL} rel="noopener noreferrer" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">{PLATFORM_NAME} — the platform that runs it</a></li>
              <li><Link href="/stack" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">How the stack fits together</Link></li>
              <li><Link href="/github/setup" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">GitHub App</Link></li>
              <li><Link href="/wp" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">WordPress</Link></li>
            </ul>
          </div>

          <div>
            <h4 className="font-semibold text-sm mb-4 text-foreground">Company</h4>
            <ul className="space-y-2">
              <li><Link href="/how-it-works" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">About</Link></li>
              <li><Link href="/trust" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Trust &amp; Security</Link></li>
              <li><a href="mailto:support@gatetest.io" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Contact</a></li>
              <li><Link href="/legal/privacy" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Privacy Policy</Link></li>
              <li><Link href="/legal/terms" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Terms of Service</Link></li>
              <li><Link href="/legal/dpa" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Data Processing Addendum</Link></li>
              <li><Link href="/legal/sub-processors" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Sub-processors</Link></li>
              <li><Link href="/legal/cookies" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Cookie Policy</Link></li>
              <li><Link href="/legal/refunds" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Refund Policy</Link></li>
              <li><Link href="/legal/acceptable-use" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors">Acceptable Use</Link></li>
            </ul>
          </div>
        </div>

        <div className="border-t border-border pt-8 flex flex-col sm:flex-row items-center justify-between gap-4">
          <p className="text-xs text-muted">
            &copy; {new Date().getFullYear()} GateTest. All rights reserved.
          </p>
          <PaidOnly state={salesState} closed={<SalesLine state={salesState} className="!text-xs" />}>
            <p className="text-xs text-muted">
              Hosted scans billed per run.
            </p>
          </PaidOnly>
        </div>
      </div>
    </footer>
  );
}
