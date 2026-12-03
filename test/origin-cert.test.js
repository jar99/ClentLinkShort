/**
 * The origin-certificate judgement.
 *
 * Cloudflare terminates TLS for visitors, so the certificate GitHub holds on
 * the other leg can expire without any other check noticing -- the visitor
 * just gets a 526. These pin down what "bad" means, with certificates built to
 * be each kind of bad, because the real thing cannot be summoned on demand.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  assessCertificate, nameCovers, namesOf, looksLikePublicCa, MIN_DAYS,
} from "../tools/origin-cert.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const inDays = (n) => new Date(NOW.getTime() + n * 86400000).toUTCString();

/** A certificate shaped like tls.TLSSocket#getPeerCertificate() returns. */
const cert = (overrides = {}) => ({
  subject: { CN: "nul.im" },
  subjectaltname: "DNS:nul.im",
  issuer: { O: "Let's Encrypt", CN: "R11" },
  valid_to: inDays(60),
  ...overrides,
});

test("a healthy certificate for the host passes", () => {
  const verdict = assessCertificate(cert(), "nul.im", NOW);
  assert.equal(verdict.ok, true, verdict.problems.join("; "));
  assert.equal(verdict.daysLeft, 60);
});

test("an expired certificate fails, and says how long ago", () => {
  // The case that actually happened: renewal never ran, and 90 days passed.
  const verdict = assessCertificate(cert({ valid_to: inDays(-18) }), "nul.im", NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join(" "), /expired 18 day/);
});

test("a certificate about to expire fails before it is an outage", () => {
  // The point of the monitor: GitHub renews at ~30 days, so a certificate
  // under MIN_DAYS means the renewal has already failed. Finding that out now
  // is the difference between a warning and a 526.
  const soon = assessCertificate(cert({ valid_to: inDays(MIN_DAYS - 1) }), "nul.im", NOW);
  assert.equal(soon.ok, false);
  assert.match(soon.problems.join(" "), /renewal has already been missed/);

  const fine = assessCertificate(cert({ valid_to: inDays(MIN_DAYS + 1) }), "nul.im", NOW);
  assert.equal(fine.ok, true, "a certificate with time left must not alarm");
});

test("GitHub's default certificate is recognised as 'none was provisioned'", () => {
  // What GitHub serves for a custom domain it never issued for. In date, valid,
  // trusted -- and for the wrong name, which Cloudflare rejects.
  const verdict = assessCertificate(
    cert({ subject: { CN: "*.github.io" }, subjectaltname: "DNS:*.github.io, DNS:github.io" }),
    "nul.im", NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join(" "), /default certificate.*none has been provisioned/);
});

test("a certificate for some other name fails and names what it does cover", () => {
  const verdict = assessCertificate(
    cert({ subject: { CN: "example.com" }, subjectaltname: "DNS:example.com" }),
    "nul.im", NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join(" "), /does not cover nul\.im.*example\.com/);
});

test("an unreadable expiry fails rather than being waved through", () => {
  for (const valid_to of [undefined, "", "not a date"]) {
    const verdict = assessCertificate(cert({ valid_to }), "nul.im", NOW);
    assert.equal(verdict.ok, false, `valid_to=${JSON.stringify(valid_to)}`);
    assert.match(verdict.problems.join(" "), /no readable expiry/);
  }
});

test("every problem is reported, not just the first", () => {
  // Expired AND the wrong name is two separate faults with two separate fixes.
  const verdict = assessCertificate(
    cert({ valid_to: inDays(-3), subject: { CN: "*.github.io" },
      subjectaltname: "DNS:*.github.io" }), "nul.im", NOW);
  assert.equal(verdict.problems.length, 2, verdict.problems.join(" | "));
});

test("a wildcard covers exactly one label", () => {
  assert.ok(nameCovers("jar99.github.io", "*.github.io"));
  assert.ok(!nameCovers("github.io", "*.github.io"), "the bare domain is not a label");
  assert.ok(!nameCovers("a.b.github.io", "*.github.io"), "two labels is not one");
  assert.ok(!nameCovers("nul.im", "*.github.io"));
  // And an exact name matches only itself, case-insensitively.
  assert.ok(nameCovers("NUL.im", "nul.IM"));
  assert.ok(!nameCovers("www.nul.im", "nul.im"));
  assert.ok(!nameCovers("evilnul.im", "*.nul.im"), "a suffix is not a label boundary");
});

test("names come from the SANs, falling back to the subject CN", () => {
  assert.deepEqual(namesOf(cert({ subjectaltname: "DNS:a.example, DNS:*.b.example" })),
    ["a.example", "*.b.example"]);
  // Old certificates carry no SAN at all; the CN is then all there is.
  assert.deepEqual(namesOf({ subject: { CN: "legacy.example" } }), ["legacy.example"]);
  // A non-DNS SAN entry is not a hostname and must not be read as one.
  assert.deepEqual(namesOf(cert({ subjectaltname: "IP Address:1.2.3.4, DNS:nul.im" })),
    ["nul.im"]);
  assert.deepEqual(namesOf({}), []);
});

test("a re-signing proxy is told apart from a public CA", () => {
  // The way this monitor could lie: behind a TLS-inspecting proxy the
  // certificate it reads is the proxy's -- valid, in date, for the right name --
  // so every check above passes and nothing about GitHub was looked at. The
  // issuer is the only thing that gives it away.
  assert.ok(looksLikePublicCa("Let's Encrypt / R11"));
  assert.ok(looksLikePublicCa("DigiCert Inc / DigiCert TLS RSA SHA256 2020 CA1"));
  assert.ok(!looksLikePublicCa("Anthropic / Egress Gateway SDS Issuing CA (production)"));
  assert.ok(!looksLikePublicCa("Corporate IT / Zscaler Intermediate Root CA"));
  assert.ok(!looksLikePublicCa("unknown"));
});
