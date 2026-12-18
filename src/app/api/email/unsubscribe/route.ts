import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { reengagementSecret, unsubscribeTokenValid } from "@/lib/reengagement";

// Stops the re-engagement email, for someone who is not signed in.
//
// Not behind auth, and that is the point. A person who registered, never
// used the service and now wants the nudges to stop will not log in to
// arrange it -- they will press "mark as spam", which costs the sending
// domain far more than any unsubscribe. The domain in question also
// carries the hospital appeal letters, so the cheap, frictionless opt-out
// is the one that protects the product.
//
// The link carries an HMAC of the user id, so it cannot be used to
// unsubscribe an arbitrary account by guessing an id. Nothing else about
// the account can be read or changed through here.
//
// GET rather than POST because it is a link in an email. That means mail
// scanners and link-prefetchers will fetch it, so the only thing it may
// ever do is set this one boolean -- which is idempotent, and harmless if
// a scanner trips it: the worst case is a customer who stops receiving
// promotional mail they had not asked for anyway. Their transactional
// mail -- anything about their own case -- is untouched.

export async function GET(request: Request) {
  const url = new URL(request.url);
  const userId = url.searchParams.get("u") ?? "";
  const token = url.searchParams.get("t") ?? "";
  const secret = reengagementSecret();

  const done = (ok: boolean) =>
    new NextResponse(page(ok), { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } });

  if (!userId || !token || !secret || !unsubscribeTokenValid(userId, token, secret)) {
    return done(false);
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from("profiles")
    .update({ reengagement_opted_out: true })
    .eq("id", userId);

  if (error) {
    console.error("Unsubscribe failed for", userId, error.message);
    return done(false);
  }
  return done(true);
}

// A plain page rather than a redirect into the app: this is often opened
// in a mail client's embedded browser with no session, and a redirect to a
// signed-out app route would look like a failure.
function page(ok: boolean): string {
  const title = ok ? "You're unsubscribed" : "That link didn't work";
  const message = ok
    ? "You won't get any more emails from us asking you to upload a bill. If you ever open a case with us, we'll still email you about that one."
    : "This unsubscribe link is incomplete or has expired. If you keep getting emails you don't want, reply to any of them and we'll take care of it.";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} — BillFixr</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: #f4fffa; color: #003322; display: grid; place-items: center;
         min-height: 100vh; margin: 0; padding: 24px; }
  .card { background: #fff; border-radius: 24px; padding: 40px; max-width: 480px;
          box-shadow: 0 4px 24px rgba(0,0,0,.06); }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { font-size: 15px; line-height: 1.6; color: #4d6276; margin: 0; }
  a { color: #0f7545; }
</style></head>
<body><div class="card">
  <h1>${title}</h1>
  <p>${message}</p>
  <p style="margin-top:20px"><a href="https://www.billfixr.com">Go to BillFixr</a></p>
</div></body></html>`;
}
