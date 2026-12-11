import { NextRequest, NextResponse } from "next/server";

/** The retired /admin/hn-launch URL (ADR-015 revision 7): bookmarks land on the Launch page. */
export function GET(req: NextRequest) {
  return NextResponse.redirect(new URL("/admin/launch", req.url), 308);
}
