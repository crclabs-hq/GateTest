=== GateTest Health Check ===
Contributors: crclabs
Tags: security, audit, performance, accessibility, seo
Requires at least: 6.0
Tested up to: 7.1
Requires PHP: 7.4
Stable tag: 0.1.1
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Free health check from wp-admin: security, performance, accessibility and SEO issues in a plain-language report. Powered by gatetest.io.

== Description ==

**GateTest Health Check** runs the gatetest.io WordPress audit against your site from the **Tools → GateTest** page and shows the result in plain language. No account, no API key, no charge.

It is an **audit layer**: it tells you what is wrong, where, and how to fix it. It sits beside your firewall, SEO and caching plugins and does not replace them. The audit suite has 31 modules; the report lists every module that could not run on your site and why, so a partial result is never shown as a clean one.

= What it checks =

Each check probes your public site from outside. The report says which ones ran and which could not:

* Exposed sensitive files (backup copies of wp-config.php, debug logs, .git, .env, SQL dumps)
* WordPress version leak vectors (readme.html, meta generator tag, RSS feed)
* XML-RPC exposure and the pingback reflection risk
* Plugin versions read from your page's asset URLs, matched against a small hand-verified advisory list (a plugin that is not on the list is reported as not checked, never as safe)
* The active theme, with a note when it cannot be assessed
* Malware signatures in your rendered HTML and linked scripts (obfuscated eval, hidden iframes, long base64 payloads)
* Username enumeration vectors (the ?author=1 redirect, the REST API users list)
* Login page and admin hardening signals (firewall presence, cookie flags)
* PHP version end-of-life status, when your server reveals its version
* Backup plugin presence and exposed backup files
* Security headers and cookie hardening (HttpOnly, Secure, SameSite)
* Accessibility checks on the rendered page, including colour contrast and ARIA
* SEO basics (title, meta description, structured data, sitemap, hreflang)
* Broken links and broken images

Checks that need a real browser (performance measurement, mobile rendering, console errors) run only where the scan service has one available. When they do not run, the report lists them as not checked.

= What it does NOT do =

* Remove malware. Use a malware-removal service for cleanup.
* Block attackers in real time. Use a firewall for that.
* Take backups. It tells you whether a backup plugin is present and whether backup files are exposed.
* Change anything on your site. It reads, it never writes.

= How it works =

1. Go to **Tools → GateTest** in your WordPress admin
2. Click "Scan my site now" — no account, no API key
3. Read the report on the same page

The scan runs on gatetest.io's infrastructure — your site is probed over HTTP from outside, same way an attacker would see it. No source code is sent to us; only your site's URL, WordPress version and plugin version.

= Full report =

The health check in this plugin is free and shows the three most urgent findings. If there are more, the plugin tells you how many. Whether a full report can be bought at the moment is decided on gatetest.io: the plugin shows a purchase link, with the price gatetest.io reports, only when the full report is on sale, and otherwise says it is not. The full report is delivered on gatetest.io, not inside WordPress. See [gatetest.io/wp](https://gatetest.io/wp).

== Installation ==

1. Upload the `gatetest-health-check` plugin to the `/wp-content/plugins/` directory, or install through the WordPress plugin directory.
2. Activate the plugin through the **Plugins** menu in WordPress.
3. Go to **Tools → GateTest** and click "Scan my site now".

== External services ==

This plugin sends requests to one external service, the GateTest scan API at gatetest.io (operated by GateTest). The scan itself runs on that service, so the plugin cannot work without it.

* **What the service does:** it probes your public website over HTTP from outside and returns a plain-language report.
* **When data is sent:** each time an administrator clicks "Scan my site now", and once a week if (and only if) you tick the optional weekly scan in Settings. Nothing is sent when the plugin is merely active.
* **What is sent:** a POST request to `https://gatetest.io/api/wp/scan` containing your site's public URL, your WordPress version, the plugin version and a label saying the request came from the plugin. The request's User-Agent repeats the plugin and WordPress versions. If you paste an optional API key into Settings it is sent as an Authorization header; otherwise none is sent. No source code, database content, credentials, plugin list, theme data or visitor data is sent.
* **Terms of service:** [gatetest.io/legal/terms](https://gatetest.io/legal/terms)
* **Privacy policy:** [gatetest.io/legal/privacy](https://gatetest.io/legal/privacy)

== Frequently Asked Questions ==

= Does this plugin slow down my site? =

No. The scan runs on gatetest.io's servers — not yours. Your site experiences the same network traffic as a regular visitor making a few HTTP requests. The plugin runs nothing in the background unless you tick the optional weekly scan, which uses WP-Cron to request one free health check a week. The plugin file weighs less than 50KB.

= What data is sent to gatetest.io? =

Your site's public URL, your WordPress version and the plugin version. No source code, no database content, no credentials, no plugin list, no theme data. The scan probes your site from the outside.

= Do I need an account or an API key? =

No. The free health check runs without either. The API Key field in Settings is optional and reserved for the paid full report.

= Is the free health check enough? =

For most sites, it surfaces the top 3 most urgent findings. That's enough to know whether you need to dig deeper. If the report says everything was checked and nothing was found, you probably don't need the full report. If it says some things could not be checked, it is not a clean result: it lists what was skipped and why.

= Does this replace my firewall or security plugin? =

No. A firewall blocks attacks as they happen. GateTest is an audit: it reports what looks wrong from the outside, so you can fix it before someone else finds it. Use both.

= Why does the report say some things were not checked? =

A scan can only report what it was able to look at. If a check could not run (for example, a page blocked the request, or the check needs a browser that was not available), the report lists it with the reason instead of counting it as a pass.

== Changelog ==

= 0.1.1 =
* Licence changed to GPLv2 or later, as the WordPress directory requires.
* Readme and plugin copy now describe only what the scan does, and say which checks may not run on a given site.
* Readme gains an upgrade notice; third-party product names removed from the copy.

= 0.1.0 =
* Initial release: free health check under Tools → GateTest, plain-language findings on the same page, optional weekly re-check via WP-Cron.

== Upgrade Notice ==

= 0.1.1 =
Licence is now GPLv2 or later and the descriptions of what is checked are corrected. No change to what is sent to gatetest.io.

== Privacy ==

Full privacy policy at [gatetest.io/legal/privacy](https://gatetest.io/legal/privacy).
