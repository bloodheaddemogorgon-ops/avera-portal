"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { createPortalFrontendServer } = require("../portal-frontend");
const { createServer } = require("../server");

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

function normalizeSource(source) {
  return source.replace(/\r\n/g, "\n");
}

test("parent publishing check stays local and reports failures", async () => {
  const script = normalizeSource(await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"));
  const source = script.match(/  \(function\(\)\{\n    var button=\$\("checkParentPublishingButton"\);[\s\S]*?\n  \}\)\(\);/);
  assert.ok(source);
  const button = { addEventListener(_event, listener) { this.click = listener; } };
  const notice = {
    textContent: "",
    classList: {
      error: false,
      add() { this.error = true; },
      remove() { this.error = false; },
    },
  };
  let fails = false;
  const requests = [];
  vm.runInNewContext(source[0], {
    $: (id) => id === "checkParentPublishingButton" ? button : notice,
    api: async (url) => {
      requests.push(url);
      if (fails) throw new Error("Offline");
      return { learners: [{}, {}], classCode: "CLASS-A", parentPasswordsReady: 1 };
    },
  });
  await button.click();
  assert.deepEqual(requests, ["/api/parent-publishing/preview"]);
  assert.match(notice.textContent, /2 students.*Class code: CLASS-A.*1 of 2 have a generated parent password/);
  assert.match(notice.textContent, /does not verify or upload online records/);
  assert.equal(button.disabled, false);
  fails = true;
  await button.click();
  assert.match(notice.textContent, /Unable to check class records: Offline/);
  assert.equal(notice.classList.error, true);
  assert.equal(button.disabled, false);
});

test("online publishing requires confirmation and clears the teacher password", async () => {
  const script = normalizeSource(await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"));
  const source = script.match(/  \(function\(\)\{\n    var details=\$\("onlinePublishingDetails"\);[\s\S]*?\n  \}\)\(\);/);
  assert.ok(source);
  const elements = {};
  const $ = (id) => elements[id] ||= {
    value: "", hidden: false, disabled: false, open: false, textContent: "",
    classList: { toggle() {} },
    addEventListener(name, callback) { this[name] = callback; },
    reportValidity: () => true,
  };
  const requests = [];
  const confirmations = [];
  let confirmed = false;
  vm.runInNewContext(source[0], {
    $, window: { confirm: (message) => { confirmations.push(message); return confirmed; } }, AbortSignal,
    api: async (url, options) => {
      requests.push({ url, options });
      if (url.endsWith("/status")) return { enabled: true };
      return url.endsWith("/unpublish") ? { removed: true, sessionEnded: true }
        : { students: 2, parentPasswordsReady: 1, sessionEnded: true };
    },
  });
  $("onlinePublishingDetails").open = true;
  await $("onlinePublishingDetails").toggle();
  assert.equal($("onlinePublishingForm").hidden, false);
  $("onlineTeacherPassword").value = "fictional-password";
  $("onlinePublishingForm").submit({ preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal($("onlineTeacherPassword").value, "fictional-password");
  confirmed = true;
  $("onlinePublishingForm").submit({ preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests[1].url, "/api/parent-publishing/publish");
  assert.equal(JSON.parse(requests[1].options.body).confirmed, true);
  assert.equal($("onlineTeacherPassword").value, "");
  assert.match($("onlinePublishingNotice").textContent, /2 student records published/);
  assert.match($("onlinePublishingNotice").textContent, /1 of 2 have a generated parent password/);
  assert.match($("onlinePublishingNotice").textContent, /Generate missing passwords.*republish/);
  $("onlineTeacherPassword").value = "fictional-password";
  $("removeOnlineClassCode").value = "OLD-CODE";
  $("unpublishParentRecords").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests[2].url, "/api/parent-publishing/unpublish");
  assert.equal(JSON.parse(requests[2].options.body).classCode, "OLD-CODE");
  assert.match(confirmations[2], /published online data/);
  assert.match(confirmations[2], /will not be changed or deleted/);
  assert.equal($("onlineTeacherPassword").value, "");
});

test("nutrition and RMA cycle tabs keep their own handlers and selection", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const nutritionSwitch = script.match(/function selectNutritionalCycle\(cycle,focusTab\)\{[\s\S]*?\n  \}/);
  const rmaSwitch = script.match(/function setRmaPeriod\(period\)\{[\s\S]*?\n  \}/);
  const nutritionHandlers = script.match(/\$\("nutritionalBosyTab"\)\.onclick=function\(\)\{selectNutritionalCycle\("BOSY",false\)\};\s*\$\("nutritionalEosyTab"\)\.onclick=function\(\)\{selectNutritionalCycle\("EOSY",false\)\};/);
  const rmaHandlers = script.match(/document\.querySelectorAll\("[^"]*\.rma-period-tab"\)\.forEach\(function\(tab\)\{\s*tab\.onclick=function\(\)\{setRmaPeriod\(tab\.dataset\.period\)\};\s*\}\);/);
  assert.ok(nutritionSwitch && rmaSwitch && nutritionHandlers && rmaHandlers);

  function element(id, period) {
    return {
      id,
      dataset: period ? { period } : {},
      attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      focus() {},
    };
  }
  const elements = Object.fromEntries([
    "nutritionalBosyTab", "nutritionalEosyTab", "nutritionalAssessmentPanel",
    "nutritionalMeasurementDateLabelText", "nutritionalRosterHeading",
    "editNutritionalMeasurements", "rmaAssessmentDialog",
  ].map((id) => [id, element(id)]));
  elements.nutritionalRosterRows = { querySelectorAll: () => [] };
  const rmaTabs = ["BOSY", "MOSY", "EOSY"].map((period) => element(`rma${period}`, period));
  const dashboardTab = element("dashboardNutritionEosyTab");
  const nutritionTabs = [elements.nutritionalBosyTab, elements.nutritionalEosyTab];
  const allTabs = [...nutritionTabs, dashboardTab, ...rmaTabs];
  const loadedCycles = [];
  const context = {
    $: (id) => elements[id],
    document: {
      querySelectorAll(selector) {
        if (selector === ".rma-period-tab") return allTabs;
        if (selector === "#rmaPage .rma-period-tab") return rmaTabs;
        throw new Error(`Unexpected selector ${selector}`);
      },
    },
    window: { confirm: () => true },
    nutritionalAssessmentCycle: "BOSY",
    nutritionalMeasurementsSaving: false,
    nutritionalStatusExporting: false,
    nutritionalAssessmentDateSaving: false,
    hasNutritionalMeasurementsChanged: () => false,
    toggleNutritionalMeasurementsEditing() {},
    loadNutritionalStatusRoster() { loadedCycles.push(context.nutritionalAssessmentCycle); },
    rmaData: { periods: ["BOSY", "MOSY", "EOSY"], students: [], template: { grades: [] } },
    rmaPeriod: "BOSY",
    rmaDirty: false,
    renderRmaReport() {},
    renderRmaEntry() {},
  };
  vm.runInNewContext(`${nutritionSwitch[0]}\n${rmaSwitch[0]}\n${nutritionHandlers[0]}\n${rmaHandlers[0]}`, context);

  elements.nutritionalEosyTab.onclick();
  assert.equal(context.nutritionalAssessmentCycle, "EOSY");
  assert.deepEqual(loadedCycles, ["EOSY"]);
  assert.equal(elements.nutritionalEosyTab.attributes["aria-selected"], "true");
  assert.equal(elements.nutritionalRosterHeading.textContent, "EOSY students");
  rmaTabs[1].onclick();
  assert.equal(context.rmaPeriod, "MOSY");
  assert.equal(rmaTabs[1].attributes["aria-selected"], "true");
  assert.equal(elements.nutritionalEosyTab.attributes["aria-selected"], "true");
  assert.equal(dashboardTab.attributes["aria-selected"], undefined);
  elements.nutritionalBosyTab.onclick();
  assert.equal(context.nutritionalAssessmentCycle, "BOSY");
  assert.equal(rmaTabs[1].attributes["aria-selected"], "true");
});

test("nutrition dates follow the selected cycle across saves and overlapping roster loads", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const loader = script.match(/async function loadNutritionalStatusRoster\(\)\{[\s\S]*?\n  \}/);
  assert.ok(loader);
  const ids = [
    "nutritionalMeasurementDate", "exportSF8", "editNutritionalMeasurements",
    "saveNutritionalMeasurements", "nutritionalRosterNotice", "nutritionalRosterCount",
    "nutritionalRosterTable", "nutritionalRosterEmpty", "nutritionalRosterRows",
    "refreshNutritionalRoster",
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, {
    value: "", dataset: {}, classList: { add() {}, remove() {} },
    replaceChildren() {}, querySelectorAll: () => [],
  }]));
  const storedDates = { BOSY: "2025-06-02", EOSY: "2026-03-20" };
  const loads = [];
  const saves = [];
  const context = {
    $: (id) => elements[id],
    nutritionalStatusRosterRequestId: 0,
    nutritionalAssessmentCycle: "BOSY",
    nutritionalAssessmentDates: {},
    nutritionalMeasurementsSaving: false,
    nutritionalStatusExporting: false,
    nutritionalAssessmentDateSaving: false,
    localISODate: () => "2026-12-07",
    filterStudentsForActiveSection: (students) => students,
    updateNutritionalSaveButton() {},
    api(url, options) {
      if (url === "/api/students") {
        return new Promise((resolve, reject) => loads.push({ resolve, reject }));
      }
      assert.equal(url, "/api/nutritional-status/assessment-date");
      const payload = JSON.parse(options.body);
      saves.push(payload);
      storedDates[payload.cycle] = payload.measurementDate;
      return Promise.resolve(payload);
    },
  };
  vm.runInNewContext(loader[0], context);
  const input = elements.nutritionalMeasurementDate;
  const resolveLoad = (index) => loads[index].resolve({
    students: [], nutritionalAssessmentDates: { ...storedDates },
  });

  const bosy = context.loadNutritionalStatusRoster();
  assert.equal(input.disabled, true);
  resolveLoad(0);
  await bosy;
  assert.equal(input.value, "2025-06-02");
  input.value = "2025-06-03";
  await input.onchange();
  assert.deepEqual(saves[0], { cycle: "BOSY", measurementDate: "2025-06-03" });

  context.nutritionalAssessmentCycle = "EOSY";
  const eosy = context.loadNutritionalStatusRoster();
  assert.equal(input.disabled, true);
  assert.equal(input.value, "");
  assert.equal(input.onchange, null);
  resolveLoad(1);
  await eosy;
  assert.equal(input.value, "2026-03-20");
  input.value = "2026-03-21";
  await input.onchange();
  assert.deepEqual(saves[1], { cycle: "EOSY", measurementDate: "2026-03-21" });
  assert.deepEqual(storedDates, { BOSY: "2025-06-03", EOSY: "2026-03-21" });

  const staleEosy = context.loadNutritionalStatusRoster();
  context.nutritionalAssessmentCycle = "BOSY";
  const latestBosy = context.loadNutritionalStatusRoster();
  resolveLoad(3);
  await latestBosy;
  resolveLoad(2);
  await staleEosy;
  assert.equal(input.disabled, false);
  assert.equal(input.value, "2025-06-03");
  input.value = "2025-06-04";
  await input.onchange();
  assert.deepEqual(saves[2], { cycle: "BOSY", measurementDate: "2025-06-04" });
  assert.equal(storedDates.EOSY, "2026-03-21");

  context.nutritionalAssessmentCycle = "EOSY";
  const failed = context.loadNutritionalStatusRoster();
  loads[4].reject(new Error("Roster unavailable"));
  await failed;
  assert.equal(input.disabled, true);
  assert.equal(input.value, "");
  assert.equal(elements.nutritionalRosterNotice.textContent, "Roster unavailable");
});

test("student absence card filters saved dates and reasons by school-year month", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const loader = script.match(/async function loadStudentAbsences\(student,section\)\{[\s\S]*?\n  \}/);
  assert.ok(loader);
  function element() {
    return {
      children: [], textContent: "", value: "", classList: { add() {} },
      setAttribute() {},
      addEventListener(type, handler) { this[type] = handler; },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; this.textContent = ""; },
    };
  }
  const result = {
    studentId: "student-1",
    firstDayOfSchool: "2025-06-02",
    endOfSchoolYear: "2026-03-31",
    absences: [
      { date: "2026-03-02", status: "AbsentX", reason: "<script>unsafe</script>" },
      { date: "2025-07-01", status: "Absent", reason: "" },
    ],
  };
  let response = result;
  const context = {
    document: { createElement: element },
    api: async (url) => {
      assert.equal(url, "/api/students/student-1/attendance/absences");
      if (response instanceof Error) throw response;
      return response;
    },
  };
  vm.runInNewContext(loader[0], context);
  const section = element();
  await context.loadStudentAbsences({ id: "student-1" }, section);
  const content = section.children[1];
  assert.equal(content.children[0].children[0].children[0].textContent, "2");
  const select = content.children[1].children[1];
  assert.equal(select.children[0].textContent, "All months");
  assert.equal(select.children[1].value, "2025-06");
  assert.equal(select.children.at(-1).value, "2026-03");
  const list = content.children[2];
  const entries = list.children;
  assert.equal(entries[0].children[0].children[1].textContent, "<script>unsafe</script>");
  assert.equal(entries[0].children[1].textContent, "Absent");
  assert.equal(entries[1].children[0].children[1].textContent, "No reason provided");
  assert.equal(entries[1].children[1].textContent, "Cutting class");
  select.value = "2025-07";
  select.change();
  assert.equal(content.children[0].children[0].children[0].textContent, "1");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].children[1].textContent, "Cutting class");
  select.value = "2026-01";
  select.change();
  assert.equal(content.children[0].children[0].children[0].textContent, "0");
  assert.equal(list.hidden, true);
  assert.equal(content.children[3].textContent, "No absences recorded for this month.");
  select.value = "";
  select.change();
  assert.equal(list.children.length, 2);
  assert.equal(content.children[0].children[0].children[0].textContent, "2");

  response = { ...result, absences: [] };
  const empty = element();
  await context.loadStudentAbsences({ id: "student-1" }, empty);
  assert.equal(empty.children[1].children[3].textContent, "No absences recorded for this school year.");
  response = new Error("Dates required");
  const failed = element();
  await context.loadStudentAbsences({ id: "student-1" }, failed);
  assert.equal(failed.children[1].textContent, "Unable to load absence summary: Dates required");
});

