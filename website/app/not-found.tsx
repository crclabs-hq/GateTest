import type { Metadata } from "next";
import Link from "next/link";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

export const metadata: Metadata = {
  title: "Page Not Found — GateTest",
};

export default function NotFound() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-6">
      <div className="text-center max-w-md">
        <p className="text-6xl font-bold text-accent mb-4">404</p>
        <h1 className="text-2xl font-bold mb-2">Page not found</h1>
        <p className="text-muted mb-8">
          The page you&apos;re looking for doesn&apos;t exist or has been moved.
        </p>
        <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3 justify-center">
          <Link href="/" className="v2-btn v2-btn-primary px-6 py-3 text-sm whitespace-nowrap text-center">
            Back to home
          </Link>
          <Link href="/playground" className="v2-btn px-6 py-3 text-sm whitespace-nowrap text-center">
            Run a free scan
          </Link>
          <Link href="/status" className="v2-btn px-6 py-3 text-sm whitespace-nowrap text-center">
            System status
          </Link>
        </div>
        <p className="text-muted text-sm mt-8">
          Followed a link that should work? Tell us at{" "}
          <a className="underline text-accent" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      </div>
    </div>
  );
}
