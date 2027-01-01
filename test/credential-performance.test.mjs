import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialExpiration } from "../lib/account-credentials.mjs";

const token = payload => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;

test("fast expiration paths preserve missing, opaque, invalid and bounded JWT behavior", () => {
  for (const credentials of [undefined, null, {}, { accessToken: "" }, { accessToken: "opaque" }, { accessToken: "a..b" },
    { accessToken: "a.not-json.b" }, { accessToken: 5 }, { accessToken: token(null) },
    { accessToken: token({ exp: "100" }) }, { accessToken: token({ exp: -1 }) }, { accessToken: token({ exp: 1e20 }) }]) {
    assert.equal(credentialExpiration(credentials), Infinity);
  }
  const expiresAt = "2027-01-01T00:00:00Z";
  assert.equal(credentialExpiration({ expiresAt }), Date.parse(expiresAt));
  assert.equal(credentialExpiration({ accessToken: "opaque", expiresAt }), Date.parse(expiresAt));
  assert.equal(credentialExpiration({ accessToken: token({ exp: 100 }), expiresAt }), 100000);
  assert.equal(credentialExpiration({ accessToken: token({ exp: 2e9 }), expiresAt }), Date.parse(expiresAt));
  assert.equal(credentialExpiration({ accessToken: token({ exp: 0 }) }), 0);
  assert.equal(credentialExpiration({ accessToken: token({ exp: 8640000000000 }) }), 8640000000000000);
  assert.equal(credentialExpiration({ expiresAt: "1960-01-01T00:00:00Z" }), Infinity);
});