test("student reading card presents saved PHIL-IRI results and handles empty and failed loads", async () => {
  const script = normalizeSource(await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"));
  const loader = script.match(/async function loadStudentPhilIriProgress\(student,section\)\{[\s\S]*?\n  \}/);
  assert.ok(loader);
  function element(tag) {
    return {
      tag, children: [], textContent: "", classList: { add() {} },
      setAttribute() {},
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; this.textContent = ""; },
    };
  }
  let response = {
    studentId: "student-1",
    assessments: [{
      language: "English", period: "EOSY", assessmentType: "Posttest", assessedDate: "2026-03-20",
      data: {
        gst: { score: 0, totalItems: 20, percentageScore: 0, passed: false },
        individualized: { "Oral Reading": { readingLevel: "Instructional", accuracyPercentage: 90, comprehensionPercentage: 60, wordsPerMinute: 70 } },
        intervention: { progressNotes: "<script>unsafe</script>" },
        autoScoring: { gstScore: 10, gstTotalItems: 20, gstStatus: "INDIVIDUAL ASSESSMENT", modeResults: {
          "Listening Comprehension": { readingLevel: "Independent", comprehension: 0.8, wordsPerMinute: null },
        } },
      },
    }, {
      language: "English", period: "BOSY", assessmentType: "Pretest", assessedDate: "",
      readingLevel: "Instructional",
      data: { autoScoring: { gstScore: 14, gstTotalItems: 20, gstStatus: "PASS GST", passed: true, modeResults: {} } },
    }],
  };
  const context = {
    document: { createElement: element },
    api: async (url) => {
      assert.equal(url, "/api/students/student-1/phil-iri");
      if (response instanceof Error) throw response;
      return response;
    },
  };
  vm.runInNewContext(loader[0], context);
  const section = element("section");
  await context.loadStudentPhilIriProgress({ id: "student-1" }, section);
  const content = section.children[2];
  const english = content.children[0];
  const filipino = content.children[1];
  assert.equal(english.children[0].textContent, "English");
  assert.equal(english.children[1].open, true);
  assert.equal(english.children[2].open, false);
  assert.equal(filipino.children[1].textContent, "No Filipino assessment has been saved yet.");
  const body = english.children[1].children[1];
  const text = (node) => [node.textContent, ...node.children.map(text)].join(" ");
  assert.match(text(body), /0\/20 · 0% · Individual assessment needed/);
  assert.match(text(body), /90% accuracy · 60% comprehension · 70 words per minute/);
  assert.match(text(body), /Listening Comprehension · Auto-scoring/);
  assert.match(text(body), /80% comprehension/);
  assert.match(text(body), /<script>unsafe<\/script>/);
  assert.match(text(english.children[2]), /Reading level:  Not recorded for this screening/);
  assert.doesNotMatch(text(english.children[2]), /Instructional/);

  response = { studentId: "student-1", assessments: [] };
  const empty = element("section");
  await context.loadStudentPhilIriProgress({ id: "student-1" }, empty);
  assert.match(empty.children[2].textContent, /No PHIL-IRI assessments/);
  response = new Error("Please sign in again");
  const failed = element("section");
  await context.loadStudentPhilIriProgress({ id: "student-1" }, failed);
  assert.equal(failed.children[2].textContent, "Unable to load reading progress: Please sign in again");
  response = { studentId: "other", assessments: [] };
  const mismatch = element("section");
  await context.loadStudentPhilIriProgress({ id: "student-1" }, mismatch);
  assert.match(mismatch.children[2].textContent, /invalid reading summary/);
});

