"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { isTrustedPortalUrl } = require("../desktop/trusted-origin");

test("trusted Electron URLs require an exact portal origin", () => {
  const portalUrl = "http://127.0.0.1:34567";

  assert.equal(isTrustedPortalUrl(`${portalUrl}/students`, portalUrl), true);
  assert.equal(isTrustedPortalUrl("http://127.0.0.1:34568/", portalUrl), false);
  assert.equal(isTrustedPortalUrl("http://127.0.0.1:34567@evil.example/", portalUrl), false);
  assert.equal(isTrustedPortalUrl("https://127.0.0.1:34567/", portalUrl), false);
  assert.equal(isTrustedPortalUrl("not a URL", portalUrl), false);
});
