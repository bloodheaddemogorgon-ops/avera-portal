"use strict";

function isTrustedPortalUrl(candidateUrl, portalUrl) {
  if (typeof candidateUrl !== "string" || typeof portalUrl !== "string") return false;
  try {
    return new URL(candidateUrl).origin === new URL(portalUrl).origin;
  } catch {
    return false;
  }
}

module.exports = { isTrustedPortalUrl };
