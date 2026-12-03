/**
 * Judging the certificate GitHub Pages holds for a custom domain.
 *
 * Cloudflare terminates TLS for visitors, so nothing the site's own checks see
 * says whether the certificate on the *other* leg -- Cloudflare to GitHub --
 * is any good. Under SSL mode "Full (strict)" Cloudflare refuses a bad one and
 * the visitor gets a 526 that no test in this repository could have predicted.
 * The only vantage point that sees it is a direct connection to a Pages
 * address with the custom domain as the SNI name, which is what the CLI does.
 *
 * This file is just the judgement, kept free of the network so it can be
 * tested with certificates that are expired, mismatched or nearly so on demand.
 *
 * @module origin-cert
 */

/** GitHub renews at roughly 30 days out, so under this a renewal was missed. */
export const MIN_DAYS = 21;

/**
 * Does a certificate name cover a host?
 *
 * A wildcard covers exactly one label, as RFC 6125 has it: `*.github.io`
 * covers `jar99.github.io` and does not cover `a.b.github.io` or `github.io`.
 * That is what makes the default GitHub certificate a *mismatch* for a custom
 * domain rather than a cover-all.
 *
 * @param {string} host
 * @param {string} pattern
 */
export function nameCovers(host, pattern) {
  const h = host.toLowerCase().replace(/\.$/, "");
  const p = pattern.toLowerCase().replace(/\.$/, "");
  if (!p.startsWith("*.")) return h === p;
  const suffix = p.slice(1); // ".github.io"
  return h.endsWith(suffix) && !h.slice(0, -suffix.length).includes(".") &&
    h.length > suffix.length;
}

/**
 * Every name a certificate answers to: its SANs, and the subject CN as a
 * fallback for the old certificates that carry no SAN at all.
 *
 * @param {{subjectaltname?: string, subject?: {CN?: string|string[]}}} cert
 * @returns {string[]}
 */
export function namesOf(cert) {
  const names = [];
  for (const entry of String(cert.subjectaltname ?? "").split(",")) {
    const match = /^\s*DNS:(.+?)\s*$/.exec(entry);
    if (match) names.push(match[1]);
  }
  if (!names.length && cert.subject?.CN) names.push(...[cert.subject.CN].flat());
  return names;
}

/**
 * @typedef {object} Verdict
 * @property {boolean} ok
 * @property {string[]} problems   why it failed, in words a person can act on
 * @property {number} daysLeft     negative once expired
 * @property {string[]} names
 * @property {string} issuer
 */

/**
 * Judge one certificate against the host it is supposed to serve.
 *
 * @param {{valid_to?: string, subjectaltname?: string,
 *   subject?: {CN?: string|string[]}, issuer?: {O?: string, CN?: string}}} cert
 *   as `tls.TLSSocket#getPeerCertificate()` returns it
 * @param {string} host the custom domain
 * @param {Date} [now]
 * @param {number} [minDays]
 * @returns {Verdict}
 */
export function assessCertificate(cert, host, now = new Date(), minDays = MIN_DAYS) {
  const problems = [];
  const names = namesOf(cert);
  const expires = new Date(cert.valid_to ?? NaN);
  const issuer = [cert.issuer?.O, cert.issuer?.CN].filter(Boolean).join(" / ") || "unknown";

  // An unparseable date is not "fine": it is a certificate this cannot vouch
  // for, and a monitor that waves those through is worse than none.
  const daysLeft = Number.isNaN(expires.getTime())
    ? NaN
    : Math.floor((expires.getTime() - now.getTime()) / 86400000);

  if (Number.isNaN(daysLeft)) {
    problems.push("the certificate has no readable expiry date");
  } else if (daysLeft < 0) {
    problems.push(`expired ${-daysLeft} day(s) ago`);
  } else if (daysLeft < minDays) {
    problems.push(`expires in ${daysLeft} day(s); GitHub renews at about 30, ` +
      `so a renewal has already been missed`);
  }

  if (!names.some((name) => nameCovers(host, name))) {
    // The default certificate GitHub serves when none was ever provisioned for
    // the custom domain is for *.github.io, and Cloudflare rejects it.
    const github = names.some((name) => name.endsWith("github.io"));
    problems.push(github
      ? `it is GitHub's default certificate (${names.join(", ")}), not one for ` +
        `${host}: none has been provisioned`
      : `it does not cover ${host} (it covers: ${names.join(", ") || "nothing"})`);
  }

  return { ok: problems.length === 0, problems, daysLeft, names, issuer };
}

/**
 * Issuers GitHub Pages actually uses for custom-domain certificates.
 *
 * Not a trust decision -- the certificate is read with verification off -- but
 * a tripwire for the one failure that would make this monitor lie: a
 * TLS-inspecting proxy re-signs the connection, so the certificate read is the
 * proxy's, which is valid, current and for the right name. Everything passes,
 * and nothing has been checked about GitHub at all. An unrecognised issuer is
 * how that shows.
 *
 * @param {string} issuer as Verdict.issuer gives it
 */
export const looksLikePublicCa = (issuer) =>
  /let'?s encrypt|isrg|digicert|sectigo|globalsign|google trust|amazon|zerossl/i.test(issuer);
