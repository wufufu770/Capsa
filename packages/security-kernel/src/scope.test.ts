import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeNetworkTarget, matchScope, normalizeScopeEntry, targetHost } from "./scope.ts";

test("matchScope: no scope, domain globs, exact IPs and CIDR", () => {
  assert.equal(matchScope([], "example.com"), "no_scope");
  assert.equal(matchScope(["example.com"], "example.com"), "in_scope");
  assert.equal(matchScope(["example.com"], "api.example.com"), "out_of_scope");
  assert.equal(matchScope(["*.example.com"], "api.example.com"), "in_scope");
  assert.equal(matchScope(["*.example.com"], "example.com"), "in_scope");
  assert.equal(matchScope(["*.example.com"], "evil-example.com"), "out_of_scope");
  assert.equal(matchScope(["127.0.0.1"], "127.0.0.1"), "in_scope");
  assert.equal(matchScope(["127.0.0.1"], "127.0.0.2"), "out_of_scope");
  assert.equal(matchScope(["10.0.0.0/8"], "10.1.2.3"), "in_scope");
  assert.equal(matchScope(["10.0.0.0/8"], "11.1.2.3"), "out_of_scope");
  assert.equal(matchScope(["10.0.0.0/8"], "10.1.2.3.example.com"), "out_of_scope");
  assert.equal(matchScope(["192.168.1.0/24"], "192.168.1.255"), "in_scope");
  assert.equal(matchScope(["192.168.1.0/24"], "192.168.2.1"), "out_of_scope");
  // IPv6 exact and CIDR.
  assert.equal(matchScope(["::1"], "::1"), "in_scope");
  assert.equal(matchScope(["2001:db8::/32"], "2001:db8:1::5"), "in_scope");
  assert.equal(matchScope(["2001:db8::/32"], "2001:db9::5"), "out_of_scope");
  // Invalid CIDR entries never match.
  assert.equal(matchScope(["10.0.0.0/99"], "10.0.0.1"), "out_of_scope");
});

test("normalizeScopeEntry: accepts domains, wildcards, IPs and CIDR; rejects junk", () => {
  assert.equal(normalizeScopeEntry(" Example.COM "), "example.com");
  assert.equal(normalizeScopeEntry("*.example.com"), "*.example.com");
  assert.equal(normalizeScopeEntry("10.0.0.0/8"), "10.0.0.0/8");
  assert.equal(normalizeScopeEntry("::1"), "::1");
  assert.equal(normalizeScopeEntry("not a host"), null);
  assert.equal(normalizeScopeEntry("10.0.0.0/99"), null);
  assert.equal(normalizeScopeEntry(""), null);
});

test("targetHost: extracts the host from URLs and bare targets", () => {
  assert.equal(targetHost("https://api.example.com:8443/x?y=1"), "api.example.com");
  assert.equal(targetHost("http://127.0.0.1:8080/"), "127.0.0.1");
  assert.equal(targetHost("example.com:443/path"), "example.com");
  assert.equal(targetHost("example.com"), "example.com");
  assert.equal(targetHost("[::1]:8080"), "::1");
  assert.equal(targetHost("not a url"), "not a url".split(":")[0]!.split("/")[0]!.toLowerCase());
});

test("authorizeNetworkTarget: policy and scope must both allow", () => {
  // Policy denied wins over everything.
  assert.deepEqual(
    authorizeNetworkTarget({ target: "https://example.com", scope: ["example.com"], policyAllows: false, policyReason: "domain denied by policy" }),
    { allowed: false, host: "example.com", scope: "in_scope", decision: "deny", reason: "domain denied by policy" },
  );
  // In scope + policy allows.
  assert.equal(authorizeNetworkTarget({ target: "https://example.com/x", scope: ["example.com"], policyAllows: true }).decision, "allow");
  // Out of scope needs confirmation.
  const outOfScope = authorizeNetworkTarget({ target: "https://evil.test", scope: ["example.com"], policyAllows: true });
  assert.equal(outOfScope.allowed, false);
  assert.equal(outOfScope.decision, "ask");
  assert.match(outOfScope.reason, /outside the authorized scope/);
  assert.equal(authorizeNetworkTarget({ target: "https://evil.test", scope: ["example.com"], policyAllows: true, userConfirmed: true }).allowed, true);
  // No scope at all is not a free pass.
  const noScope = authorizeNetworkTarget({ target: "https://example.com", scope: [], policyAllows: true });
  assert.equal(noScope.allowed, false);
  assert.equal(noScope.decision, "ask");
  assert.match(noScope.reason, /no authorized scope/);
  // Invalid target.
  assert.equal(authorizeNetworkTarget({ target: "", scope: ["example.com"], policyAllows: true }).decision, "deny");
});
