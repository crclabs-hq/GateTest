import type { ReactNode } from "react";
import Link from "next/link";
import { PaidOnly } from "../ScanCta";
import { tierPrice } from "../../lib/format-price";
import { CHECKS, SCAN_SECONDS, proof, ticked } from "./home-data";

/**
 * The hero (DESIGN.md section 7, option E): the gate-and-cubes picture whole
 * and in view, the headline stacked at the left, nothing over the picture.
 * The page's one primary action is the scan form, handed in as `scan` (the
 * lower band, where the sentence and buttons sit in the approved draft).
 *
 * The <video> is the film container: data-poster names the still (a real poster attribute would download it on phones even while hidden), no source yet,
 * hidden until a source is added, and removed outright under
 * prefers-reduced-motion (home.css). The still is the LCP image, so it alone
 * carries fetchPriority="high".
 */
const HERO = "/images/home/hero-1800.webp";
const HERO_SMALL = "/images/home/hero-960.webp";

export function HomeHero({ scan, install }: { scan: ReactNode; install: ReactNode }) {
  return (
    <>
      <section className="hm-hero" aria-labelledby="hm-h1">
        <div className="hm-hero-art" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className="hm-hero-img"
            src={HERO}
            srcSet={`${HERO_SMALL} 960w, ${HERO} 1800w`}
            sizes="100vw"
            width={1800}
            height={1007}
            alt=""
            fetchPriority="high"
            decoding="async"
          />
          <video
            className="hm-film"
            data-film
            poster={HERO}
            autoPlay
            muted
            loop
            playsInline
            preload="auto"
          >
            <source src="/hero/gate-arch-loop.mp4" type="video/mp4" />
          </video>
        </div>
        <div className="hm-hero-scrim" aria-hidden="true" />
        <div className="hm-in hm-hero-in">
          <h1 id="hm-h1">Did the fix fix it, or hide it?</h1>
          <div className="hm-hero-b">
            <div className="hm-hero-l">
              <p>
                The fake-fix detector reads the diff and flags a skipped test, a weakened assertion or an empty catch standing in for a fix. It is one of {CHECKS} checks in the quality and security gate for teams shipping AI-written code, with one verdict and a plain list of anything it could not check.
              </p>
              <div className="hm-hero-ctas">
                <a className="btn-secondary hm-btn" href="#held">See the NodeGoat scan</a>
                <PaidOnly><Link className="btn-secondary hm-btn" href="/pricing">Plans from {tierPrice("quick")}</Link></PaidOnly>
              </div>
            </div>
            <div className="hm-hero-r">
              <a className="hm-plate hm-hero-proof" href="#held" data-finding>
                <i className="hm-found-mark" aria-hidden="true" />
                <span>
                  <b>{proof.scan.blockingLine}</b>
                  <small>OWASP NodeGoat, {proof.scan.files} files, {SCAN_SECONDS} s. First: {ticked(proof.findings[0].title)}</small>
                </span>
              </a>
              {scan}
            </div>
          </div>
        </div>
      </section>
      <div className="hm-in hm-after">{install}</div>
    </>
  );
}
