'use strict';

/**
 * One grade, one coverage list: the glue between the website grade (site-grade.js) and the per-module
 * not-checked list a scan also carries.
 *
 * The page used to print two grades: the website grade ("TLS A, Performance A") and a Health Score whose
 * footer said "tlsSecurity, performance not checked" (walk of 2026-11-21). Both were true of different
 * measurements: the website grade reads TLS from a real handshake and performance from the page request,
 * neither of which needs those two modules. This file decides which module entries still belong beside the
 * grade: a module whose category the grade measured itself is not "not checked" there. A category whose
 * evidence did not run stays NOT CHECKED in the grade itself. Reasons go through the one allowlist
 * (not-checked-copy.js customerReason).
 */

const { customerReason, classifyNotChecked } = require('./not-checked-copy');

/** Modules the grade replaces with its own probe, and the category that probe feeds. */
const GRADE_PROBE_MODULES = Object.freeze({ tlsSecurity: 'tls', performance: 'perf' });

/**
 * @param {Array<{module: string, reason?: string}>} entries  a result's notCheckedReasons
 * @param {{categories?: Record<string, {checked?: boolean}>}|null} siteGrade
 * @returns {Array<{module: string, reason: string}>} entries the grade does not already cover, reasons mapped
 */
function notCheckedBesideGrade(entries, siteGrade) {
  const cats = siteGrade && typeof siteGrade === 'object' && siteGrade.categories ? siteGrade.categories : {};
  return (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.module && !(GRADE_PROBE_MODULES[e.module] && cats[GRADE_PROBE_MODULES[e.module]] && cats[GRADE_PROBE_MODULES[e.module]].checked === true))
    .map((e) => ({ module: e.module, reason: customerReason(e.reason, e.module) }));
}

/** Did any check fail to run for want of a browser? Decides the "grade excludes browser checks" line. */
function browserChecksMissing(entries) {
  return (Array.isArray(entries) ? entries : []).some((e) => e && classifyNotChecked(e.reason, e.module) === 'browser');
}

module.exports = { GRADE_PROBE_MODULES, notCheckedBesideGrade, browserChecksMissing };
