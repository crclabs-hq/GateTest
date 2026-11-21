import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { StateGlyph } from "@/app/components/StateGlyph";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PAYMENT_NOT_CHECKED_TITLE, PAYMENT_NOT_CHECKED_BODY } = require("@/app/lib/payment-not-checked.js");

/**
 * "We could not confirm your payment just now": the state a customer sees when the
 * payment lookup failed (timeout, provider error, rate limit, missing configuration).
 * It is NOT the unpaid view: no purchase control, no "you have not paid" wording.
 * One bounded re-check by click (no polling), the support address, and the one
 * sentence from lib/payment-not-checked.js that the checkout page also says.
 */
export function PaymentNotChecked({ onRetry, sessionId }: { onRetry: () => void; sessionId?: string }) {
  return (
    <div className="mt-10 max-w-2xl mx-auto">
      <div className="rounded-2xl border border-border bg-[var(--surface-solid)] p-6 sm:p-8" role="status">
        <h2 className="text-base font-semibold text-foreground mb-3">
          <StateGlyph state="notChecked" label={PAYMENT_NOT_CHECKED_TITLE} />
        </h2>
        <p className="text-sm leading-relaxed text-muted mb-6">{PAYMENT_NOT_CHECKED_BODY}</p>
        <div className="flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={onRetry}
            className="px-5 py-2.5 rounded-lg bg-accent text-white font-medium hover:bg-accent-hover transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Check again
          </button>
          <a
            href={`mailto:${SUPPORT_EMAIL}?subject=Payment%20check${sessionId ? `%20${encodeURIComponent(sessionId)}` : ""}`}
            className="px-5 py-2.5 rounded-lg border border-border text-foreground font-medium hover:bg-[var(--surface-solid)] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Email support
          </a>
        </div>
      </div>
    </div>
  );
}
