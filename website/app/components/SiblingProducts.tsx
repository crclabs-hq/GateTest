import { PLATFORM_NAME, PLATFORM_HOST, PLATFORM_SITE_URL } from "../lib/platform-config";
import { STACK_PRODUCTS } from "./StackBar";

// One definition of each sibling's tagline: the footer's StackBar owns it.
const taglineOf = (name: string): string => STACK_PRODUCTS.find((p) => p.name === name)?.tagline ?? "";
/**
 * Cross-sell card for the three sibling products in Craig's platform family.
 * Shown on new-user / empty-state surfaces — friendly, short, outbound links
 * only. No shared auth.
 */
export default function SiblingProducts() {
  return (
    <div className="card p-6 text-left">
      <div className="flex items-center gap-2 mb-2">
        <span className="inline-flex h-2 w-2 rounded-full bg-accent" />
        <p className="text-xs font-mono uppercase tracking-wider text-accent">
          From the same toolbox
        </p>
      </div>
      <h3 className="text-lg font-bold mb-2">
        GateTest pairs well with {PLATFORM_NAME} and Merjax
      </h3>
      <p className="text-sm text-muted mb-5">
        GateTest gates your code. {PLATFORM_NAME} runs your scheduled jobs.
        Merjax hosts your git. Three small tools, one loose family — use
        whichever you need.
      </p>

      <div className="grid sm:grid-cols-2 gap-3">
        <a
          href={PLATFORM_SITE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="group rounded-xl border border-border hover:border-accent/50 bg-background-alt p-4 transition-colors"
        >
          <div className="flex items-center justify-between mb-1">
            <span className="text-sm font-bold text-foreground">{PLATFORM_NAME}</span>
            <span className="text-xs text-muted group-hover:text-accent transition-colors">
              {PLATFORM_HOST} &rarr;
            </span>
          </div>
          <p className="text-xs text-muted">
            {taglineOf(PLATFORM_NAME)}
          </p>
        </a>

        <a
          href="https://merjax.com"
          target="_blank"
          rel="noopener noreferrer"
          className="group rounded-xl border border-border hover:border-accent/50 bg-background-alt p-4 transition-colors"
        >
          <div className="flex items-center justify-between mb-1">
            <span className="text-sm font-bold text-foreground">Merjax</span>
            <span className="text-xs text-muted group-hover:text-accent transition-colors">
              merjax.com &rarr;
            </span>
          </div>
          <p className="text-xs text-muted">
            {taglineOf("Merjax")}
          </p>
        </a>
      </div>
    </div>
  );
}
