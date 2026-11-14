/**
 * GateTest Health Check — admin page JS.
 * Handles the "Scan my site now" button + report rendering.
 *
 * Every user-visible string comes from window.gatetestHc.i18n (set by
 * wp_localize_script in includes/admin-page.php) so it is translatable.
 * The stored result of the last scan arrives the same way
 * (window.gatetestHc.lastResult) and is rendered on page load — the
 * report container is always present, so a first scan and a reload both
 * show findings.
 *
 * The report is three-state (clean / found / not checked). The server sends
 * `verdict` ('clean' | 'findings' | 'partial' | 'not_checked') and a
 * `notChecked` list of { module, reason }. "Passed every check" is printed
 * only for 'clean'; a result with no verdict (stored by an older version) is
 * never called clean. Whether a full report can be bought is the server's
 * `paywall.state` ('open' | 'paused'): the plugin hardcodes no price and
 * assumes checkout is open only when told so.
 */
(function (root) {
    'use strict';

    function escapeHtml(s) {
        if (typeof s !== 'string') {
            s = String(s == null ? '' : s);
        }
        return s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    // sprintf-lite: replaces %1$s, %2$s … with the given arguments.
    function format(template, args) {
        return String(template).replace(/%(\d+)\$s/g, function (_, n) {
            var v = args[Number(n) - 1];
            return v == null ? '' : String(v);
        });
    }

    function makeTranslator(i18n) {
        i18n = i18n || {};
        return function (key, fallback) {
            return typeof i18n[key] === 'string' ? i18n[key] : fallback;
        };
    }

    function checkoutUrl(data, apiBase) {
        var base = typeof apiBase === 'string' ? apiBase.replace(/\/$/, '') : '';
        var paywall = data && data.paywall;
        // Only an open paywall carries a purchase link; paused or absent means none.
        if (!paywall || paywall.state !== 'open' || typeof paywall.ctaUrl !== 'string') {
            return '';
        }
        var cta = paywall.ctaUrl;
        if (cta.charAt(0) === '/' && base) {
            return base + cta;
        }
        return /^https:\/\//.test(cta) ? cta : '';
    }

    function notCheckedList(data) {
        return (data && Array.isArray(data.notChecked)) ? data.notChecked : [];
    }

    /** The coverage state of a result; a result without a verdict is never "clean". */
    function verdictOf(data) {
        var v = data && data.verdict;
        if (v === 'clean' || v === 'findings' || v === 'partial' || v === 'not_checked') {
            return v;
        }
        var findings = (data && Array.isArray(data.findings)) ? data.findings : [];
        return findings.length > 0 ? 'findings' : 'unknown';
    }

    /** The one-line status shown under the button after a scan. */
    function statusFor(data, t) {
        var verdict = verdictOf(data);
        if (verdict === 'not_checked') {
            return { state: 'is-error', text: t('couldNotScan', 'We could not scan your site, so nothing was checked.') };
        }
        if (verdict === 'partial') {
            return { state: 'is-error', text: format(t('partialStatus', 'Scan finished, but we could not check %1$s thing(s).'), [notCheckedList(data).length]) };
        }
        return {
            state: 'is-success',
            text: format(t('complete', 'Scan complete. Found %1$s error(s), %2$s warning(s).'), [(data && data.errorCount) || 0, (data && data.warningCount) || 0])
        };
    }

    function notCheckedHtml(data, verdict, t) {
        var list = notCheckedList(data);
        var html = '<div class="gatetest-hc-not-checked">';
        if (verdict === 'not_checked') {
            html += '<p><strong>' + escapeHtml(t('couldNotScan', 'We could not scan your site, so nothing was checked.')) + '</strong></p>';
        } else {
            html += '<p><strong>' + escapeHtml(format(t('couldNotCheck', 'We could not check %1$s thing(s). Here is why:'), [list.length])) + '</strong></p>';
        }
        if (list.length > 0) {
            html += '<ul>';
            list.forEach(function (n) {
                html += '<li><code>' + escapeHtml(n && n.module) + '</code> — ' + escapeHtml((n && n.reason) || t('noReason', 'no reason given')) + '</li>';
            });
            html += '</ul>';
        }
        return html + '</div>';
    }

    function paywallHtml(data, t, apiBase) {
        var paywall = data && data.paywall;
        if (!data || !data.preview || !paywall || !(paywall.remainingCount > 0)) {
            return '';
        }
        var html = '<div class="gatetest-hc-paywall">';
        html += '<h3>' + escapeHtml(format(t('hidden', '%1$s more finding(s) are in the full report'), [paywall.remainingCount])) + '</h3>';
        var url = checkoutUrl(data, apiBase);
        if (url) {
            var price = (typeof paywall.fullReportPriceUsd === 'number') ? '$' + paywall.fullReportPriceUsd : '';
            html += '<p>' + escapeHtml(t('fullReport', 'The full report lists every finding, with step-by-step fix instructions, and is bought on gatetest.io.')) +
                (price ? ' ' + escapeHtml(format(t('fullReportPrice', 'Price: %1$s, one-time.'), [price])) : '') + '</p>';
            html += '<p><a href="' + escapeHtml(url) + '" target="_blank" rel="noopener" class="button button-primary">' +
                escapeHtml(t('getFullReport', 'Get the full report')) + '</a></p>';
        } else {
            // Paused (or unknown): say so with the server's own line, offer nothing to buy.
            var line = (paywall.state === 'paused' && typeof paywall.message === 'string' && paywall.message)
                ? paywall.message
                : t('notOnSale', 'The full report cannot be bought from here right now.');
            html += '<p>' + escapeHtml(line) + '</p>';
        }
        return html + '</div>';
    }

    /**
     * Pure: the report HTML for a scan result. No DOM, no jQuery, so a test
     * can run it directly.
     */
    function buildReportHtml(data, i18n, apiBase) {
        var t = makeTranslator(i18n);
        var findings = (data && Array.isArray(data.findings)) ? data.findings : [];
        var verdict = verdictOf(data);
        var html = '';

        if (verdict === 'not_checked' || verdict === 'partial') {
            html += notCheckedHtml(data, verdict, t);
        }

        if (findings.length === 0) {
            if (verdict === 'clean') {
                html += '<p><strong>' + escapeHtml(t('nothingFound', 'Nothing major found.')) + '</strong> ' +
                    escapeHtml(t('nothingFoundBody', 'Your site passed every check in the free health check.')) + '</p>';
            } else if (verdict === 'partial') {
                html += '<p>' + escapeHtml(t('partialNothing', 'No problems were found in the parts we could check.')) + '</p>';
            } else if (verdict === 'unknown') {
                html += '<p>' + escapeHtml(t('unknownCoverage', 'This saved result has no coverage information, so we cannot say your site is clean. Run a new scan.')) + '</p>';
            }
            return html;
        }

        findings.forEach(function (f) {
            var severity = String(f.severity || 'info').replace(/[^a-z]/g, '') || 'info';
            html += '<div class="gatetest-hc-finding severity-' + severity + '">';
            html += '<div class="gatetest-hc-finding-title">' + escapeHtml(f.title || t('untitled', '(untitled)')) + '</div>';
            html += '<div class="gatetest-hc-finding-body">' + escapeHtml(f.body || '') + '</div>';
            html += '</div>';
        });
        return html + paywallHtml(data, t, apiBase);
    }

    var api = { buildReportHtml: buildReportHtml, statusFor: statusFor, verdictOf: verdictOf, checkoutUrl: checkoutUrl };
    root.gatetestHcRender = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }

    if (typeof root.jQuery === 'undefined') {
        return;
    }

    root.jQuery(function ($) {
        var config = root.gatetestHc || {};
        var t = makeTranslator(config.i18n);
        var $btn = $('#gatetest-hc-run-scan');
        var $status = $('#gatetest-hc-scan-status');
        var $report = $('#gatetest-hc-report');
        var $lastScanTime = $('#gatetest-hc-last-scan-time');

        if (!$report.length) {
            return;
        }

        function setStatus(state, text) {
            $status.attr('class', 'gatetest-hc-status ' + state).text(text);
        }

        function renderReport(data, announce) {
            if (announce) {
                var s = statusFor(data, t);
                setStatus(s.state, s.text);
            }
            $report.html(buildReportHtml(data, config.i18n, config.apiBase));
        }

        // Page load: show whatever the last scan (button or weekly) stored.
        if (config.lastResult && typeof config.lastResult === 'object') {
            renderReport(config.lastResult, false);
        } else {
            $report.html('<p class="gatetest-hc-empty">' + escapeHtml(t('noScanYet', 'No scan yet. Click "Scan my site now" to run the free health check.')) + '</p>');
        }

        if (!$btn.length) {
            return;
        }

        $btn.on('click', function (e) {
            e.preventDefault();
            $btn.prop('disabled', true);
            setStatus('is-scanning', t('scanning', 'Probing your site… this usually takes 20-60 seconds.'));

            $.post(config.ajaxUrl, {
                action: 'gatetest_hc_run_scan',
                nonce: config.nonce
            })
                .done(function (response) {
                    $btn.prop('disabled', false);
                    if (!response || !response.success) {
                        var message = response && response.data && response.data.message
                            ? response.data.message
                            : t('unknownError', 'unknown error');
                        setStatus('is-error', format(t('failed', 'Scan failed: %1$s'), [message]));
                        return;
                    }
                    $lastScanTime.text(t('justNow', 'Last scanned just now')).show();
                    renderReport(response.data, true);
                })
                .fail(function (xhr) {
                    $btn.prop('disabled', false);
                    var message = t('networkError', 'Network error.');
                    if (xhr && xhr.responseJSON && xhr.responseJSON.data && xhr.responseJSON.data.message) {
                        message = xhr.responseJSON.data.message;
                    }
                    setStatus('is-error', format(t('failed', 'Scan failed: %1$s'), [message]));
                });
        });
    });
})(typeof window !== 'undefined' ? window : globalThis);
