import Image from "next/image";
import Link from "next/link";
import NotifySignup from "./NotifySignup";
import { FOLLOW } from "./site-nav";

/**
 * The "Coming next" panel's follow card. Two real mechanisms and no others:
 * the changelog (generated from the merge history) and the pen-testing
 * sign-up, which posts to /api/notify with the `pentest` topic. Nothing here
 * promises a date, a price or a checkout.
 */
export default function ComingFollow() {
  return (
    <div className="mega-follow">
      <span className="mega-follow-art" aria-hidden="true">
        <Image src="/images/home/hero-960.webp" alt="" width={480} height={270} unoptimized loading="lazy" />
      </span>
      <p className="mega-feature-title">Pen testing, consent first</p>
      <p className="mega-feature-text">Never unconsented. Leave an address and we send one email when it opens.</p>
      <NotifySignup
        topic={FOLLOW.notifyTopic}
        label="Email me when pen testing opens"
        note="One email, only when it opens. Nothing else."
        recordedText="Recorded. You will get one email when pen testing opens."
        buttonLabel="Notify me"
      />
      <Link href={FOLLOW.href} className="mega-follow-cta min-h-11">{FOLLOW.label} <span aria-hidden="true">→</span></Link>
    </div>
  );
}
