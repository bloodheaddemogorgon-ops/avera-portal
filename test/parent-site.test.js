"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "parent-site", "portal.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "..", "parent-site", "index.html"), "utf8");

class Element {
  constructor() {
    this.children = [];
    this.listeners = {};
    this.textContent = "";
    this.value = "";
    this.hidden = false;
    this.disabled = false;
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.textContent = ""; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
}

function setup(config, fetch, now = Date.now) {
  const elements = new Map();
  const listeners = {};
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  vm.runInNewContext(source, {
    document: {
      getElementById: get, createElement: () => new Element(),
      addEventListener: (name, callback) => { listeners[name] = callback; },
    },
    window: { PARENT_PORTAL_CONFIG: config, setTimeout: () => 1, clearTimeout() {} },
    Date: { now }, URL, AbortSignal, fetch,
  });
  get.visibilityChange = () => listeners.visibilitychange();
  return get;
}

const config = { enabled: true, projectUrl: "https://fixture.supabase.co", publishableKey: "sb_publishable_test" };
const snapshot = {
  grade: "Grade 5",
  classroomNumber: "Room 1",
  teacherName: "Test Teacher",
  gradeTerms: ["Term 1"],
  gradeSubjects: [{ key: "math", label: "Mathematics" }],
  readingPeriods: ["BOSY"],
  readingLanguages: ["English"],
  learners: [{
    name: "Test Learner",
    profile: [{ label: "First name", value: "<img src=x onerror=alert(1)>" }],
    grades: { "Term 1": { math: 90 } },
    reading: { BOSY: { English: { level: "Independent" } } },
    attendance: [{ date: "2026-01-03", status: "Present" }],
  }],
};

test("parent site refuses unconfigured or unsafe destinations", () => {
  for (const candidate of [
    { projectUrl: "", publishableKey: "" },
    { ...config, enabled: false },
    { ...config, projectUrl: "https://fixture.supabase.co.evil.example" },
    { ...config, publishableKey: "sb_secret_test" },
  ]) {
    const get = setup(candidate, () => { throw new Error("Unexpected request"); });
    assert.equal(get("signIn").disabled, true);
    assert.match(get("notice").textContent, /not configured/);
  }
});

test("parent site signs in, renders one learner safely, and clears records on sign-out", async () => {
  assert.doesNotMatch(html, /name="classCode"/);
  const requests = [];
  const get = setup(config, async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/login")) return Response.json({ token: "fictional-token" });
    if (url.endsWith("/session")) return Response.json(snapshot);
    return Response.json({ signedOut: true });
  });
  get("lrn").value = "123456789012";
  get("password").value = "fictional-password";
  await get("signInForm").listeners.submit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(requests[0].options.body), { lrn: "123456789012", password: "fictional-password" });
  assert.equal(get("password").value, "");
  assert.equal(get("dashboard").hidden, false);
  assert.equal(get("dashboardTitle").textContent, "Test Learner");
  assert.equal(get("profile").children[0].children[1].textContent, "<img src=x onerror=alert(1)>");
  assert.equal(get("gradesTable").children[1].children[0].children[1].textContent, "90");
  assert.equal(get("readingCards").children[0].children[1].children[1].textContent, "Independent");
  assert.equal(get("attendanceTable").children[1].children[0].children[1].textContent, "Present");
  assert.equal(requests[1].options.headers.Authorization, "Bearer fictional-token");
  assert.equal(requests[1].options.credentials, "omit");
  assert.equal(requests[1].options.redirect, "error");
  await get("signOut").listeners.click();
  assert.equal(get("dashboard").hidden, true);
  assert.equal(get("profile").children.length, 0);
  assert.equal(get("lrn").value, "");
  assert.equal(requests[2].url.endsWith("/logout"), true);
});

test("parent site reports sign-in, invalid snapshot, and sign-out failures", async () => {
  let mode = "invalid";
  const get = setup(config, async (url) => {
    if (url.endsWith("/login")) {
      return mode === "invalid" ? Response.json({ error: "Sign-in failed." }, { status: 401 })
        : Response.json({ token: "fictional-token" });
    }
    if (url.endsWith("/session")) return Response.json(mode === "bad-snapshot" ? { learners: [] } : snapshot);
    if (mode === "logout-fails") throw new Error("Offline");
    return Response.json({ signedOut: true });
  });
  get("password").value = "wrong";
  await get("signInForm").listeners.submit({ preventDefault() {} });
  assert.equal(get("notice").textContent, "Sign-in failed.");
  assert.equal(get("password").value, "");
  mode = "bad-snapshot";
  await get("signInForm").listeners.submit({ preventDefault() {} });
  assert.match(get("notice").textContent, /could not be displayed/);
  assert.equal(get("dashboard").hidden, true);
  mode = "logout-fails";
  await get("signInForm").listeners.submit({ preventDefault() {} });
  await get("signOut").listeners.click();
  assert.match(get("notice").textContent, /could not be confirmed/);
  assert.equal(get("dashboard").hidden, true);
});

test("parent site clears displayed records when the session expires", async () => {
  let now = 100000;
  const get = setup(config, async (url) => url.endsWith("/login")
    ? Response.json({ token: "fictional-token" }) : Response.json(snapshot), () => now);
  get("password").value = "fictional-password";
  await get("signInForm").listeners.submit({ preventDefault() {} });
  now += 3599999;
  get.visibilityChange();
  assert.equal(get("dashboard").hidden, false);
  now += 1;
  get.visibilityChange();
  assert.equal(get("dashboard").hidden, true);
  assert.equal(get("profile").children.length, 0);
  assert.match(get("notice").textContent, /session has expired/);
});
