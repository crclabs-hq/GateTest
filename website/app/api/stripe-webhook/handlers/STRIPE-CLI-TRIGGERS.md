# Stripe Sandbox: trigger the seven handled event types (GT-C.5)

Sandbox/test mode only. Forward to a local or box endpoint, then trigger each type:

    stripe listen --forward-to localhost:3000/api/stripe-webhook   # prints the whsec_ signing secret
    stripe trigger checkout.session.completed
    stripe trigger checkout.session.async_payment_succeeded
    stripe trigger checkout.session.async_payment_failed
    stripe trigger customer.subscription.updated
    stripe trigger customer.subscription.deleted
    stripe trigger invoice.payment_failed
    stripe trigger charge.dispute.created

Replay proof: `stripe events resend evt_... --webhook-endpoint we_...` answers `duplicate: true`
and changes nothing (one `stripe_events` row per event id). Bad signature answers 401.