test("sidebar stays open after navigation and toggle controls its state", async () => {
  const [html, script, styles] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.css"), "utf8"),
  ]);
  assert.ok(script.indexOf("var calendarState={") < script.indexOf("calendarState.loading=true"), "calendar state is initialized before calendar functions run");
  assert.match(html, /id="menuToggle"[^>]*aria-label="Expand sidebar"[^>]*title="Expand sidebar"[^>]*aria-controls="sidebar"[^>]*aria-expanded="false"/);
  assert.match(html, /<span class="menu-toggle-icon" aria-hidden="true"><\/span>/);
  assert.match(styles, /\.menu-toggle-icon::before\{[^}]*content:"›"/);
  assert.match(styles, /\.menu-toggle\[aria-expanded="true"\] \.menu-toggle-icon::before\{content:"‹"/);
  assert.match(html, /<span class="sr-only">Expand sidebar<\/span>/);
  assert.match(script, /function focusContentSection\(section\)[\s\S]*?target\.focus\(\{preventScroll:true\}\)/);
  const sidebarState = script.match(/function setSidebarOpen\(isOpen\)\{([\s\S]*?)\n  \}/);
  assert.ok(sidebarState, "responsive sidebar state helper exists");
  assert.match(sidebarState[1], /if\(sidebarMobileQuery\.matches\)/);
  assert.match(sidebarState[1], /portal\.classList\.toggle\("sidebar-collapsed",!open\)/);
  assert.match(sidebarState[1], /portal\.classList\.toggle\("sidebar-open",open\)/);
  assert.match(sidebarState[1], /aria-expanded",String\(open\)/);
  assert.match(sidebarState[1], /var label=open\?"Hide sidebar":"Expand sidebar"/);
  assert.match(sidebarState[1], /setAttribute\("aria-label",label\)/);
  assert.match(sidebarState[1], /setAttribute\("title",label\)/);
  assert.match(sidebarState[1], /querySelector\("\.sr-only"\)\.textContent=label/);
  assert.match(script, /sidebarMobileQuery\.addEventListener\("change"/);
  assert.match(script, /function closeSidebar\(\)\{\s*setSidebarOpen\(false\);\s*\}/);
  assert.match(script, /function showParentSection\(targetId\)[\s\S]*?focusContentSection\(\$\(targetId\)\)/);
  assert.doesNotMatch(script, /closeSidebar\(\);\s*\$\("workspace"\)\.scrollTop=0;\s*focusWorkspacePage\(page\)/);
  const parentNavigation = script.match(/document\.querySelectorAll\("\[data-parent-target\]"\)\.forEach\(function\(button\)\{([\s\S]*?)\n  \}\);/);
  assert.ok(parentNavigation, "parent navigation handlers exist");
  assert.doesNotMatch(parentNavigation[1], /closeSidebar\(\)/);
  assert.match(script, /\$\("menuToggle"\)\.onclick=function\(\)\{[\s\S]*?setSidebarOpen\(!isOpen\)/);
  assert.match(styles, /\.portal-view\.sidebar-collapsed \.sidebar\{flex-basis:0;width:0/);
});

test("parent record navigation keeps both menus synchronized", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const source = script.match(/function showParentSection\(targetId\)\{[\s\S]*?\n  \}/);
  assert.ok(source);
  const targets = ["parentStudentInfo", "parentGradesSection", "parentReadingSection", "parentAttendanceSection"];
  const sections = Object.fromEntries(targets.map((target) => [target, { hidden: false }]));
  const buttons = [...targets, ...targets].map((target) => ({
    dataset: { parentTarget: target },
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
  }));
  const focused = [];
  const show = vm.runInNewContext(`${source[0]}; showParentSection`, {
    document: { querySelectorAll: () => buttons },
    $: (id) => sections[id],
    focusContentSection: (section) => focused.push(section),
  });
  for (const target of targets) {
    show(target);
    for (const candidate of targets) {
      assert.equal(sections[candidate].hidden, candidate !== target);
      for (const button of buttons.filter((entry) => entry.dataset.parentTarget === candidate)) {
        assert.equal(button.attributes["aria-current"], candidate === target ? "page" : undefined);
      }
    }
    assert.equal(focused.at(-1), sections[target]);
  }
  assert.equal(focused.length, targets.length);
});

test("unauthenticated entry opens directly to the sign-in portal", async () => {
  const [html, script, styles] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.css"), "utf8"),
  ]);
  assert.doesNotMatch(html, /landingPage|landing-page|landing-cta/);
  assert.match(html, /<img src="\/icon\.png" alt="GraceDesk app icon">/);
  assert.match(html, /<div class="brand-heading">[\s\S]*?<div class="mark has-logo">[\s\S]*?<h1><span aria-label="GraceDesk">GraceDesk<\/span><\/h1>\s*<\/div>/);
  assert.match(html, /class="brand-acronym" aria-label="Grade Records, Assessment and Classroom Essentials"/);
  assert.match(html, /<section class="card" id="authCard" aria-live="polite">/);
  assert.match(script, /\$\("authCard"\)\.hidden=false;/);
  assert.doesNotMatch(script, /landingPage|openSignIn|auth-form-active/);
  assert.match(styles, /body:not\(\.portal-active\)\{\s*align-items:center;\s*grid-template-columns:minmax\(0,1fr\);/);
  assert.match(styles, /body:not\(\.portal-active\)\{[\s\S]*?background:[\s\S]*?var\(--accent\)[\s\S]*?var\(--bg\)/);
  assert.doesNotMatch(styles, /:root\[data-theme="light"\] body\{/);
  assert.match(styles, /body:not\(\.portal-active\) main:has\(#authCard:not\(\[hidden\]\)\)\{\s*display:grid;\s*width:min\(1120px,100%\)/);
  assert.doesNotMatch(styles, /body:not\(\.portal-active\) main:has\(#authCard:not\(\[hidden\]\)\)>\.brand\{\s*display:none/);
  assert.doesNotMatch(styles, /body:not\(\.portal-active\) \.brand-acronym,\s*body:not\(\.portal-active\) \.gd-contact-section\{\s*display:none/);
  assert.match(styles, /body:not\(\.portal-active\) #authCard\{\s*padding:clamp\(24px,3vw,34px\);\s*border:1px solid var\(--line\);\s*border-radius:24px;/);
  assert.match(styles, /body:not\(\.portal-active\) #authCard #auth\{\s*padding:0;\s*border-radius:0;\s*background:transparent;/);
  assert.doesNotMatch(styles, /body:not\(\.portal-active\) \.gd-contact-section\{display:none\}/);
});

test("teacher length of service updates from completed appointment years", async () => {
  const [html, script] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
  ]);
  assert.match(html, /id="teacherProfileLengthOfService"[^>]*readonly/);
  const calculation = script.match(/function calculateTeacherLengthOfService\(firstAppointmentDate,today\)\{[\s\S]*?\n  \}/);
  assert.ok(calculation, "service length calculation exists");
  const calculate = vm.runInNewContext(`${calculation[0]}; calculateTeacherLengthOfService`, { Date });
  assert.equal(calculate("2018-11-25", new Date(2026, 10, 24)), "7 Years");
  assert.equal(calculate("2018-11-25", new Date(2026, 10, 25)), "8 Years");
  assert.equal(calculate("2025-11-25", new Date(2026, 10, 25)), "1 Year");
  assert.equal(calculate("2027-11-25", new Date(2026, 10, 25)), "0 Years");
  assert.equal(calculate("2023-02-29", new Date(2026, 10, 25)), "");
});

test("monthly attendance statistics respect enrollment dates, no-class days and attendance streaks", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const presentCredit = script.match(/function attendancePresentCredit\(status\)\{[\s\S]*?\n  \}/);
  const calculation = script.match(/function calculateMonthlyAttendanceStats\(result,schoolYear\)\{[\s\S]*?\n  \}/);
  assert.ok(presentCredit, "attendance present-credit helper exists");
  assert.ok(calculation, "monthly attendance statistics calculation exists");
  const calculate = vm.runInNewContext(`${presentCredit[0]}; ${calculation[0]}; calculateMonthlyAttendanceStats`);
  const monthData = {
    month: "2025-09",
    noClassDates: ["2025-09-09"],
    dates: [
      "2025-09-01", "2025-09-02", "2025-09-03", "2025-09-04", "2025-09-05",
      "2025-09-08", "2025-09-09", "2025-09-10", "2025-09-11", "2025-09-12",
    ],
    students: [
      {
        gender: "Male",
        attendance: ["Absent", "AbsentX", "Absent", "Absent", "Absent", "Present", "Present", "Tardy", "Present", "Present"],
        remarks: "NLS",
        statusDate: "2025-09-11",
        statusEvents: [{ status: "NLS", date: "2025-09-11" }],
      },
      {
        gender: "Female",
        attendance: ["Present", "Present", "Present", "Present", "Present", "Present", "Present", "Present", "Present", "Present"],
        remarks: "Transferred In",
        statusDate: "2025-09-08",
        statusEvents: [{ status: "Transferred In", date: "2025-09-08" }],
      },
    ],
  };
  const schoolYear = { startDate: "2025-09-01", endDate: "2026-06-30" };
  const result = calculate(monthData, schoolYear);
  assert.equal(result.days, 9);
  assert.equal(result.totals.Male.cutoff, 1);
  assert.equal(result.totals.Female.cutoff, 0);
  assert.equal(result.totals.Female.late, 1);
  assert.equal(result.totals.Male.registered, 0);
  assert.equal(result.totals.Female.registered, 1);
  assert.equal(result.totals.Total.registered, 1);
  assert.equal(result.totals.Male.absentFive, 1);
  assert.equal(result.totals.Male.nls, 1);
  assert.equal(result.totals.Female.transferredIn, 1);
  assert.equal(result.totals.Male.present, 4);
  assert.equal(result.totals.Female.present, 4);
  assert.equal(result.totals.Female.possible, 4);

  monthData.students[1].remarks = "Transferred Out";
  monthData.students[1].statusDate = "2025-09-08";
  const editedResult = calculate(monthData, schoolYear);
  assert.equal(editedResult.totals.Female.late, 0);
  assert.equal(editedResult.totals.Female.transferredIn, 0);
  assert.equal(editedResult.totals.Female.transferredOut, 1);
  assert.equal(editedResult.totals.Female.registered, 0);
});

test("instructional attendance days follow DepEd term blocks and synced non-working holidays", async () => {
  const [script, schoolCalendar, nationalHolidays, html] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "data", "calendar", "deped-2026-2027.json"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "data", "calendar", "philippines-2026.json"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
  ]);
  const calculation = script.match(/function calculateInstructionalAttendanceRows\(calendar,holidays\)\{[\s\S]*?\n  \}/);
  assert.ok(calculation, "instructional attendance calculation exists");
  const calculate = vm.runInNewContext(
    `${calculation[0]}; calculateInstructionalAttendanceRows`,
    { Date },
  );
  const rows = Array.from(
    calculate(JSON.parse(schoolCalendar), JSON.parse(nationalHolidays).holidays),
    (row) => [row.month, row.term, row.days],
  );
  assert.deepEqual(rows, [
    ["2026-06", "Term 1", 12],
    ["2026-07", "Term 1", 23],
    ["2026-08", "Term 1", 19],
    ["2026-09", "Term 1", 1],
    ["2026-09", "Term 2", 11],
    ["2026-10", "Term 2", 22],
    ["2026-11", "Term 2", 19],
    ["2026-12", "Term 2", 4],
    ["2027-01", "Term 3", 20],
    ["2027-02", "Term 3", 20],
    ["2027-03", "Term 3", 17],
    ["2027-04", "Term 3", 0],
  ]);
  assert.match(html, /Instructional Block Start[\s\S]*?Instructional Block End[\s\S]*?Attendance Days Counted/);
  assert.match(script, /api\("\/api\/teacher-calendar\/school-year"\)[\s\S]*?api\("\/api\/teacher-calendar\/holidays\?year="/);
});

test("non-instructional dates are excluded from attendance-day totals", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const presentCredit = script.match(/function attendancePresentCredit\(status\)\{[\s\S]*?\n  \}/);
  const count = script.match(/function countClassDays\(result\)\{[\s\S]*?\n  \}/);
  const calculation = script.match(/function calculateMonthlyAttendanceStats\(result,schoolYear\)\{[\s\S]*?\n  \}/);
  assert.ok(presentCredit, "attendance present-credit helper exists");
  assert.ok(count, "attendance day count helper exists");
  assert.ok(calculation, "monthly attendance calculation exists");
  const helpers = vm.runInNewContext(
    `(function(){${presentCredit[0]};${count[0]};${calculation[0]};return {countClassDays,calculateMonthlyAttendanceStats};})()`,
  );
  const result = {
    month: "2026-06",
    dates: ["2026-06-08", "2026-06-09", "2026-06-10", "2026-06-11", "2026-06-12"],
    noClassDates: [],
    nonInstructionalDates: ["2026-06-08", "2026-06-09"],
    students: [{
      gender: "Female",
      attendance: ["", "", "Present", "Present", "Present"],
      remarks: "",
      statusDate: "",
      statusEvents: [],
    }],
  };
  const stats = helpers.calculateMonthlyAttendanceStats(result, {
    startDate: "2026-06-08",
    endDate: "2027-04-08",
  });
  assert.equal(helpers.countClassDays(result), 3);
  assert.equal(stats.days, 3);
  assert.equal(stats.totals.Female.possible, 3);
  assert.equal(stats.totals.Female.present, 3);
});

test("attendance no-class dates flow into columns after four rows", async () => {
  const styles = await fs.readFile(path.join(__dirname, "..", "assets", "portal.css"), "utf8");
  assert.match(styles, /\.attendance-no-class-summary ul\{[^}]*grid-template-rows:repeat\(4,max-content\);[^}]*grid-auto-flow:column;[^}]*overflow-x:auto/);
});

test("tardy and excused marks count present, and half-day counts as one half", async () => {
  const script = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const presentCredit = script.match(/function attendancePresentCredit\(status\)\{[\s\S]*?\n  \}/);
  const calculation = script.match(/function calculateMonthlyAttendanceStats\(result,schoolYear\)\{[\s\S]*?\n  \}/);
  assert.ok(presentCredit, "attendance present-credit helper exists");
  assert.ok(calculation, "monthly attendance statistics calculation exists");
  const calculate = vm.runInNewContext(
    `(function(){${presentCredit[0]};${calculation[0]};return calculateMonthlyAttendanceStats;})()`,
  );
  const stats = calculate({
    month: "2025-09",
    noClassDates: [],
    dates: ["2025-09-01", "2025-09-02", "2025-09-03", "2025-09-04", "2025-09-05", "2025-09-08"],
    students: [{
      gender: "Female",
      statusEvents: [],
      remarks: "",
      attendance: ["Present", "Tardy", "Excused", "HalfDayPresent", "Absent", "AbsentX"],
    }],
  }, { startDate: "2025-09-01", endDate: "2026-06-30" });
  assert.equal(stats.totals.Female.present, 3.5);
  assert.equal(stats.totals.Female.possible, 6);
});

test("portal records are saved locally even when online storage settings are requested", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portal-local-only-"));
  const databasePath = path.join(directory, "database.sqlite");
  let remoteCalls = 0;
  const backend = createServer({
    storageMode: "dual",
    postgresPool: { async query() { remoteCalls += 1; throw new Error("Online storage must not be used"); } },
    databasePath,
    migrationWorkbookPath: path.join(__dirname, "..", "grade5-portal-database-template.xlsx"),
  });
  const backendUrl = await listen(backend);
  context.after(async () => {
    await close(backend);
    await fs.rm(directory, { recursive: true, force: true });
  });

  const health = await fetch(`${backendUrl}/api/health`);
  assert.deepEqual(await health.json(), { status: "ok", storage: "sqlite" });
  const registration = await fetch(`${backendUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Local Teacher",
      email: "local.teacher@example.com",
      password: "secure-pass-123",
      role: "teacher",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  assert.ok((await fs.stat(databasePath)).size > 0, "local SQLite file stores portal records");
  assert.equal(remoteCalls, 0, "no online database calls are made");
});

test("separate portal frontends serve distinct entries and proxy to one API", async () => {
  const apiRequests = [];
  const backend = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    apiRequests.push({
      method: request.method,
      url: request.url,
      cookie: request.headers.cookie,
      portalEntry: request.headers["x-portal-entry"],
      body: Buffer.concat(chunks).toString("utf8"),
    });
    response.setHeader("Set-Cookie", "portal_session=shared; Path=/; HttpOnly; SameSite=Strict");
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ status: "ok", storage: "sqlite" }));
  });
  const backendUrl = await listen(backend);
  const portals = ["teacher", "parents"].map((entry) =>
    createPortalFrontendServer({ entry, backendUrl }),
  );

  try {
    const portalOrigins = await Promise.all(portals.map(listen));
    assert.equal(new Set(portalOrigins).size, 2);

    for (const [index, entry] of ["teacher", "parents"].entries()) {
      const pageResponse = await fetch(portalOrigins[index]);
      const html = await pageResponse.text();
      const expectedEntry = entry === "teacher" ? "main" : entry;
      assert.equal(pageResponse.status, 200);
      assert.match(html, new RegExp(`<html lang="en" data-portal-entry="${expectedEntry}">`));
      assert.doesNotMatch(html, /portal-entry-links|portal-entry-link/);
      assert.doesNotMatch(html, /id="authAccountType"/);
      assert.match(html, /data-mode="up"/);
      assert.doesNotMatch(html, /data-mode="up" hidden/);
      assert.ok(html.includes(`class="brand-version">${require("../package.json").version}</span>`));
      const apiResponse = await fetch(`${portalOrigins[index]}/api/health`, {
        headers: { Cookie: `portal_session=${entry}` },
      });
      assert.equal(apiResponse.status, 200);
      assert.deepEqual(await apiResponse.json(), { status: "ok", storage: "sqlite" });
      assert.match(apiResponse.headers.get("set-cookie"), /portal_session=shared/);
    }

    for (const pathname of ["/assets/portal.css", "/assets/portal.js"]) {
      const assetResponse = await fetch(`${portalOrigins[0]}${pathname}`);
      assert.equal(assetResponse.status, 200);
      assert.equal(assetResponse.headers.get("cache-control"), "no-cache");
    }

    const faviconResponse = await fetch(`${portalOrigins[0]}/favicon.png`);
    assert.equal(faviconResponse.status, 200);
    assert.match(faviconResponse.headers.get("content-type"), /^image\/png/);
    assert.ok((await faviconResponse.arrayBuffer()).byteLength > 0);

    assert.equal(apiRequests.length, 2);
    assert.deepEqual(apiRequests.map(({ url }) => url), [
      "/api/health",
      "/api/health",
    ]);
    assert.deepEqual(apiRequests.map(({ cookie }) => cookie), [
      "portal_session=teacher",
      "portal_session=parents",
    ]);
    assert.deepEqual(apiRequests.map(({ portalEntry }) => portalEntry), [
      "teacher",
      "parents",
    ]);
  } finally {
    await Promise.all([...portals, backend].map(close));
  }
});

test("combined portal server routes pages and API entry by path and referer", async () => {
  const apiRequests = [];
  const backend = http.createServer((request, response) => {
    apiRequests.push({
      entry: request.headers["x-portal-entry"],
      forwardedFor: request.headers["x-forwarded-for"],
      forwardedProto: request.headers["x-forwarded-proto"],
    });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end("{}");
  });
  const backendUrl = await listen(backend);
  const portal = createPortalFrontendServer({ entry: "all", backendUrl, trustProxy: true });
  try {
    const origin = await listen(portal);
    for (const [route, expected] of [["/", "main"], ["/parents", "parents"]]) {
      const html = await (await fetch(`${origin}${route}`)).text();
      assert.match(html, new RegExp(`data-portal-entry="${expected}"`));
      assert.doesNotMatch(html, /portal-entry-links|portal-entry-link/);
    }
    assert.equal((await fetch(`${origin}/nope`)).status, 404);
    assert.equal((await fetch(`${origin}/admin/extra`)).status, 404);
    assert.equal((await fetch(`${origin}/admin`)).status, 404);

    for (const route of ["/parents", "/"]) {
      await fetch(`${origin}/api/health`, {
        headers: {
          Referer: `${origin}${route}`,
          "X-Forwarded-For": "203.0.113.9, 198.51.100.7",
          "X-Forwarded-Proto": "https",
        },
      });
    }
    assert.deepEqual(apiRequests.map(({ entry }) => entry), ["parents", "teacher"]);
    assert.equal(apiRequests[0].forwardedFor, "198.51.100.7");
    assert.equal(apiRequests[0].forwardedProto, "https");
  } finally {
    await Promise.all([portal, backend].map(close));
  }
});

test("teacher-only desktop server serves only the teacher portal", async () => {
  const portal = createServer({ teacherOnly: true });
  const origin = await listen(portal);

  try {
    const teacherResponse = await fetch(origin);
    const teacherHtml = await teacherResponse.text();
    assert.equal(teacherResponse.status, 200);
    assert.match(teacherHtml, /data-portal-entry="main"/);
    assert.doesNotMatch(teacherHtml, /class="portal-entry-link"/);

    for (const route of ["/parents", "/parents.html", "/admin", "/admin.html"]) {
      const response = await fetch(`${origin}${route}`);
      assert.equal(response.status, 404, `${route} should not be served by the desktop app`);
    }
  } finally {
    await close(portal);
  }
});

test("API-only backend does not serve portal pages or static assets", async () => {
  const backend = createServer({ apiOnly: true });
  const backendUrl = await listen(backend);

  try {
    for (const path of ["/", "/parents", "/icon.png"]) {
      const response = await fetch(`${backendUrl}${path}`);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "Page not found." });
    }
  } finally {
    await close(backend);
  }
});

test("shared API keeps portal sessions isolated across local ports", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portal-session-isolation-"));
  const backend = createServer({
    databasePath: path.join(directory, "database.sqlite"),
    migrationWorkbookPath: path.join(__dirname, "..", "grade5-portal-database-template.xlsx"),
  });
  const backendUrl = await listen(backend);
  context.after(async () => {
    await close(backend);
    await fs.rm(directory, { recursive: true, force: true });
  });

  const registration = await fetch(`${backendUrl}/api/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Portal-Entry": "teacher",
    },
    body: JSON.stringify({
      name: "Portal Session Teacher",
      email: "portal.session.teacher@example.com",
      password: "secure-pass-123",
      role: "teacher",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const teacherCookie = registration.headers.get("set-cookie").split(";")[0];
  assert.match(teacherCookie, /^grade5_session_teacher=/);

  const teacherSession = await fetch(`${backendUrl}/api/auth/session`, {
    headers: { "X-Portal-Entry": "teacher", Cookie: teacherCookie },
  });
  assert.equal(teacherSession.status, 200);

  const parentSession = await fetch(`${backendUrl}/api/auth/session`, {
    headers: { "X-Portal-Entry": "parents", Cookie: teacherCookie },
  });
  assert.equal(parentSession.status, 401);

  const logout = await fetch(`${backendUrl}/api/auth/logout`, {
    method: "POST",
    headers: { "X-Portal-Entry": "teacher", Cookie: teacherCookie },
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /^grade5_session_teacher=;/);
});

test("saved class programs update calendar state through its own event boundary", async () => {
  const script = normalizeSource(await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"));
  const saveFunction = script.match(
    /async function saveTeacherClassProgram\(\)\{([\s\S]*?)\n  \}\n  async function downloadTeacherClassProgram/,
  );
  assert.ok(saveFunction, "class program save handler exists");
  assert.doesNotMatch(saveFunction[1], /calendarState/);
  assert.match(saveFunction[1], /window\.dispatchEvent\(new CustomEvent\("teacherClassProgramSaved",\{detail:result\}\)\)/);
  assert.match(script, /window\.addEventListener\("teacherClassProgramSaved",function\(event\)\{[\s\S]*?calendarState\.teacherProfile\.classProgram=profile\.classProgram;[\s\S]*?renderTeacherClassSchedule\(\)/);
});

test("teacher calendar switches between school-year and weekly class schedule views", async () => {
  const [htmlSource, scriptSource, stylesSource] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.css"), "utf8"),
  ]);
  const html = normalizeSource(htmlSource);
  const script = normalizeSource(scriptSource);
  const styles = normalizeSource(stylesSource);
  assert.match(html, /id="topbarClassScheduleToggle"[^>]*aria-label="Open class schedule"/);
  assert.match(script, /function setPortalPage\(user\)\{[\s\S]*?\$\("topbarClassScheduleToggle"\)\.hidden=user\.role!=="teacher"/);
  assert.match(script, /\$\("topbarClassScheduleToggle"\)\.onclick=function\(\)\{[\s\S]*?showDashboardPage\("tools"\);[\s\S]*?selectToolPanel\("calendarPanel",false\);[\s\S]*?setTeacherCalendarMode\("class-schedule"\)/);
  assert.match(styles, /\.topbar-class-schedule-toggle\{display:grid/);
  assert.match(html, /id="teacherCalendarMode"[^>]*aria-label="Calendar mode"/);
  assert.match(html, /<option value="school-year">School Year Calendar<\/option>/);
  assert.match(html, /<option value="class-schedule">Class Schedule<\/option>/);
  assert.doesNotMatch(html, /teacherCalendarSchoolYearMode|teacherCalendarClassScheduleMode/);
  assert.match(script, /\$\("teacherCalendarMode"\)\.value=mode/);
  assert.match(script, /\$\("teacherCalendarMode"\)\.onchange=function\(\)\{setTeacherCalendarMode\(this\.value\)\}/);
  assert.match(html, /id="teacherCalendarYearView"[^>]*>Year<\/button>/);
  assert.match(html, /id="teacherScheduleShowSaturday" type="checkbox"/);
  assert.match(html, /id="teacherSchedulePreviewWeek"[^>]*aria-controls="teacherScheduleYearLessons">Preview Year/);
  assert.match(html, /id="teacherScheduleYearLessons"[^>]*hidden/);
  assert.match(html, /id="teacherScheduleClearYearLessons"[^>]*>Clear all saved lessons/);
  assert.match(html, /id="teacherScheduleCurrentWeek"[^>]*>Current Week/);
  assert.match(html, /id="teacherScheduleNextWeek"[^>]*>Next Week/);
  assert.match(html, /class="teacher-schedule-term-filter"[^>]*for="teacherScheduleTerm"/);
  assert.match(html, /id="teacherScheduleTerm"[^>]*disabled/);
  assert.doesNotMatch(html, /id="teacherCurriculum(?:Subject|Term|Week|Target|View|Clear|Results)"/);
  assert.doesNotMatch(html, /class="teacher-curriculum-panel"/);
  assert.match(html, /class="teacher-schedule-legend" aria-label="Subject color legend"/);
  assert.match(html, /id="teacherScheduleSyncRegion"[^>]*aria-busy="false"/);
  assert.match(html, /id="teacherScheduleSyncStatus" role="status" aria-live="polite"/);
  assert.match(script, /function loadTeacherScheduleSync\(profile,blocks\)/);
  assert.match(script, /api\("\/api\/teacher-calendar\/schedule-sync"/);
  assert.match(script, /function loadTeacherScheduleCompetencies\(form,selectedWeek,status,replaceExisting,termFilterOnly\)/);
  assert.match(script, /term:calendarState\.selectedScheduleTerm\|\|undefined/);
  assert.match(script, /loadTeacherScheduleCompetencies\(form,week,status,false,true\)/);
  assert.match(script, /api\("\/api\/teacher-calendar\/competencies"/);
  assert.match(script, /form\.elements\.week\.addEventListener\("change"/);
  assert.match(script, /option\.value=entry\.value/);
  assert.match(script, /control\.value=selectedValue/);
  assert.match(script, /scheduleSyncRequestSequence/);
  assert.match(script, /date:calendarDateIso\(new Date\(\)\)/);
  assert.match(styles, /\.teacher-schedule-sync-item\{/);
  const modeSwitcher = script.match(/function setTeacherCalendarMode\(mode\)\{([\s\S]*?)\n    \}/);
  assert.ok(modeSwitcher, "calendar mode switch handler exists");
  assert.match(modeSwitcher[1], /calendarState\.mode=mode/);
  assert.match(modeSwitcher[1], /var enteringSchedule=mode==="class-schedule"&&calendarState\.mode!=="class-schedule"/);
  assert.match(modeSwitcher[1], /if\(enteringSchedule\)calendarState\.currentDate=new Date\(\)/);
  assert.match(modeSwitcher[1], /renderTeacherClassSchedule\(\)/);
  assert.match(modeSwitcher[1], /refreshTeacherScheduleProfile\(\)/);
  assert.doesNotMatch(modeSwitcher[1], /loadTeacherCalendar\(\)/);
  const scheduleProfileRefresh = script.match(/function refreshTeacherScheduleProfile\(\)\{([\s\S]*?)\n    \}/);
  assert.ok(scheduleProfileRefresh, "class schedule refreshes the saved teacher profile");
  assert.match(scheduleProfileRefresh[1], /api\("\/api\/teacher\/profile"\)/);
  assert.match(scheduleProfileRefresh[1], /teacherProfileRefreshSequence/);
  const scheduleEmpty = script.match(/function renderTeacherScheduleEmpty\(message,actionLabel\)\{([\s\S]*?)\n    \}/);
  assert.ok(scheduleEmpty, "empty schedule can guide teachers to setup");
  assert.match(scheduleEmpty[1], /action\.textContent=actionLabel/);
  assert.match(scheduleEmpty[1], /showDashboardPage\("profile"\)/);
  assert.match(scheduleEmpty[1], /selectTeacherProfileTab\(tab\)/);
  assert.match(script, /Save a Class Program in Teacher Profile before synchronizing curriculum lessons\./);
  assert.match(script, /"Set up Class Program"/);
  assert.match(script, /function calendarScheduleWeekOffset\(\)/);
  assert.match(script, /Math\.max\(-1,Math\.min\(1,offset\)\)\*7/);
  assert.match(script, /calendarState\.mode==="class-schedule"&&calendarScheduleWeekOffset\(\)<=-1\)return/);
  assert.match(script, /calendarState\.mode==="class-schedule"&&calendarScheduleWeekOffset\(\)>=1\)return/);
  assert.match(script, /firstSchoolDate=calendarState\.schoolCalendar&&calendarState\.schoolCalendar\.firstDay/);
  assert.match(script, /function renderTeacherCalendarYear\(holidaysByDate,schoolActivitiesByDate,tasksByDate\)[\s\S]*?calendarState\.view="month"/);
  assert.match(script, /calendarGrid\.classList\.remove\("is-month-view"\)/);
  assert.match(script, /calendarGrid\.classList\.toggle\("is-month-view",calendarState\.view==="month"\)/);
  assert.match(styles, /\.teacher-calendar-grid\.is-month-view \.teacher-calendar-day\.is-outside-month\{border-style:dashed;color:var\(--muted\)\}/);
  assert.match(styles, /\.teacher-calendar-grid\.is-month-view \.teacher-calendar-day:not\(\.is-outside-month\):not\(\.is-today\)\{box-shadow:inset 0 0 0 1px/);
  assert.match(script, /function calendarTeacherScheduleBlocks\(profile\)[\s\S]*?profile\.classProgramSubjects[\s\S]*?gradeSection:[\s\S]*?room:/);
  assert.match(script, /\/\^flag\\s\+raising\(\?:\\s\+ceremony\)\?\$\/i/);
  assert.match(script, /schedulePeriods\.sort\(function\(left,right\)\{return left\.start-right\.start\}\)/);
  assert.match(script, /subjectTeacher\.textContent=block\.teacher\+" · "\+block\.startLabel/);
  assert.match(script, /overlapping class schedule conflict/);
  assert.match(styles, /\.teacher-schedule-time\{position:sticky;left:0/);
  assert.match(script, /grid\.style\.gridTemplateColumns="84px repeat\("\+visibleDays\+", minmax\(220px, 1fr\)\)"/);
  assert.match(script, /grid\.style\.gridAutoRows="minmax\(64px, auto\)"/);
  assert.match(script, /slot\.style\.gridRow=gridRow\+" \/ span 1"/);
  assert.match(script, /slot\.style\.gridColumn=String\(scheduleDay\+2\)\+" \/ span 1"/);
  assert.match(script, /createTeacherScheduleLessonField\(\s*form,"Week","week"/);
  assert.match(script, /createTeacherScheduleLessonField\(\s*form,"Day","day"/);
  assert.match(script, /form,"Week","week",weekValue,false,0,\{min:1,max:12\}/);
  assert.match(script, /form,"Day","day",dayValue,false,0,\{min:1,max:5\}/);
  assert.match(script, /control=document\.createElement\("select"\)/);
  assert.match(script, /option\.textContent=\(name==="week"\?"Week ":"Day "\)\+optionValue/);
  const lessonFieldSource = script.match(
    /function createTeacherScheduleLessonField\([\s\S]*?\n    \}\n    function renderTeacherScheduleLessonForm/,
  );
  assert.ok(lessonFieldSource, "weekly lesson fields have a renderer");
  assert.doesNotMatch(lessonFieldSource[0], /teacherScheduleChoice|curriculum details first/);
  assert.match(script, /curriculumRecordId:form\.dataset\.curriculumRecordId/);
  assert.doesNotMatch(styles, /\.teacher-curriculum-/);
  assert.doesNotMatch(script, /control\.disabled=calendarState\.scheduleLessonStatus==="loading"/);
  assert.match(script, /autosaveTimer=window\.setTimeout\(function\(\)\{[\s\S]*?saveLesson\(true\)[\s\S]*?\},700\)/);
  assert.match(script, /Edits save automatically\./);
  assert.match(script, /Retry loading saved details before auto-saving\./);
  assert.match(script, /Saved lesson details could not be loaded\. Saving may replace existing details\./);
  assert.match(script, /function createTeacherScheduleCurriculumSelectField\([\s\S]*?control=document\.createElement\("select"\)/);
  assert.match(script, /form,"Learning Competency","learningCompetency",value,"Choose learning competency"/);
  assert.match(script, /function createTeacherScheduleTopicField\(form,value\)/);
  assert.match(script, /createTeacherScheduleTopicField\(form,saved\.lessonTopic\|\|""\)/);
  assert.match(script, /function updateTeacherScheduleLessonPreview\(form\)/);
  assert.match(script, /slot\.setAttribute\("aria-expanded","false"\)/);
  assert.match(script, /event\.key!=="Enter"&&event\.key!==" "/);
  assert.match(script, /function enableTeacherScheduleLessonDetails\(slot\)/);
  assert.match(script, /function toggleTeacherScheduleLessonDetails\(slot\)/);
  assert.match(script, /grid\.querySelectorAll\("\.teacher-schedule-subject\.is-expanded"\)/);
  assert.match(script, /manualControl\.name="lessonTopicManual"/);
  assert.match(script, /function teacherScheduleTopicValue\(form\)/);
  assert.match(script, /setTeacherScheduleTopicManualMode\(form,topics\.length===0,existingTopic\)/);
  assert.match(script, /lessonTopic:teacherScheduleTopicValue\(form\)/);
  assert.match(script, /control\.name=name/);
  assert.match(script, /option\.textContent=entry\.value/);
  assert.doesNotMatch(script, /createTeacherScheduleLessonField\(\s*form,"Learning Competency"/);
  assert.doesNotMatch(script, /createTeacherScheduleLessonField\(form,"Lesson\/Topic"/);
  assert.match(script, /return record\.learning_competency===competency/);
  assert.match(script, /"Lesson\/Topic","lessonTopic"/);
  assert.match(script, /"Suggested Performance Task","performanceTask"/);
  assert.match(script, /api\("\/api\/teacher-calendar\/lessons\?weekStart="/);
  assert.match(script, /api\("\/api\/teacher-calendar\/lessons\?all=true"\)/);
  assert.match(script, /api\("\/api\/teacher-calendar\/lessons",\{method:"DELETE"\}\)/);
  assert.match(script, /function renderTeacherScheduleYearLessons\(lessons\)/);
  assert.match(styles, /\.teacher-schedule-lesson-form\{display:grid/);
  assert.match(styles, /\.teacher-schedule-lesson-field input,\.teacher-schedule-lesson-field textarea/);
  assert.match(styles, /\.teacher-schedule-subject-name\{overflow-wrap:anywhere/);
  assert.match(styles, /\.teacher-schedule-subject-meta\{overflow-wrap:anywhere/);
  assert.match(styles, /\.teacher-schedule-subject:not\(\.is-expanded\) \.teacher-schedule-subject-meta,\.teacher-schedule-subject:not\(\.is-expanded\) \.teacher-schedule-lesson-form\{display:none\}/);
  assert.match(styles, /\.teacher-schedule-subject\.is-expanded \.teacher-schedule-lesson-form\{display:grid\}/);
  assert.match(styles, /\.teacher-schedule-subject\.is-expanded\{position:absolute/);
  assert.match(styles, /\.teacher-schedule-subject\.s-math/);
  assert.match(styles, /\.teacher-schedule-break\{/);
  assert.match(styles, /\.teacher-schedule-now-marker/);
});

test("MAPEH MPS includes component subjects and combines saved group scores", async () => {
  const [script, html] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
  ]);
  const optionHelper = script.match(/function mpsSubjectOptions\(subjects\)\{[\s\S]*?\n  \}/);
  const subjectValueHelper = script.match(/function mpsEclassSubjectValue\(subject\)\{[\s\S]*?\n  \}/);
  const recordSubjectHelper = script.match(/function mpsEclassRecordSubject\(subject,availableSubjects\)\{[\s\S]*?\n  \}/);
  const recordSelectionHelper = script.match(/function mpsEclassRecordSelection\(subject,availableSubjects\)\{[\s\S]*?\n  \}/);
  const summaryLabelHelper = script.match(/function mpsSummarySubjectLabel\(subject\)\{[\s\S]*?\n  \}/);
  const summaryRowsHelper = script.match(/function mpsSummarySubjectRows\(subjects\)\{[\s\S]*?\n  \}/);
  const totalsHelper = script.match(/function mpsMapehGroupTotals\(records,scoreIndex\)\{[\s\S]*?\n  \}/);
  const scoreHelper = script.match(/function mpsMapehCombinedScore\(records,learnerId,scoreIndex,groupTotals\)\{[\s\S]*?\n  \}/);
  const averageHelper = script.match(/function mpsAverageMapehGroups\(musicMps,peHealthMps\)\{[\s\S]*?\n  \}/);
  const summaryUpdate = script.match(/function updateMpsSummary\(\)\{[\s\S]*?\n  \}/);
  assert.ok(optionHelper, "MAPEH MPS subject options are generated");
  assert.ok(subjectValueHelper, "MPS subjects map to E-Class names");
  assert.ok(recordSubjectHelper, "display subject labels map to configured E-Class values");
  assert.ok(recordSelectionHelper, "MAPEH component subjects map to E-Class groups");
  assert.ok(summaryLabelHelper, "MPS summary subject labels are available");
  assert.ok(summaryRowsHelper, "MAPEH summary includes component rows");
  assert.ok(totalsHelper, "combined MAPEH item totals are validated");
  assert.ok(scoreHelper, "combined MAPEH learner scores are calculated");
  assert.ok(averageHelper, "MAPEH MPS averages both component MPS values");
  assert.ok(summaryUpdate, "MPS summary averages are calculated");

  const helpers = vm.runInNewContext(
    `(function(){${optionHelper[0]};${subjectValueHelper[0]};${recordSubjectHelper[0]};${recordSelectionHelper[0]};${summaryLabelHelper[0]};${summaryRowsHelper[0]};${totalsHelper[0]};${scoreHelper[0]};${averageHelper[0]};return {mpsSubjectOptions,mpsEclassRecordSubject,mpsEclassRecordSelection,mpsSummarySubjectRows,mpsMapehGroupTotals,mpsMapehCombinedScore,mpsAverageMapehGroups};})()`,
  );
  assert.deepEqual(
    Array.from(helpers.mpsSubjectOptions([
      "English", "MAPEH", "GMRC", "Music and Arts", "PE and Health",
    ])),
    ["English", "MAPEH", "Music and Arts", "PE and Health", "GMRC"],
  );
  assert.deepEqual(
    Array.from(helpers.mpsSubjectOptions(["MAPEH", "Music and Arts", "PE and Health"])),
    ["MAPEH", "Music and Arts", "PE and Health"],
  );
  assert.deepEqual(Array.from(helpers.mpsSubjectOptions(["English"])), ["English"]);
  assert.equal(helpers.mpsEclassRecordSubject("EPP", ["EPP"]), "EPP / TLE");
  assert.equal(helpers.mpsEclassRecordSubject("TLE", ["EPP", "TLE"]), "EPP / TLE");
  assert.equal(helpers.mpsEclassRecordSubject("EPP / TLE", ["EPP"]), "EPP / TLE");
  assert.equal(helpers.mpsEclassRecordSubject("EPP / TLE", ["TLE"]), "EPP / TLE");
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.mpsSummarySubjectRows([
      "English", "MAPEH", "Music and Arts", "PE and Health", "GMRC",
    ]))),
    [
      { subject: "English", label: "English", mapehGroup: "" },
      { subject: "MAPEH", label: "MAPEH", mapehGroup: "" },
      { subject: "MAPEH", label: "Music and Arts", mapehGroup: "Music and Arts" },
      { subject: "MAPEH", label: "PE and Health", mapehGroup: "PE and Health" },
      { subject: "GMRC", label: "GMRC", mapehGroup: "" },
    ],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.mpsSummarySubjectRows(["English", "Music and Arts"]))),
    [{ subject: "English", label: "English", mapehGroup: "" }],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.mpsEclassRecordSelection("MAPEH", ["MAPEH"]))),
    { subject: "MAPEH", mapehGroup: "" },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.mpsEclassRecordSelection("Music and Arts", ["MAPEH"]))),
    { subject: "MAPEH", mapehGroup: "Music and Arts" },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.mpsEclassRecordSelection("PE and Health", ["MAPEH"]))),
    { subject: "MAPEH", mapehGroup: "PE and Health" },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.mpsEclassRecordSelection("EPP", ["EPP"]))),
    { subject: "EPP / TLE", mapehGroup: "" },
  );

  const makeScores = (score) => Array.from({ length: 11 }, (_, index) => index === 10 ? score : 0);
  const records = [
    { saved: true, highestScores: makeScores(20), scores: { learner: makeScores("10") } },
    { saved: true, highestScores: makeScores(10), scores: { learner: makeScores("2") } },
  ];
  const totals = Array.from(helpers.mpsMapehGroupTotals(records, 10));
  assert.deepEqual(totals, [20, 10]);
  assert.equal(helpers.mpsMapehCombinedScore(records, "learner", 10, totals), 12);
  assert.equal(helpers.mpsMapehCombinedScore(records, "missing", 10, totals), null);
  assert.equal(helpers.mpsMapehGroupTotals([records[0]], 10), null);
  assert.equal(helpers.mpsAverageMapehGroups(80, 60), 70);
  assert.ok(Number.isNaN(helpers.mpsAverageMapehGroups(80, NaN)));
  assert.match(script, /getRecord\("MAPEH",group\)/);
  assert.match(script, /if\(subject==="MAPEH"&&!mapehGroup\)/);
  assert.match(script, /getRecord\(subject,mapehGroup\)/);
  assert.match(script, /recordSubject:mpsEclassRecordSubject\(subject,available\)/);
  assert.match(script, /subject:subject\.recordSubject/);
  assert.match(summaryUpdate[0], /mpsAverageMapehGroups\(/);
  assert.match(summaryUpdate[0], /mapehGroupMps\["Music and Arts"\]/);
  assert.match(summaryUpdate[0], /mapehGroupMps\["PE and Health"\]/);
  assert.match(html, /MAPEH MPS = the average of Music and Arts MPS and PE and Health MPS/);
});

test("MPS summary PDF downloads in A4 size without a paper-size selector", async () => {
  const [script, html] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "index.html"), "utf8"),
  ]);
  const paperSizeHelper = script.match(/function getMpsSummaryPdfPaperSize\(\)\{[\s\S]*?\n  \}/);
  assert.ok(paperSizeHelper, "MPS PDF paper-size helper exists");
  assert.doesNotMatch(html, /id="mpsSummaryPaperSize"/);
  assert.match(html, /id="downloadMpsSummaryPdf"[^>]*>Download PDF<\/button>/);
  assert.match(script, /renderMpsSummaryPdf\(pdf,\$\("mpsSummaryReport"\)\)/);

  const getPaperSize = vm.runInNewContext(
    `${paperSizeHelper[0]}; getMpsSummaryPdfPaperSize`,
  );
  assert.deepEqual(Array.from(getPaperSize().format), [210, 297]);
  assert.equal(getPaperSize().fileName, "MPS-Summary-A4.pdf");
});
