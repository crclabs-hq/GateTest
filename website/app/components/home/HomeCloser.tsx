import Link from "next/link";
import { BuyLink } from "../BuyLink";
import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../../lib/platform-config";

/**
 * The closing band: the three products and the next step. Tallrig's name and
 * address come from the one platform definition. The git host's address is
 * the one defined here until the shell's nav moves to the new name.
 */
const MERJAX_URL = "https://merjax.com";
const PASSED_IMG = "/images/home/passed-1600.webp";
const PASSED_IMG_SMALL = "/images/home/passed-900.webp";

export function HomeCloser() {
  return (
    <section className="hm-close" aria-labelledby="hm-close-h">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="hm-bg hm-bg-close" src={PASSED_IMG} srcSet={`${PASSED_IMG_SMALL} 900w, ${PASSED_IMG} 1600w`} sizes="100vw" width={1600} height={895} alt="" aria-hidden="true" loading="lazy" decoding="async" />
      <div className="hm-close-scrim" aria-hidden="true" />
      <div className="hm-in">
        <h2 id="hm-close-h" className="hm-fam">
          <span>Host it on <a href={MERJAX_URL} rel="noopener noreferrer">Merjax.</a></span>
          <span>Gate it with <b>GateTest.</b></span>
          <span>Run it on <a href={PLATFORM_SITE_URL} rel="noopener noreferrer">{PLATFORM_NAME}.</a></span>
        </h2>
        <div className="hm-ctas">
          <a className="btn-secondary hm-btn" href="#scan">Scan free</a>
          <Link className="btn-secondary hm-btn" href="/compare">Compare the alternatives</Link>
          <BuyLink tier="full" className="btn-secondary hm-btn" label="Buy a Full Scan" />
          <Link className="btn-secondary hm-btn" href="/enterprise">Talk to us about enterprise</Link>
        </div>
      </div>
    </section>
  );
}
