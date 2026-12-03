#!/usr/bin/env node
/**
 * Ask GitHub Pages what certificate it holds for the custom domain.
 *
 * Cloudflare terminates TLS for visitors, so every other check in this
 * repository -- the headers, the deploy, the browser suite -- looks at what the
 * *edge* serves. The leg from Cloudflare to GitHub is invisible to all of them,
 * and when the certificate GitHub holds for the domain expires, Cloudflare in
 * "Full (strict)" mode refuses it and visitors get a 526. This connects to the
 * Pages addresses directly, with the custom domain as the SNI name, and reads
 * what comes back.
 *
 *   npm run cert                       # the configured origin
 *   node tools/check-origin-cert.mjs https://example.com/
 *
 * Exit 0: every address that answered holds a good certificate.
 * Exit 1: at least one is expired, expiring, or not for this host.
 * Exit 2: nothing answered, so nothing could be judged. That is not a pass.
 *
 * Run it from somewhere that reaches the internet without a TLS-inspecting
 * proxy. Behind one, the certificate read is the proxy's; the issuer check
 * below says so rather than reporting a clean bill of health.
 */
import tls from "node:tls";

import { origin as configuredOrigin } from "../clent.config.js";
import { assessCertificate, looksLikePublicCa, MIN_DAYS } from "./origin-cert.js";

const target = new URL(process.argv[2] ?? configuredOrigin.replace(/#$/, ""));
const host = target.hostname;

/** GitHub's documented Pages addresses. Any of them should hold the same cert. */
const PAGES = ["185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"];

if (host.endsWith(".github.io")) {
  console.log(`${host} is served on GitHub's own certificate, so there is no ` +
    "custom-domain certificate to check.");
  process.exit(0);
}

/**
 * Read the certificate one address presents. Verification is off on purpose:
 * the point is to read a bad certificate, not to be refused by it.
 */
const read = (address) => new Promise((resolve) => {
  const socket = tls.connect({
    host: address, port: 443, servername: host,
    rejectUnauthorized: false, timeout: 10000,
  }, () => {
    const cert = socket.getPeerCertificate();
    socket.end();
    resolve(cert && Object.keys(cert).length ? { cert } : { error: "sent no certificate" });
  });
  socket.on("timeout", () => { socket.destroy(); resolve({ error: "timed out" }); });
  socket.on("error", (error) => resolve({ error: error.message }));
});

console.log(`\n${host}: the certificate GitHub Pages holds for it\n`);

let judged = 0, failed = 0, intercepted = 0;
for (const address of PAGES) {
  const { cert, error } = await read(address);
  if (error) {
    console.log(`  --    ${address}  ${error}`);
    continue;
  }
  const verdict = assessCertificate(cert, host);
  // A certificate from an issuer GitHub does not use is the proxy's, and it
  // is valid, in date and for the right name -- so judging it would pass, and
  // that pass would be about the proxy. It is set aside, not counted. This
  // used to print a warning and still say "all good" and exit 0, which is
  // exactly the lie the warning existed to prevent.
  if (!looksLikePublicCa(verdict.issuer)) {
    intercepted++;
    console.log(`  --    ${address}  not judged: issued by ${verdict.issuer}`);
    continue;
  }
  judged++;
  console.log(`  ${verdict.ok ? "ok  " : "FAIL"}  ${address}  ` +
    `${verdict.daysLeft} day(s) left, issued by ${verdict.issuer}`);
  console.log(`        covers: ${verdict.names.join(", ") || "nothing"}`);
  for (const problem of verdict.problems) console.log(`        problem: ${problem}`);
  if (!verdict.ok) failed++;
}

if (!judged) {
  console.log(intercepted
    ? "\nNothing could be judged: every certificate came from an issuer GitHub does\n" +
      "not use, which means a TLS-inspecting proxy is re-signing the connection and\n" +
      "what was read is the proxy's certificate. Run this from a network without one.\n" +
      "That is not a pass.\n"
    : "\nNothing answered, so nothing was judged. That is not a pass.\n");
  process.exit(2);
}

if (intercepted) {
  console.log(`\n  note  ${intercepted} address(es) were set aside as proxy-signed; ` +
    `the verdict below covers the ${judged} that were not.`);
}

console.log(failed
  ? `\n${failed} of ${judged} failed. Cloudflare in Full (strict) mode will return a 526.` +
    `\nGitHub renews at about 30 days; under ${MIN_DAYS} means a renewal was missed.\n`
  : `\nAll ${judged} good, with at least ${MIN_DAYS} days in hand.\n`);
process.exit(failed ? 1 : 0);
