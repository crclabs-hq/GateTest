/** Shown above a full report the moment a paid Checkout session returns: the buyer is told the payment landed. */
export function PaymentConfirmed() {
  return (
    <p role="status" className="rounded-2xl border border-white/30 bg-white/10 px-5 py-4 text-sm text-foreground">
      <strong>Payment confirmed by Stripe.</strong> This is your full report: every finding and its fix is below.
    </p>
  );
}
