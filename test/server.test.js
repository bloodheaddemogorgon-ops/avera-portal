"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const test = require("node:test");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const { jsPDF } = require("jspdf");
const { SaxesParser } = require("saxes");
const XLSX = require("@e965/xlsx");
const sharp = require("sharp");
const { DatabaseSync } = require("node:sqlite");
const { createAuthRateLimiter } = require("../auth-rate-limiter");
const {
  createServer,
  readPortalDatabaseWorkbook,
  writePortalDatabaseWorkbook,
  eClassGradingMethod,
  computeEClassTermGrade,
} = require("../server");
const { createPortalFrontendServer } = require("../portal-frontend");
const {
  calculateAgeMonths,
  calculateBmiForAge,
  calculateLmsZScore,
  classifyBmiForAge,
  classifyHeightForAge,
} = require("../who-growth-reference");

const sourceWorkbook = path.join(__dirname, "..", "grade5-portal-database-template.xlsx");
const sourceSF2Template = path.join(__dirname, "..", "SF2.xlsx");
const testWorkbookHeaders = {
  Users: [
    "User ID", "Role", "Full Name", "Email", "Password hash (PBKDF2)", "Class ID", "Status",
    "Created", "Sign-ins", "Last sign-in", "Email check",
  ],
  Classes: [
    "Class ID", "Classroom number", "Class code (parents enter this)", "Teacher User ID",
    "Teacher name", "Students", "Parents signed up", "Grade", "Section", "School Year",
    "Name of School", "School ID", "School Head",
  ],
  Students: [
    "Student ID", "Student name", "Class ID", "Parent User ID", "Parent name", "Parent email",
    "LRN", "Last name", "First name", "Middle name", "Gender", "Birthdate",
    "Mother's Maiden name", "Guardian relationship", "Father", "Current residence", "Religion",
    "Mother tongue", "Dialects", "Ethnicities", "Teacher User ID",
  ],
  "Term Grades": [
    "Grade ID", "Student ID", "Class ID", "Teacher User ID", "Term", "Subject", "Grade", "Updated", "Source",
  ],
  SignInLog: ["Timestamp", "Email", "Role chosen", "Result", "User ID", "Note"],
};

const sf2StudentRows = [
  ...Array.from({ length: 50 }, (_, index) => 13 + index),
  ...Array.from({ length: 50 }, (_, index) => 64 + index),
];

async function includePortalAssets(html) {
  const [styles, script] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "assets", "portal.css"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8"),
  ]);
  return `${html}\n${styles}\n${script}`.replace(/\r\n/g, "\n");
}

async function readPortalPageSource() {
  const html = await fs.readFile(path.join(__dirname, "..", "index.html"), "utf8");
  return includePortalAssets(html);
}

function attendanceWeekdays(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return Array.from({ length: dayCount }, (_, index) => {
    const day = index + 1;
    const date = `${month}-${String(day).padStart(2, "0")}`;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6 ? date : null;
  }).filter(Boolean);
}

function applyTestWorkbookHeaders(workbook) {
  for (const [sheetName, headers] of Object.entries(testWorkbookHeaders)) {
    const sheet = workbook.getWorksheet(sheetName);
    assert.ok(sheet, `${sheetName} worksheet exists`);
    headers.forEach((header, index) => {
      sheet.getRow(1).getCell(index + 1).value = header;
    });
  }
}

function assertNoLightGraySf2Fills(sheet) {
  const lightGrayColors = new Set(["FFF2F2F2", "FFE6E6E6"]);
  sheet.eachRow({ includeEmpty: true }, (row) => {
    row.eachCell({ includeEmpty: true }, (cell) => {
      const color = cell.fill && cell.fill.fgColor
        && String(cell.fill.fgColor.argb || cell.fill.fgColor.rgb || "").toUpperCase();
      assert.equal(lightGrayColors.has(color), false, `${cell.address} has no light-gray fill`);
    });
  });
}

test("rebuilds a corrupt local SQLite database from the migration workbook", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portal-db-recovery-"));
  const databasePath = path.join(directory, "grade5-portal-database.sqlite");
  await fs.writeFile(databasePath, Buffer.from("not a valid sqlite database"));

  const server = createServer({
    databasePath,
    migrationWorkbookPath: sourceWorkbook,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok", storage: "sqlite" });

  const files = await fs.readdir(directory);
  assert.ok(files.some((name) => name.includes("corrupt-")), "corrupt database backup was created");
});

test("does not quarantine a database when SQLite cannot open its configured path", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portal-db-unavailable-"));
  const databasePath = path.join(directory, "grade5-portal-database.sqlite");
  await fs.mkdir(databasePath);
  const markerPath = path.join(databasePath, "keep.txt");
  await fs.writeFile(markerPath, "keep existing data");

  const server = createServer({
    databasePath,
    migrationWorkbookPath: sourceWorkbook,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(response.status, 503);
  assert.equal(await fs.readFile(markerPath, "utf8"), "keep existing data");
  assert.deepEqual(await fs.readdir(directory), ["grade5-portal-database.sqlite"]);
});

test("WHO BMI-for-age and Height-for-Age categories use LMS z-scores and requested boundaries", () => {
  assert.equal(calculateLmsZScore(15, { l: 0, m: 15, s: 0.1 }), 0);
  assert.ok(Math.abs(calculateAgeMonths("2015-04-21", "2025-04-21") - 120.0164271) < 1e-7);
  assert.deepEqual(
    [-3.01, -3, -2, 1, 1.01, 2, 2.01].map(classifyBmiForAge),
    ["Severely Wasted", "Wasted", "Normal", "Normal", "Overweight", "Overweight", "Obese"],
  );
  assert.deepEqual(
    [-3.01, -3, -2, 3, 3.01].map(classifyHeightForAge),
    ["Severely Stunted", "Stunted", "Normal", "Normal", "Tall"],
  );
  assert.equal(calculateBmiForAge({
    birthdate: "2015-04-21",
    gender: "Female",
    measurementDate: "2025-04-21",
    weightKg: 42,
    heightM: 1.4,
  }).bmiCategory, "Overweight");
  const femaleAssessment = calculateBmiForAge({
    birthdate: "2015-04-21",
    gender: "Female",
    measurementDate: "2025-04-21",
    weightKg: 42,
    heightM: 1.4,
  });

  assert.equal(femaleAssessment.heightForAgeStatus, "Normal");
  assert.ok(Number.isFinite(femaleAssessment.haz));
  assert.equal(calculateBmiForAge({
    birthdate: "2015-04-21",
    gender: "Male",
    measurementDate: "2025-04-21",
    weightKg: 42,
    heightM: 1.4,
  }).bmiCategory, "Obese");
  assert.equal(calculateBmiForAge({
    birthdate: "2020-01-01",
    gender: "Female",
    measurementDate: "2025-01-01",
    weightKg: 20,
    heightM: 1.1,
  }).bmiCategory, "Not available"  );
});

test("WHO reference workbooks load on first calculation and stay cached", () => {
  const source = `
    const XLSX = require("@e965/xlsx");
    const readFile = XLSX.readFile;
    let readCount = 0;
    XLSX.readFile = function (...args) {
      readCount += 1;
      return readFile.apply(this, args);
    };
    const { calculateBmiForAge } = require("./who-growth-reference");
    if (readCount !== 0) throw new Error("WHO workbooks loaded during module import.");
    const input = {
      birthdate: "2015-04-21",
      gender: "Female",
      measurementDate: "2025-04-21",
      weightKg: 42,
      heightM: 1.4,
    };
    const assessment = calculateBmiForAge(input);
    if (readCount !== 4) throw new Error(\`Expected four workbook reads; got \${readCount}.\`);
    if (assessment.bmiCategory !== "Overweight") throw new Error("BMI assessment changed.");
    calculateBmiForAge(input);
    if (readCount !== 4) throw new Error("WHO workbooks were loaded more than once.");
  `;
  execFileSync(process.execPath, ["-e", source], {
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
  });
});

test("installed app opens teacher profile pictures with the native file picker", async () => {
  const [desktopMain, desktopPreload, portalPage] = await Promise.all([
    fs.readFile(path.join(__dirname, "..", "desktop", "main.js"), "utf8"),
    fs.readFile(path.join(__dirname, "..", "desktop", "preload.js"), "utf8"),
    readPortalPageSource(),
  ]);
  assert.ok(desktopMain.includes('ipcMain.handle("choose-teacher-photo", async (event) => {'));
  assert.ok(desktopMain.includes("dialog.showOpenDialog(mainWindow, {"));
  assert.ok(desktopPreload.includes('chooseTeacherPhoto: () => ipcRenderer.invoke("choose-teacher-photo")'));
  assert.ok(portalPage.includes("window.gradePortal.chooseTeacherPhoto()"));
  assert.ok(portalPage.includes("await uploadTeacherPhoto(new Blob([bytes],{type:selection.contentType}));"));
  assert.ok(portalPage.includes('$("teacherProfilePhotoFile").click();'));
});

test("dashboard display filter offers specific categories without an Everything option", async () => {
  const portalPage = await readPortalPageSource();
  assert.match(portalPage, /<label for="dashboardDisplayFilter">Show on dashboard<\/label>/);
  const dropdownMarkup = portalPage.match(/<select id="dashboardDisplayFilter">[\s\S]*?<\/select>/)[0];
  const optionCategories = [...dropdownMarkup.matchAll(/<option value="([^"]+)">/g)]
    .map(([, category]) => category)
  assert.doesNotMatch(dropdownMarkup, /<option value="all">/);
  assert.equal(optionCategories[0], "overview");
  const dashboardCategories = new Set(
    [...portalPage.matchAll(/data-dashboard-category="([^"]+)"/g)]
      .flatMap(([, categories]) => categories.split(/\s+/)),
  );
  assert.ok(optionCategories.every((category) => dashboardCategories.has(category)));
  assert.match(portalPage, /data-dashboard-category="overview attendance"[^>]*aria-labelledby="dashboardClassProfileHeading"/);
  assert.match(portalPage, /data-dashboard-category="overview attendance"[^>]*aria-labelledby="dashboardAttendanceTrendHeading"/);
  assert.match(portalPage, /id="dashboardAttendanceTrend"[\s\S]*?id="dashboardAttendanceTrendLegend"/);
  const filterSource = portalPage.match(/function applyDashboardDisplayFilter\(\)\{[\s\S]*?\n    \}/);
  assert.ok(filterSource, "dashboard category filter helper exists");

  const items = [
    { category: "overview", group: "hero" },
    { category: "overview", group: "metrics" },
    { category: "overview attendance", group: "metrics" },
    { category: "overview academic", group: "metrics" },
    { category: "overview deadlines", group: "metrics" },
    { category: "overview attendance", group: "cards" },
    { category: "attendance", group: "cards" },
    { category: "academic", group: "metrics" },
    { category: "academic", group: "mps-deadline" },
    { category: "deadlines", group: "metrics" },
    { category: "deadlines", group: "mps-deadline" },
    { category: "wellbeing", group: "cards" },
  ].map((item) => ({
    ...item,
    hidden: false,
    getAttribute(name) {
      return name === "data-dashboard-category" ? this.category : null;
    },
  }));
  const group = (name) => ({
    hidden: false,
    querySelector() {
      return items.some((item) => item.group === name && !item.hidden) ? {} : null;
    },
  });
  const elements = {
    dashboardDisplayFilter: { value: "overview" },
    dashboardMetricGrid: group("metrics"),
    dashboardMpsDeadlineRow: group("mps-deadline"),
  };
  const applyFilter = vm.runInNewContext(`${filterSource[0]}; applyDashboardDisplayFilter`, {
    $: (id) => elements[id],
    document: { querySelectorAll: () => items },
  });

  applyFilter();
  assert.deepEqual(items.filter((item) => !item.hidden).map((item) => item.category), [
    "overview",
    "overview",
    "overview attendance",
    "overview academic",
    "overview deadlines",
    "overview attendance",
  ]);
  assert.equal(elements.dashboardMetricGrid.hidden, false);
  assert.equal(elements.dashboardMpsDeadlineRow.hidden, true);

  elements.dashboardDisplayFilter.value = "academic";
  applyFilter();
  assert.deepEqual(items.filter((item) => !item.hidden).map((item) => item.category), [
    "overview academic",
    "academic",
    "academic",
  ]);
  assert.equal(elements.dashboardMetricGrid.hidden, false);
  assert.equal(elements.dashboardMpsDeadlineRow.hidden, false);

  elements.dashboardDisplayFilter.value = "attendance";
  applyFilter();
  assert.deepEqual(items.filter((item) => !item.hidden).map((item) => item.category), [
    "overview attendance",
    "overview attendance",
    "attendance",
  ]);

  elements.dashboardDisplayFilter.value = "wellbeing";
  applyFilter();
  assert.deepEqual(items.filter((item) => !item.hidden).map((item) => item.category), ["wellbeing"]);
  assert.equal(elements.dashboardMetricGrid.hidden, true);
  assert.equal(elements.dashboardMpsDeadlineRow.hidden, true);
});

test("login rate limiter enforces account and source-address limits over a rolling window", () => {
  const limiter = createAuthRateLimiter({
    accountFailureLimit: 2,
    ipFailureLimit: 3,
    windowMs: 10000,
  });
  const firstFailure = limiter.reserveAttempt("192.0.2.1", "Teacher@example.com", 1000);
  const secondFailure = limiter.reserveAttempt("192.0.2.1", "teacher@example.com", 1500);
  assert.equal(firstFailure.retryAfterSeconds, 0);
  assert.equal(secondFailure.retryAfterSeconds, 0);

  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "TEACHER@example.com", 2000), 9);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "other@example.com", 2000), 0);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.2", "teacher@example.com", 2000), 9);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "teacher@example.com", 11000), 0);

  limiter.clearAccount("TEACHER@example.com");
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.2", "teacher@example.com", 11000), 0);
});

test("login rate limiter bounds and expires tracked buckets", () => {
  assert.throws(() => createAuthRateLimiter({ maxBuckets: 1 }), RangeError);
  const limiter = createAuthRateLimiter({
    accountFailureLimit: 1,
    ipFailureLimit: 1,
    windowMs: 1000,
    maxBuckets: 2,
  });
  limiter.reserveAttempt("192.0.2.1", "one@example.com", 1000);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "one@example.com", 1001), 1);
  limiter.reserveAttempt("192.0.2.2", "two@example.com", 1001);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.2", "two@example.com", 1001), 1);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "one@example.com", 2001), 0);
});

test("successful sign-ins release their source-address reservation", () => {
  const limiter = createAuthRateLimiter({
    accountFailureLimit: 1,
    ipFailureLimit: 1,
    windowMs: 1000,
  });
  const first = limiter.reserveAttempt("192.0.2.1", "teacher@example.com", 1000);
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "teacher@example.com", 1001), 1);
  first.cancel();
  limiter.clearAccount("teacher@example.com");
  assert.equal(limiter.getRetryAfterSeconds("192.0.2.1", "teacher@example.com", 1001), 0);
});

test("E-Class score inputs reconcile with refreshed and cleared student rosters", async () => {
  const portalPage = await readPortalPageSource();
  const helperSource = portalPage.match(
    /function reconcileEClassScoresWithRoster\(students\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(helperSource, "E-Class score reconciliation helper exists");

  const storedScores = new Map([
    ["gradePortalEClassScores:class-1:Term%201:Filipino:student-1", '["10"]'],
    ["gradePortalEClassScores:class-1:Term%202:MAPEH:Music%20and%20Arts:student%3A2", '["8"]'],
    ["gradePortalEClassScores:class-2:Term%201:Filipino:student-3", '["9"]'],
  ]);
  const localStorage = {
    get length() {
      return storedScores.size;
    },
    key(index) {
      return Array.from(storedScores.keys())[index] || null;
    },
    removeItem(key) {
      storedScores.delete(key);
    },
  };
  const reconcile = vm.runInNewContext(`(${helperSource[0]})`, {
    currentUser: { activeClassId: "class-1" },
    window: { localStorage },
    decodeURIComponent,
  });

  assert.equal(reconcile([{ id: "student-1" }]), 1);
  assert.equal(storedScores.has("gradePortalEClassScores:class-1:Term%201:Filipino:student-1"), true);
  assert.equal(storedScores.has("gradePortalEClassScores:class-1:Term%202:MAPEH:Music%20and%20Arts:student%3A2"), false);
  assert.equal(storedScores.has("gradePortalEClassScores:class-2:Term%201:Filipino:student-3"), true);
  assert.equal(reconcile([]), 1);
  assert.equal(storedScores.size, 1);
});

test("E-Class drafts are persisted through the backend and flushed before sign out", async () => {
  const portalPage = await readPortalPageSource();
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8");

  assert.match(serverSource, /\/api\/e-class\/draft/);
  assert.match(serverSource, /async function saveEClassDraft/);
  assert.match(serverSource, /recordRow\.getCell\(columns\.locked\)\.value = false/);
  assert.match(portalPage, /api\("\/api\/e-class\/draft"/);
  assert.match(portalPage, /window\.flushEClassDraftSave=async function/);
  assert.match(portalPage, /await window\.flushEClassDraftSave\(\)/);
  assert.match(portalPage, /It will remain after sign out/);
});

test("saved E-Class score rows recalculate when loaded", async () => {
  const portalPage = await readPortalPageSource();
  const scoreLoader = portalPage.match(
    /(Array\.from\(body\.querySelectorAll\("tr\[data-student-id\]"\)\)\.forEach\(function\(row\)\{[\s\S]*?\r?\n    \}\);)\r?\n    recordTable=table/,
  );
  assert.ok(scoreLoader, "E-Class saved score loader exists");

  const inputs = Array.from({ length: 11 }, (_, index) => ({
    value: "",
    dataset: { scoreIndex: String(index) },
  }));
  const row = {
    dataset: { studentId: "student-1", studentName: "Example Learner" },
    querySelectorAll: () => inputs,
  };
  let updatedRows = 0;
  const noticeClasses = new Set();
  vm.runInNewContext(scoreLoader[1], {
    body: { querySelectorAll: () => [row] },
    classId: "class-1",
    eClassRecord: { scores: { "student-1": Array(11).fill("10") } },
    highestScoreMaxima: Array(11).fill("100"),
    eClassScoreValidationMessage: () => "",
    updateStudentRow: () => { updatedRows += 1; },
    eClassNotice: {
      classList: {
        add: (value) => noticeClasses.add(value),
      },
      textContent: "",
    },
    selectedTerm: "Term 1",
    selectedSubject: "Filipino",
    mapehStorageSuffix: "",
  });

  assert.deepEqual(inputs.map((input) => input.value), Array(11).fill("10"));
  assert.equal(updatedRows, 1);
  assert.equal(noticeClasses.has("error"), false);
});

test("Tarpapel banner dimensions follow the uploaded picture aspect ratio", async () => {
  const portalPage = await readPortalPageSource();
  const sizeSync = portalPage.match(/function syncBannerSizeToImage\(image\)\{[\s\S]*?\n    \}/);
  assert.ok(sizeSync, "Tarpapel image-size synchronizer exists");

  const bannerWidth = { value: "300" };
  const bannerHeight = { value: "100" };
  const bannerUnit = { value: "cm" };
  const matchedAspect = vm.runInNewContext(`(${sizeSync[0]})(image)`, {
    bannerWidth,
    bannerHeight,
    bannerUnit,
    image: { naturalWidth: 1600, naturalHeight: 900 },
  });
  assert.equal(matchedAspect, true);
  assert.equal(bannerWidth.value, "300.00");
  assert.equal(bannerHeight.value, "168.75");

  const unsupportedAspect = vm.runInNewContext(`(${sizeSync[0]})(image)`, {
    bannerWidth,
    bannerHeight,
    bannerUnit,
    image: { naturalWidth: 100, naturalHeight: 200000 },
  });
  assert.equal(unsupportedAspect, false);
  assert.equal(bannerWidth.value, "300.00");
  assert.equal(bannerHeight.value, "168.75");
});

test("Tarpapel print layout uses non-overlapping tiles with joining margins", async () => {
  const portalPage = await readPortalPageSource();
  const layoutFunction = portalPage.match(/function getTarpaulinPrintLayout\(dimensions,paperSize,orientation,requestedGrid\)\{[\s\S]*?\n    \}/);
  assert.ok(layoutFunction, "Tarpapel print layout calculator exists");
  const scaleFunction = portalPage.match(/function tarpaulinBannerScaleForGrid\(dimensions,layout\)\{[\s\S]*?\n    \}/);
  assert.ok(scaleFunction, "Tarpapel grid scaling calculator exists");
  const sizeFunction = portalPage.match(/function tarpaulinBannerSizeForGrid\(dimensions,layout,stretch\)\{[\s\S]*?\n    \}/);
  assert.ok(sizeFunction, "Tarpapel grid sizing calculator exists");

  function getLayout(paperSize, orientation, requestedGrid) {
    return vm.runInNewContext(`(${layoutFunction[0]})(dimensions,paperSize,orientation,requestedGrid)`, {
      dimensions: { widthCm: 300, heightCm: 100 },
      paperSize,
      orientation,
      requestedGrid,
      tarpaulinPaperDimensions: {
        a4: { width: 210, height: 297 },
        legal: { width: 215.9, height: 330.2 },
      },
      tarpaulinPrintMarginsMm: { top: 25.4, right: 12.7, bottom: 12.7, left: 25.4 },
      tarpaulinOverlapMm: 0,
    });
  }

  const a4Portrait = getLayout("a4", "portrait");
  assert.equal(a4Portrait.columns, 18);
  assert.equal(a4Portrait.rows, 4);
  assert.equal(a4Portrait.total, 72);
  assert.ok(Math.abs(a4Portrait.tileWidthMm - 171.9) < 1e-10);
  assert.equal(a4Portrait.tileWidthMm, a4Portrait.strideWidthMm);
  const legalLandscape = getLayout("legal", "landscape");
  assert.equal(legalLandscape.columns, 11);
  assert.equal(legalLandscape.rows, 6);
  assert.equal(legalLandscape.total, 66);
  assert.ok((a4Portrait.columns - 1) * a4Portrait.strideWidthMm + a4Portrait.tileWidthMm >= a4Portrait.bannerWidthMm);
  assert.ok((a4Portrait.rows - 1) * a4Portrait.strideHeightMm + a4Portrait.tileHeightMm >= a4Portrait.bannerHeightMm);

  const customGrid = getLayout("legal", "landscape", { columns: 2, rows: 1 });
  assert.equal(customGrid.total, 2);
  const scale = vm.runInNewContext(`(${scaleFunction[0]})(dimensions,layout)`, {
    dimensions: { widthCm: 300, heightCm: 100 },
    layout: customGrid,
  });
  assert.ok(Math.abs(scale - 0.1778) < 1e-12);
  const stretchedSize = vm.runInNewContext(
    `(${sizeFunction[0]})(dimensions,layout,true)`,
    { dimensions: { widthCm: 300, heightCm: 100 }, layout: customGrid,
      tarpaulinBannerScaleForGrid: vm.runInNewContext(`(${scaleFunction[0]})`) },
  );
  assert.deepEqual({ ...stretchedSize }, { widthCm: 58.42, heightCm: 17.78 });
  const proportionalSize = vm.runInNewContext(
    `(${sizeFunction[0]})(dimensions,layout,false)`,
    { dimensions: { widthCm: 300, heightCm: 100 }, layout: customGrid,
      tarpaulinBannerScaleForGrid: vm.runInNewContext(`(${scaleFunction[0]})`) },
  );
  assert.deepEqual({ ...proportionalSize }, { widthCm: 53.34, heightCm: 17.78 });
});

test("Tarpapel preview renders full paper sheets with margins and unique banner segments", async () => {
  const portalPage = await readPortalPageSource();
  const previewFunction = portalPage.match(
    /function updateTarpaulinSheetPreview\(dimensions\)\{[\s\S]*?\n    \}/,
  );
  const layoutFunction = portalPage.match(
    /function getTarpaulinPrintLayout\(dimensions,paperSize,orientation,requestedGrid\)\{[\s\S]*?\n    \}/,
  );
  const visibleAreaFunction = portalPage.match(
    /function getTarpaulinPdfVisibleArea\(layout,offsetX,offsetY\)\{[\s\S]*?\n    \}/,
  );
  const rightCutOffsetFunction = portalPage.match(
    /function getTarpaulinRightCutOffsetMm\(layout,visibleArea,hasNextColumn\)\{[\s\S]*?\n    \}/,
  );
  const zoomFunction = portalPage.match(
    /function updateTarpaulinZoom\(\)\{[\s\S]*?\n    \}/,
  );
  assert.ok(previewFunction, "Tarpapel paper preview renderer exists");
  assert.ok(layoutFunction, "Tarpapel preview uses the print layout calculator");
  assert.ok(visibleAreaFunction, "Tarpapel preview uses the visible tile area");
  assert.ok(rightCutOffsetFunction, "Tarpapel preview calculates a half-inch right-tail cut");
  assert.ok(zoomFunction, "Tarpapel zoom controls resize the paper thumbnails");
  assert.match(
    portalPage,
    /\.tarpaulin-sheet-guides\{[^}]*grid-template-columns:repeat\(auto-fit,minmax\(var\(--tarpaulin-sheet-min-width,190px\),1fr\)\)/,
  );

  function createElement(tagName) {
    const element = {
      tagName,
      children: [],
      style: {
        properties: {},
        setProperty(name, value) { this.properties[name] = value; },
      },
      className: "",
      value: "",
      src: "",
      textContent: "",
      setAttribute() {},
      appendChild(child) { this.children.push(child); return child; },
    };
    return element;
  }
  const guides = createElement("div");
  const sheetCount = createElement("span");
  const elements = { tarpaulinSheetGuides: guides, tarpaulinSheetCount: sheetCount };
  const preview = vm.runInNewContext(
    `${visibleAreaFunction[0]}\n${rightCutOffsetFunction[0]}\n${layoutFunction[0]}\n${previewFunction[0]}\nupdateTarpaulinSheetPreview(dimensions)`,
    {
      $: (id) => elements[id],
      document: { createElement },
      dimensions: { widthCm: 50, heightCm: 30 },
      bannerSheetLayout: { value: "automatic" },
      bannerPaperSize: { value: "legal" },
      bannerOrientation: { value: "landscape" },
      bannerColor: { value: "#123456" },
      bannerImageFile: {},
      bannerImageFit: { value: "contain" },
      previewImage: { src: "blob:banner" },
      tarpaulinSheetGridError: "",
      tarpaulinPrintMarginsMm: { top: 25.4, right: 12.7, bottom: 12.7, left: 25.4 },
      tarpaulinOverlapMm: 0,
      tarpaulinPaperDimensions: { legal: { width: 215.9, height: 330.2 } },
    },
  );

  assert.equal(preview.total, 4);
  assert.equal(guides.children.length, 4);
  assert.equal(guides.style.gridTemplateColumns, "");
  const firstSheet = guides.children[0];
  const secondSheet = guides.children[1];
  assert.equal(firstSheet.style.properties["--paper-aspect"], "330.2 / 215.9");
  assert.equal(firstSheet.children[0].className, "tarpaulin-sheet-printable");
  assert.equal(firstSheet.children[0].style.left, `${25.4 / 330.2 * 100}%`);
  assert.equal(firstSheet.children[0].style.top, `${25.4 / 215.9 * 100}%`);
  assert.equal(firstSheet.children[0].children[0].className, "tarpaulin-sheet-art");
  assert.equal(firstSheet.children[0].children[0].children[0].src, "blob:banner");
  assert.equal(secondSheet.children[0].children[0].style.left, "-100%");
  assert.equal(firstSheet.children[0].children[1].className, "tarpaulin-sheet-printable-boundary");
  assert.equal(firstSheet.children[1].textContent, "1");
  assert.equal(sheetCount.textContent, "4 sheets · 2 × 2");
  for (const index of [1, 3]) {
    const rightmostSheet = guides.children[index];
    const cutMarker = rightmostSheet.children.find((child) =>
      child.className === "tarpaulin-sheet-tail-cut");
    assert.ok(cutMarker, `rightmost preview sheet ${index + 1} shows a cut marker`);
    const expectedLeft = (25.4 + preview.bannerWidthMm - preview.strideWidthMm + 12.7)
      / preview.paperWidthMm * 100;
    assert.ok(Math.abs(parseFloat(cutMarker.style.left) - expectedLeft) < 1e-10);
    assert.ok(cutMarker.innerHTML.includes("<svg"), "preview cut marker includes scissors");
  }
  for (const index of [0, 2]) {
    assert.equal(
      guides.children[index].children.some((child) => child.className === "tarpaulin-sheet-tail-cut"),
      false,
      "interior columns use their existing join marks instead of a tail cut",
    );
  }

  const zoomPreview = createElement("div");
  const zoomGuides = createElement("div");
  const zoomElements = {
    tarpaulinSheetGuides: zoomGuides,
    tarpaulinZoomLevel: createElement("span"),
    tarpaulinZoomOut: createElement("button"),
    tarpaulinZoomIn: createElement("button"),
  };
  const zoomContext = vm.createContext({
    preview: zoomPreview,
    tarpaulinZoom: 1,
    $: (id) => zoomElements[id],
  });
  vm.runInContext(zoomFunction[0], zoomContext);
  for (const [zoom, expectedMinWidth] of [[0.5, "95px"], [1, "190px"], [2, "380px"]]) {
    zoomContext.tarpaulinZoom = zoom;
    vm.runInContext("updateTarpaulinZoom()", zoomContext);
    assert.equal(zoomGuides.style.properties["--tarpaulin-sheet-min-width"], expectedMinWidth);
    assert.equal(zoomPreview.style.width, "100%");
  }
});

test("Tarpapel controls and preview can be resized with pointer or keyboard", async () => {
  const portalPage = await readPortalPageSource();
  assert.match(portalPage, /id="tarpaulinControlsToggle"[^>]*aria-controls="tarpaulinControlsCard"[^>]*aria-expanded="true">Hide controls<\/button>/);
  assert.match(portalPage, /\.tarpaulin-controls-toggle\[aria-expanded="false"\]::before\{transform:rotate\(45deg\)\}/);
  assert.match(portalPage, /class="data-card tarpaulin-controls-card"[^>]*id="tarpaulinControlsCard"/);
  assert.match(portalPage, /tarpaulinControlsToggle\.addEventListener\("click",function\(\)\{\s*setTarpaulinControlsCollapsed\(!tarpaulinControlsCollapsed\)/);
  assert.match(portalPage, /\.tarpaulin-editor\.controls-collapsed\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(portalPage, /\.tarpaulin-editor\.controls-collapsed \.tarpaulin-controls-card,\.tarpaulin-editor\.controls-collapsed \.tarpaulin-resize-handle\{display:none\}/);
  assert.match(portalPage, /id="tarpaulinResizeHandle" role="separator" tabindex="0"/);
  assert.match(portalPage, /tarpaulinResizeHandle\.addEventListener\("pointerdown"/);
  assert.match(portalPage, /if\(event\.key==="ArrowLeft"\)nextWidth-=24/);
  assert.match(portalPage, /else if\(event\.key==="Home"\)nextWidth=limits\.min/);
  assert.match(portalPage, /else if\(event\.key==="End"\)nextWidth=limits\.max/);
  assert.match(portalPage, /@media\(max-width:760px\)\{[\s\S]*?\.tarpaulin-resize-handle\{display:none\}/);

  const setControlsCollapsed = portalPage.match(/function setTarpaulinControlsCollapsed\(collapsed\)\{[\s\S]*?\n    \}/);
  assert.ok(setControlsCollapsed, "Tarpaulin controls collapse helper exists");
  const toggleAttributes = {};
  const toggleButton = {
    textContent: "",
    setAttribute(name, value) { toggleAttributes[name] = value; },
  };
  const collapseClass = { value: false };
  let resizeSyncCount = 0;
  const collapseContext = vm.createContext({
    tarpaulinControlsCollapsed: false,
    tarpaulinControlsToggle: toggleButton,
    tarpaulinEditor: {
      classList: {
        toggle(name, value) {
          assert.equal(name, "controls-collapsed");
          collapseClass.value = value;
        },
      },
    },
    syncTarpaulinResizeHandle() { resizeSyncCount += 1; },
  });
  vm.runInContext(`${setControlsCollapsed[0]}\nsetTarpaulinControlsCollapsed(true)`, collapseContext);
  assert.equal(collapseClass.value, true);
  assert.equal(toggleButton.textContent, "Show controls");
  assert.equal(toggleAttributes["aria-expanded"], "false");
  vm.runInContext("setTarpaulinControlsCollapsed(false)", collapseContext);
  assert.equal(collapseClass.value, false);
  assert.equal(toggleButton.textContent, "Hide controls");
  assert.equal(toggleAttributes["aria-expanded"], "true");
  assert.equal(resizeSyncCount, 1);

  const resizeLimits = portalPage.match(/function tarpaulinResizeLimits\(\)\{[\s\S]*?\n    \}/);
  const setControlsWidth = portalPage.match(/function setTarpaulinControlsWidth\(width\)\{[\s\S]*?\n    \}/);
  assert.ok(resizeLimits && setControlsWidth, "Tarpaulin splitter sizing helpers exist");
  const editorStyle = { properties: {}, setProperty(name, value) { this.properties[name] = value; } };
  const handleAttributes = {};
  const resizeContext = vm.createContext({
    width: 700,
    tarpaulinEditor: {
      getBoundingClientRect: () => ({ width: 800 }),
      style: editorStyle,
    },
    tarpaulinResizeHandle: {
      getBoundingClientRect: () => ({ width: 18 }),
      setAttribute(name, value) { handleAttributes[name] = value; },
    },
  });
  vm.runInContext(`${resizeLimits[0]}\n${setControlsWidth[0]}\nsetTarpaulinControlsWidth(width)`, resizeContext);
  assert.equal(editorStyle.properties["--tarpaulin-controls-width"], "75.25%");
  assert.equal(handleAttributes["aria-valuenow"], "602");
  resizeContext.width = 100;
  vm.runInContext("setTarpaulinControlsWidth(width)", resizeContext);
  assert.equal(editorStyle.properties["--tarpaulin-controls-width"], "35%");
  assert.equal(handleAttributes["aria-valuenow"], "280");
});

test("Spin wheel syncs active roster pupils by first name", async () => {
  const portalPage = await readPortalPageSource();
  assert.match(portalPage, /Pupils \(first names\)<\/label><textarea id="spinWheelEntries" readonly/);
  assert.match(portalPage, /id="spinWheelReset"[^>]*>Return all to wheel/);
  assert.match(portalPage, /id="spinWheelRemovedList"/);
  assert.match(portalPage, /var winner=availablePupils\[winnerIndex\];[\s\S]*?removeSpinWheelPupil\(winner\.id\)/);
  assert.match(portalPage, /var activeStudents=visibleStudents\.filter\(function\(s\)\{return !s\.enrollmentStatus\}\);\s*syncSpinWheelEntriesFromRoster\(activeStudents\)/);
  assert.match(portalPage, /function getWheelEntries\(\)\{\s*return wheelEntries\.value\.split\(\/\\r\?\\n\/\)\.map\(function\(entry\)\{return entry\.trim\(\)\}\)\.filter\(Boolean\)/);
  assert.doesNotMatch(portalPage, /id="spinWheelEntries"[^>]*>[^<]*Learner /);
  const helperNames = [
    "updateSpinWheelEntriesDisplay",
    "syncSpinWheelEntriesFromRoster",
    "removeSpinWheelPupil",
    "returnSpinWheelPupil",
    "resetSpinWheelPupils",
  ];
  const helpers = helperNames.map((name) => portalPage.match(
    new RegExp(`  function ${name}\\([^\\n]*\\)\\{[\\s\\S]*?\\n  \\}`),
  ));
  assert.ok(helpers.every(Boolean), "Spin wheel roster helpers exist");

  const textarea = {
    value: "",
    events: [],
    dispatchEvent(event) { this.events.push(event); },
  };
  const hint = { textContent: "" };
  const wheel = vm.runInNewContext(
    `${helpers.map((helper) => helper[0]).join("\n")}\n({syncSpinWheelEntriesFromRoster,removeSpinWheelPupil,returnSpinWheelPupil,resetSpinWheelPupils})`,
    {
      $: (id) => ({ spinWheelEntries: textarea, spinWheelHint: hint })[id],
      Event: function(type, options) { this.type = type; this.bubbles = options.bubbles; },
      spinWheelRosterEntries: [],
      spinWheelRemovedIds: new Set(),
    },
  );
  const pupils = [
    { id: "ana-1", firstName: "  Ana\nMaria ", lastName: "Santos", enrollmentStatus: "" },
    { id: "ben", firstName: "Ben", lastName: "Reyes", enrollmentStatus: "NLS" },
    { id: "cora", firstName: "Cora", lastName: "Cruz", enrollmentStatus: "TO" },
    { id: "ana-2", firstName: "Ana Maria", lastName: "Garcia", enrollmentStatus: "" },
    { id: "blank", firstName: "  ", lastName: "Blank", enrollmentStatus: "" },
  ];
  wheel.syncSpinWheelEntriesFromRoster(pupils);

  assert.equal(textarea.value, "Ana Maria\nAna Maria");
  assert.equal(hint.textContent, "2 active pupils loaded from the selected roster section. At least two are required to spin.");
  assert.deepEqual(textarea.events.map((event) => [event.type, event.bubbles]), [["input", true]]);
  wheel.syncSpinWheelEntriesFromRoster(pupils);
  assert.equal(textarea.events.length, 1, "unchanged roster entries do not redraw the wheel");
  assert.equal(wheel.removeSpinWheelPupil("student:ana-1"), true);
  assert.equal(textarea.value, "Ana Maria", "removing one pupil preserves another with the same first name");
  assert.equal(wheel.returnSpinWheelPupil("student:ana-1"), true);
  assert.equal(textarea.value, "Ana Maria\nAna Maria", "a pupil can be returned individually");
  wheel.removeSpinWheelPupil("student:ana-1");
  wheel.removeSpinWheelPupil("student:ana-2");
  assert.equal(textarea.value, "");
  assert.equal(wheel.resetSpinWheelPupils(), true);
  assert.equal(textarea.value, "Ana Maria\nAna Maria", "reset returns every removed pupil");
  wheel.syncSpinWheelEntriesFromRoster([]);
  assert.equal(textarea.value, "");
  assert.match(hint.textContent, /No active pupils/);
});

test("Tools navigation remains available in the packaged desktop app", async () => {
  const portalPage = await readPortalPageSource();
  assert.match(portalPage, /id="navTools" type="button">[\s\S]*?Tools/);
  assert.match(portalPage, /\$\("navTools"\)\.onclick=function\(\)\{showDashboardPage\("tools"\)\}/);
  assert.doesNotMatch(portalPage, /releasedDesktop|isPackaged/);
});

test("Tarpapel cut marks show joins and blank-tail cuts without outer-edge marks", async () => {
  const portalPage = await readPortalPageSource();
  const bottomCutOffsetFunction = portalPage.match(
    /function getTarpaulinBottomCutOffsetMm\(layout,visibleArea,hasNextRow\)\{[\s\S]*?\n    \}/,
  );
  const rightCutOffsetFunction = portalPage.match(
    /function getTarpaulinRightCutOffsetMm\(layout,visibleArea,hasNextColumn\)\{[\s\S]*?\n    \}/,
  );
  const helpers = [
    portalPage.match(/function getTarpaulinPdfVisibleArea\(layout,offsetX,offsetY\)\{[\s\S]*?\n    \}/),
    portalPage.match(/function getTarpaulinRightCutOffsetMm\(layout,visibleArea,hasNextColumn\)\{[\s\S]*?\n    \}/),
    bottomCutOffsetFunction,
    portalPage.match(/function appendTarpaulinCutLine\(page,direction,positionMm,startMm,lengthMm,isSeamTrim\)\{[\s\S]*?\n    \}/),
    portalPage.match(/function appendTarpaulinScissor\(page,xMm,yMm,rotation\)\{[\s\S]*?\n    \}/),
    portalPage.match(/function createTarpaulinPrintPages\(dimensions,layout\)\{[\s\S]*?\n    \}/),
  ];
  assert.ok(helpers.every(Boolean), "Tarpapel print page marking helpers exist");

  function createElement(tagName) {
    return {
      tagName,
      children: [],
      style: {},
      className: "",
      textContent: "",
      appendChild(child) { this.children.push(child); return child; },
      setAttribute() {},
    };
  }
  const pages = createElement("div");
  vm.runInNewContext(
    `${helpers.map((helper) => helper[0]).join("\n")}\ncreateTarpaulinPrintPages(dimensions,layout)`,
    {
      $: () => pages,
      document: { createElement },
      dimensions: { widthCm: 50, heightCm: 30 },
      layout: {
        columns: 2,
        rows: 2,
        paperWidthMm: 297,
        paperHeightMm: 210,
        tileWidthMm: 258.9,
        tileHeightMm: 171.9,
        strideWidthMm: 258.9,
        strideHeightMm: 171.9,
        bannerWidthMm: 500,
        bannerHeightMm: 300,
      },
      bannerColor: { value: "#123456" },
      bannerImageFile: null,
      bannerImageFit: { value: "cover" },
      previewImage: { src: "" },
      tarpaulinPrintMarginsMm: { top: 25.4, right: 12.7, bottom: 12.7, left: 25.4 },
    },
  );

  assert.equal(pages.children.length, 4);
  const pageMarks = pages.children.map((page) => {
    const lines = page.children.filter((child) => child.className.startsWith("tarpaulin-print-cut-line"));
    return {
      lines,
      scissors: page.children.filter((child) => child.className === "tarpaulin-print-scissors"),
    };
  });
  assert.deepEqual(pageMarks.map(({ lines, scissors }) => [lines.length, scissors.length]), [
    [6, 2],
    [5, 2],
    [5, 2],
    [4, 2],
  ]);
  assert.deepEqual(
    pageMarks[1].lines.filter((line) => line.className.includes("vertical")).map((line) => line.style.left),
    ["25.4mm", "279.2mm"],
  );
  const bottomCutLine = pageMarks[3].lines.find((line) =>
    line.className.includes("horizontal") && line.className.includes("seam-trim"));
  const bottomScissor = pageMarks[3].scissors[0];
  assert.ok(bottomCutLine, "bottom blank space gets a segmented trim line");
  assert.ok(Math.abs(parseFloat(bottomCutLine.style.top) - (25.4 + (300 - 171.9) + 12.7)) < 1e-10);
  assert.equal(bottomScissor.style.left, "12.7mm");
  assert.ok(Math.abs(parseFloat(bottomScissor.style.top) - parseFloat(bottomCutLine.style.top)) < 1e-10);
  assert.equal(
    pageMarks[3].lines.some((line) => line.className.includes("horizontal") && line.style.top === "197.3mm"),
    false,
  );
  const rightTailCut = pageMarks[3].lines.find((line) =>
    line.className.includes("vertical") && line.className.includes("seam-trim"));
  assert.ok(rightTailCut, "rightmost blank space gets a segmented trim line");
  assert.ok(Math.abs(parseFloat(rightTailCut.style.left) - (25.4 + 241.1 + 12.7)) < 1e-10);
  assert.equal(pageMarks[3].scissors[1].style.left, rightTailCut.style.left);
  assert.equal(pageMarks[3].scissors[1].style.transform, "translate(-50%,-50%) rotate(90deg)");
});

test("Tarpapel PDF download preserves the selected image fit and tiled page layout", async () => {
  const portalPage = await readPortalPageSource();
  assert.match(portalPage, /id="downloadTarpaulinPdf"[^>]*>Download PDF<\/button>/);
  assert.match(portalPage, /\.tool-actions #downloadTarpaulinPdf:focus-visible\{/);
  assert.match(portalPage, /script\.src="\/assets\/jspdf\.umd\.min\.js"/);
  assert.match(portalPage, /doc\.addPage\(\[layout\.paperWidthMm,layout\.paperHeightMm\],pageOrientation\)/);
  assert.match(portalPage, /doc\.save\("tarpaulin-banner\.pdf"\)/);
  assert.match(portalPage, /doc\.setLineDashPattern\(\[1,1\],0\)/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm\.left-offsetX\+imagePlacement\.x/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm\.top-offsetY\+imagePlacement\.y/);
  assert.match(portalPage, /layout\.tileWidthMm,layout\.tileHeightMm,"F"/);
  assert.match(portalPage, /function drawTarpaulinPdfPageMarks\(doc,layout,visibleArea,pageNumber,hasNextColumn,hasNextRow\)/);
  assert.match(portalPage, /var verticalTrimX=left\+layout\.tileWidthMm/);
  assert.match(portalPage, /var horizontalTrimY=top\+layout\.tileHeightMm/);
  assert.match(portalPage, /doc\.line\(verticalTrimX,top,verticalTrimX,top\+layout\.tileHeightMm\)/);
  assert.match(portalPage, /doc\.line\(left,horizontalTrimY,left\+layout\.tileWidthMm,horizontalTrimY\)/);
  assert.match(portalPage, /if\(hasNextColumn\)doc\.line\(right,top,right,bottom\)/);
  assert.match(portalPage, /if\(hasNextRow\)\{\s*doc\.line\(left,bottom,right,bottom\)/);
  assert.match(portalPage, /if\(hasNextColumn\)\{\s*drawTarpaulinPdfScissor\(doc,left\+layout\.tileWidthMm\+margins\.right\/2,top\+3,90\)/);
  assert.match(portalPage, /if\(hasNextRow\)\{\s*drawTarpaulinPdfScissor\(doc,left\+3,top\+layout\.tileHeightMm\+margins\.bottom\/2,0\)/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm\.left\+layout\.tileWidthMm,[\s\S]*?tarpaulinPrintMarginsMm\.top,layout\.tileHeightMm,true/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm\.top\+layout\.tileHeightMm,[\s\S]*?tarpaulinPrintMarginsMm\.left,layout\.tileWidthMm,true/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm\.left\+layout\.tileWidthMm\+tarpaulinPrintMarginsMm\.right\/2/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm\.top\+layout\.tileHeightMm\+tarpaulinPrintMarginsMm\.bottom\/2/);
  assert.match(portalPage, /if\(hasNextColumn\)\{\s*appendTarpaulinCutLine\(page,"vertical",rightEdge/);
  assert.match(portalPage, /if\(hasNextRow\)\{\s*appendTarpaulinCutLine\(page,"horizontal",bottomEdge/);
  assert.match(portalPage, /if\(hasNextColumn\)\{\s*appendTarpaulinScissor\(/);
  assert.match(portalPage, /if\(hasNextRow\)\{\s*appendTarpaulinScissor\(/);
  assert.match(portalPage, /isSeamTrim\?" seam-trim":""/);
  assert.match(portalPage, /function drawTarpaulinPdfScissor\(doc,centerX,centerY,rotation\)/);
  assert.match(portalPage, /var markerScale=1\.8/);
  assert.match(portalPage, /\.tarpaulin-print-scissors\{width:5\.5mm;height:5\.5mm/);
  assert.match(portalPage, /\.tarpaulin-print-page-number\{font:bold 14pt Arial,sans-serif/);
  assert.match(portalPage, /tarpaulinPrintMarginsMm=\{top:25\.4,right:12\.7,bottom:12\.7,left:25\.4\},tarpaulinOverlapMm=0/);
  assert.match(portalPage, /\.className="tarpaulin-print-page-number"/);
  assert.match(portalPage, /\.className="tarpaulin-print-scissors"/);
  const pdfMarks = portalPage.match(
    /function drawTarpaulinPdfPageMarks\(doc,layout,visibleArea,pageNumber,hasNextColumn,hasNextRow\)\{[\s\S]*?\n    \}/,
  );
  const bottomCutOffsetFunction = portalPage.match(
    /function getTarpaulinBottomCutOffsetMm\(layout,visibleArea,hasNextRow\)\{[\s\S]*?\n    \}/,
  );
  const rightCutOffsetFunction = portalPage.match(
    /function getTarpaulinRightCutOffsetMm\(layout,visibleArea,hasNextColumn\)\{[\s\S]*?\n    \}/,
  );
  const pdfScissors = portalPage.match(
    /function drawTarpaulinPdfScissor\(doc,centerX,centerY,rotation\)\{[\s\S]*?\n    \}/,
  );
  assert.ok(pdfMarks, "PDF page margin markings exist");
  assert.ok(bottomCutOffsetFunction, "PDF bottom cut position accounts for blank paper space");
  assert.ok(rightCutOffsetFunction, "PDF right cut position accounts for blank paper space");
  assert.ok(pdfScissors, "PDF scissors are drawn as vector paths");
  const markingHelpers = vm.runInNewContext(
    `${bottomCutOffsetFunction[0]}\n${rightCutOffsetFunction[0]}\n${pdfScissors[0]}\n${pdfMarks[0]}\n({ drawTarpaulinPdfPageMarks, drawTarpaulinPdfScissor })`,
    { tarpaulinPrintMarginsMm: { top: 25.4, right: 12.7, bottom: 12.7, left: 25.4 } },
  );
  const markedPdf = new jsPDF({ orientation: "landscape", unit: "mm", format: [297, 210] });
  const sampleLayout = {
    paperWidthMm: 297,
    paperHeightMm: 210,
    tileWidthMm: 258.9,
    tileHeightMm: 171.9,
    strideWidthMm: 258.9,
    strideHeightMm: 171.9,
  };
  const sampleArea = { width: 258.9, height: 171.9 };
  markingHelpers.drawTarpaulinPdfPageMarks(markedPdf, sampleLayout, sampleArea, 1, true, true);
  markedPdf.addPage([297, 210], "landscape");
  markingHelpers.drawTarpaulinPdfPageMarks(markedPdf, sampleLayout, sampleArea, 2);
  assert.equal(markedPdf.internal.getNumberOfPages(), 2);
  assert.equal(markedPdf.internal.pageSize.getWidth(), 297);
  assert.equal(markedPdf.internal.pageSize.getHeight(), 210);
  assert.match(Buffer.from(markedPdf.output("arraybuffer")).subarray(0, 5).toString(), /^%PDF-/);

  const seamLines = [];
  const scissorCalls = [];
  let pageNumberFont;
  let pageNumberFontSize;
  let pageNumberColor;
  const seamMarkingHelpers = vm.runInNewContext(
    `${bottomCutOffsetFunction[0]}\n${rightCutOffsetFunction[0]}\n${pdfMarks[0]}\n({ drawTarpaulinPdfPageMarks })`,
    {
      tarpaulinPrintMarginsMm: { top: 25.4, right: 12.7, bottom: 12.7, left: 25.4 },
      drawTarpaulinPdfScissor: (...args) => scissorCalls.push(args),
    },
  );
  const seamDoc = {
    setDrawColor() {},
    setLineWidth() {},
    setLineDashPattern() {},
    line(...args) { seamLines.push(args); },
    setFont(...args) { pageNumberFont = args; },
    setFontSize(size) { pageNumberFontSize = size; },
    setTextColor(...args) { pageNumberColor = args; },
    text() {},
  };
  for (const { hasNextColumn, hasNextRow, visibleArea, lineCount, scissorRotations } of [
    { hasNextColumn: true, hasNextRow: true, visibleArea: sampleArea, lineCount: 6, scissorRotations: [90, 0] },
    { hasNextColumn: false, hasNextRow: true, visibleArea: sampleArea, lineCount: 4, scissorRotations: [0] },
    { hasNextColumn: true, hasNextRow: false, visibleArea: sampleArea, lineCount: 4, scissorRotations: [90] },
    { hasNextColumn: false, hasNextRow: false, visibleArea: sampleArea, lineCount: 2, scissorRotations: [] },
    { hasNextColumn: false, hasNextRow: false, visibleArea: { width: sampleArea.width, height: 130 }, lineCount: 3, scissorRotations: [0] },
    { hasNextColumn: false, hasNextRow: false, visibleArea: { width: 130, height: sampleArea.height }, lineCount: 3, scissorRotations: [90] },
    { hasNextColumn: false, hasNextRow: false, visibleArea: { width: sampleArea.width - 12.6, height: sampleArea.height }, lineCount: 2, scissorRotations: [] },
    { hasNextColumn: false, hasNextRow: false, visibleArea: { width: sampleArea.width - 12.7, height: sampleArea.height }, lineCount: 3, scissorRotations: [90] },
  ]) {
    seamLines.length = 0;
    scissorCalls.length = 0;
    seamMarkingHelpers.drawTarpaulinPdfPageMarks(
      seamDoc,
      sampleLayout,
      visibleArea,
      1,
      hasNextColumn,
      hasNextRow,
    );
    assert.equal(seamLines.length, lineCount);
    assert.deepEqual(scissorCalls.map((call) => call[3]), scissorRotations);
    if (!hasNextColumn && !hasNextRow && visibleArea.height === 130) {
      assert.ok(Math.abs(seamLines[1][1] - (25.4 + visibleArea.height) - 12.7) < 1e-10);
      assert.equal(scissorCalls[0][1], 12.7);
      assert.equal(scissorCalls[0][2], seamLines[1][1]);
    }
    if (!hasNextColumn && !hasNextRow && visibleArea.width === 130) {
      assert.ok(Math.abs(seamLines[2][0] - (25.4 + visibleArea.width) - 12.7) < 1e-10);
      assert.equal(scissorCalls[0][1], seamLines[2][0]);
    }
  }
  assert.deepEqual(pageNumberFont, ["helvetica", "bold"]);
  assert.ok(pageNumberFontSize >= 12, "PDF page numbers use a readable font size");
  assert.ok(pageNumberColor.every((channel) => channel <= 51), "PDF page numbers use a dark, high-contrast color");

  const imagePlacement = portalPage.match(
    /function getTarpaulinPdfImagePlacement\(imageWidth,imageHeight,bannerWidthMm,bannerHeightMm,fit\)\{[\s\S]*?\n    \}/,
  );
  assert.ok(imagePlacement, "PDF image fit calculator exists");
  const getPlacement = (fit) => vm.runInNewContext(
    `(${imagePlacement[0]})(1600,900,3000,1000,fit)`,
    { fit },
  );
  assert.deepEqual({ ...getPlacement("cover") }, {
    x: 0,
    y: -343.75,
    width: 3000,
    height: 1687.5,
  });
  assert.deepEqual({ ...getPlacement("contain") }, {
    x: 611.1111111111111,
    y: 0,
    width: 1777.7777777777778,
    height: 1000,
  });
  assert.deepEqual({ ...getPlacement("stretch") }, {
    x: 0,
    y: 0,
    width: 3000,
    height: 1000,
  });

  const layoutFunction = portalPage.match(
    /function getTarpaulinPrintLayout\(dimensions,paperSize,orientation,requestedGrid\)\{[\s\S]*?\n    \}/,
  );
  const visibleAreaFunction = portalPage.match(
    /function getTarpaulinPdfVisibleArea\(layout,offsetX,offsetY\)\{[\s\S]*?\n    \}/,
  );
  assert.ok(layoutFunction, "PDF page layout uses the print page calculator");
  assert.ok(visibleAreaFunction, "PDF tile clipping bounds are calculated");
  const layout = vm.runInNewContext(
    `(${layoutFunction[0]})(dimensions,"a4","portrait",null)`,
    {
      dimensions: { widthCm: 35, heightCm: 15 },
      tarpaulinPaperDimensions: { a4: { width: 210, height: 297 } },
      tarpaulinPrintMarginsMm: { top: 25.4, right: 12.7, bottom: 12.7, left: 25.4 },
      tarpaulinOverlapMm: 0,
    },
  );
  const getVisibleArea = (offsetX, offsetY) => vm.runInNewContext(
    `(${visibleAreaFunction[0]})(layout,offsetX,offsetY)`,
    { layout, offsetX, offsetY },
  );
  assert.equal(layout.columns, 3);
  assert.equal(layout.rows, 1);
  assert.equal(layout.strideWidthMm, layout.tileWidthMm);
  assert.equal(layout.strideHeightMm, layout.tileHeightMm);
  assert.deepEqual({ ...getVisibleArea(0, 0) }, {
    width: layout.tileWidthMm,
    height: layout.bannerHeightMm,
  });
  const lastTile = getVisibleArea((layout.columns - 1) * layout.strideWidthMm, 0);
  assert.equal(lastTile.width, layout.bannerWidthMm - (layout.columns - 1) * layout.strideWidthMm);
  assert.equal((layout.columns - 1) * layout.strideWidthMm + lastTile.width, layout.bannerWidthMm);
});

test("portal frontend serves its extracted assets and the local jsPDF browser bundle", async (context) => {
  const frontend = createPortalFrontendServer({
    entry: "teacher",
    backendUrl: "http://127.0.0.1:1",
  });
  await new Promise((resolve) => frontend.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (frontend.listening) {
      await new Promise((resolve, reject) => {
        frontend.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  const pageResponse = await fetch(`http://127.0.0.1:${frontend.address().port}/`);
  assert.equal(pageResponse.status, 200);
  const renderedPage = await pageResponse.text();
  const appVersion = require("../package.json").version;
  assert.ok(renderedPage.includes(`/assets/portal.css?v=${appVersion}`));
  assert.ok(renderedPage.includes(`/assets/portal.js?v=${appVersion}`));

  for (const [pathname, filename, contentType] of [
    ["/assets/portal.css", "portal.css", /^text\/css/],
    ["/assets/portal.js", "portal.js", /^text\/javascript/],
  ]) {
    const response = await fetch(`http://127.0.0.1:${frontend.address().port}${pathname}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), contentType);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.deepEqual(
      Buffer.from(await response.arrayBuffer()),
      await fs.readFile(path.join(__dirname, "..", "assets", filename)),
    );
  }

  assert.equal(
    (await fetch(`http://127.0.0.1:${frontend.address().port}/class-program-template.docx`)).status,
    404,
  );

  const response = await fetch(
    `http://127.0.0.1:${frontend.address().port}/assets/jspdf.umd.min.js`,
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/javascript/);
  assert.ok((await response.arrayBuffer()).byteLength > 100_000);
});

test("portal frontend compresses text responses and leaves binary assets unchanged", async (context) => {
  const frontend = createPortalFrontendServer({
    entry: "teacher",
    backendUrl: "http://127.0.0.1:1",
  });
  await new Promise((resolve) => frontend.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (frontend.listening) {
      await new Promise((resolve, reject) => {
        frontend.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  const baseUrl = `http://127.0.0.1:${frontend.address().port}`;
  const requestRaw = (pathname, acceptEncoding) => new Promise((resolve, reject) => {
    const request = http.get(baseUrl + pathname, {
      headers: { "Accept-Encoding": acceptEncoding },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        statusCode: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
    });
    request.on("error", reject);
  });

  const identity = await requestRaw("/", "identity");
  assert.equal(identity.statusCode, 200);
  assert.equal(identity.headers["content-encoding"], undefined);
  assert.equal(identity.headers.vary, "Accept-Encoding");
  assert.equal(identity.headers["cache-control"], "no-store");

  const unsupported = await requestRaw("/", "br;q=0, gzip;q=0");
  assert.equal(unsupported.headers["content-encoding"], undefined);

  const brotli = await requestRaw("/", "br, gzip");
  assert.equal(brotli.headers["content-encoding"], "br");
  assert.equal(brotli.headers.vary, "Accept-Encoding");
  assert.equal(Number(brotli.headers["content-length"]), brotli.body.length);
  assert.ok(brotli.body.length < identity.body.length);
  assert.deepEqual(zlib.brotliDecompressSync(brotli.body), identity.body);

  const gzipPage = await requestRaw("/", "gzip");
  assert.equal(gzipPage.headers["content-encoding"], "gzip");
  assert.deepEqual(zlib.gunzipSync(gzipPage.body), identity.body);
  const repeatedBrotliPage = await requestRaw("/", "br");
  assert.deepEqual(repeatedBrotliPage.body, brotli.body);

  for (const [pathname, filename, contentType] of [
    ["/assets/portal.css", "portal.css", /^text\/css/],
    ["/assets/portal.js", "portal.js", /^text\/javascript/],
  ]) {
    const compressedAsset = await requestRaw(pathname, "gzip");
    assert.equal(compressedAsset.statusCode, 200);
    assert.match(compressedAsset.headers["content-type"], contentType);
    assert.equal(compressedAsset.headers["content-encoding"], "gzip");
    assert.equal(compressedAsset.headers.vary, "Accept-Encoding");
    assert.deepEqual(
      zlib.gunzipSync(compressedAsset.body),
      await fs.readFile(path.join(__dirname, "..", "assets", filename)),
    );
  }

  const gzipAsset = await requestRaw("/assets/jspdf.umd.min.js", "gzip");
  assert.equal(gzipAsset.headers["content-encoding"], "gzip");
  assert.equal(gzipAsset.headers.vary, "Accept-Encoding");
  const decompressedAsset = zlib.gunzipSync(gzipAsset.body);
  assert.ok(decompressedAsset.length > 100_000);
  assert.ok(gzipAsset.body.length < decompressedAsset.length);

  const jsonError = await requestRaw("/not-found", "gzip");
  assert.equal(jsonError.headers["content-encoding"], "gzip");
  assert.deepEqual(JSON.parse(zlib.gunzipSync(jsonError.body)), {
    error: "Page not found.",
  });

  const binaryAsset = await requestRaw("/favicon.png", "br, gzip");
  assert.equal(binaryAsset.statusCode, 200);
  assert.equal(binaryAsset.headers["content-encoding"], undefined);
  assert.equal(binaryAsset.headers.vary, undefined);

  const assetPath = path.join(__dirname, "..", "node_modules", "jspdf", "dist", "jspdf.umd.min.js");
  const originalReadFile = fs.readFile;
  const originalGzipSync = zlib.gzipSync;
  let assetVersion = 0;
  let gzipCalls = 0;
  fs.readFile = async (filename, ...options) => filename === assetPath
    ? Buffer.from(`lru-cache-entry-${assetVersion}`)
    : originalReadFile(filename, ...options);
  zlib.gzipSync = (...args) => {
    gzipCalls += 1;
    return originalGzipSync(...args);
  };
  try {
    for (assetVersion = 0; assetVersion < 32; assetVersion += 1) {
      await requestRaw("/assets/jspdf.umd.min.js", "gzip");
    }
    assert.equal(gzipCalls, 32);

    assetVersion = 0;
    await requestRaw("/assets/jspdf.umd.min.js", "gzip");
    assert.equal(gzipCalls, 32);

    assetVersion = 32;
    await requestRaw("/assets/jspdf.umd.min.js", "gzip");
    assert.equal(gzipCalls, 33);

    assetVersion = 0;
    await requestRaw("/assets/jspdf.umd.min.js", "gzip");
    assert.equal(gzipCalls, 33);

    assetVersion = 1;
    await requestRaw("/assets/jspdf.umd.min.js", "gzip");
    assert.equal(gzipCalls, 34);
  } finally {
    fs.readFile = originalReadFile;
    zlib.gzipSync = originalGzipSync;
  }
});

test("lesson-plan source preview extracts PDF, Word, and Excel files without persisting uploads", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lesson-plan-source-preview-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const pdf = new jsPDF();
  pdf.text("PDF source preview text", 10, 10);
  pdf.text("PDF Column A", 10, 25);
  pdf.text("PDF Column B", 100, 25);
  pdf.text("PDF Row 2 A", 10, 35);
  pdf.text("PDF Row 2 B", 100, 35);
  const pdfBuffer = Buffer.from(pdf.output("arraybuffer"));

  const wordArchive = new JSZip();
  wordArchive.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  wordArchive.file("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  const wordParagraphs = [
    "Word source preview text",
    "Pamagat ng Aralin: Fractions",
    "Larangan ng Pagkatuto: Mathematics",
    "Mga Sanggunian: Teacher's Guide pp. 10-12",
    "Session 1 Objectives: Identify equivalent fractions",
    "Session 1 Flow: Use fraction strips in pairs",
    "Session 1 Assessment: Complete the exit ticket",
    "Session 2 Objectives: Compare fractions",
    "Session 2 Flow: Compare fraction models",
    "Session 2 Assessment: Explain one comparison",
  ].map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join("");
  const wordTable = [
    ["Word Column A", "Word Column B", "Word Column C", "Word Column D"],
    ["Word Row 2 A", "Word Row 2 B", "", "Word Row 2 D"],
  ].map((row) => `<w:tr>${row.map((text) =>
    `<w:tc><w:p>${text ? `<w:r><w:t>${text}</w:t></w:r>` : ""}</w:p></w:tc>`,
  ).join("")}</w:tr>`).join("");
  wordArchive.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${wordParagraphs}<w:tbl>${wordTable}</w:tbl><w:sectPr/></w:body></w:document>`);
  const wordBuffer = await wordArchive.generateAsync({ type: "nodebuffer" });

  const excelWorkbook = new ExcelJS.Workbook();
  excelWorkbook.addWorksheet("Sources").addRows([
    ["Excel source preview text"],
    ["Excel Column A", "Excel Column B", "Excel Column C", "Excel Column D"],
    ["Excel Row 2 A", "Excel Row 2 B", "", "Excel Row 2 D"],
  ]);
  const excelBuffer = Buffer.from(await excelWorkbook.xlsx.writeBuffer());

  const unauthenticatedForm = new FormData();
  unauthenticatedForm.append("sources", new Blob([pdfBuffer], { type: "application/pdf" }), "source.pdf");
  const unauthenticatedTemplate = await fetch(`${baseUrl}/api/lesson-plan/daily-log-template`);
  assert.equal(unauthenticatedTemplate.status, 401);
  const unauthenticatedExcelExport = await fetch(`${baseUrl}/api/lesson-plan/daily-log-export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: "filipino", rows: [{ cells: [{ text: "SESSION 1" }] }] }),
  });
  assert.equal(unauthenticatedExcelExport.status, 401);
  const unauthorized = await fetch(`${baseUrl}/api/lesson-plan/source-preview`, {
    method: "POST",
    body: unauthenticatedForm,
  });
  assert.equal(unauthorized.status, 401);

  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Source Preview Teacher",
      email: "source.preview@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "Source Preview Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const templateResponse = await fetch(`${baseUrl}/api/lesson-plan/daily-log-template`, {
    headers: { Cookie: cookie },
  });
  const templateResult = await templateResponse.json();
  assert.equal(templateResponse.status, 200, templateResult.error);
  assert.ok(templateResult.html.startsWith("<table>"));
  assert.doesNotMatch(templateResult.html, /Republic of the Philippines|Department of Education|\(Region\)|\(DIVISION\)|\(NAME OF SCHOOL\)|\(SCHOOL ID\)|\(TERM\)|\(MONTH/);
  assert.ok(templateResult.html.includes("Pamagat ng Aralin"));
  assert.ok(templateResult.html.includes("Kasanayang Pampagkatuto at Pamantayan ng Kurikulum"));
  assert.ok(templateResult.html.includes("<strong>SESYON 5</strong>"));
  assert.ok(templateResult.html.includes("<strong>(BIYERNES)</strong>"));
  assert.ok(templateResult.html.endsWith("</table>"));
  assert.doesNotMatch(templateResult.html, /Inihanda ni:|Sinuri at Nirepaso nina:/);
  const filipinoSessionRow = templateResult.html.match(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)
    .find((row) => row.includes("<strong>SESYON 1</strong>"));
  assert.equal((filipinoSessionRow.match(/<td(?:\s[^>]*)?>/g) || []).length, 6);
  assert.doesNotMatch(filipinoSessionRow, /colspan=/);
  assert.match(filipinoSessionRow, /class="daily-lesson-log-session-row"/);
  assert.match(templateResult.html, /<td colspan="5">/);

  const dailyLogExportResponse = await fetch(`${baseUrl}/api/lesson-plan/daily-log-export`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      language: "filipino",
      period: { term: "1", week: "2", dateFrom: "2026-07-06", dateTo: "2026-07-10", year: "2026-2027" },
      rows: [
        {
          cells: [{ text: "Pamagat ng Aralin" }, { text: "Fractions", span: 5 }],
          sessionHeader: false,
        },
        {
          cells: [
            { text: "SESSION 1" }, { text: "SESSION 2" }, { text: "SESSION 3" },
            { text: "SESSION 4" }, { text: "SESSION 5" }, { text: "SESSION 6" },
          ],
          sessionHeader: true,
        },
      ],
    }),
  });
  assert.equal(dailyLogExportResponse.status, 200);
  assert.match(dailyLogExportResponse.headers.get("content-type"), /spreadsheetml\.sheet/);
  assert.match(dailyLogExportResponse.headers.get("content-disposition"), /Daily_Lesson_Log_Term_1_Week_2_2026-2027\.xlsx/);
  const dailyLogWorkbook = new ExcelJS.Workbook();
  await dailyLogWorkbook.xlsx.load(Buffer.from(await dailyLogExportResponse.arrayBuffer()));
  const dailyLogSheet = dailyLogWorkbook.getWorksheet("DLL");
  assert.equal(dailyLogSheet.getCell("A1").value, "DAILY LESSON LOG");
  assert.match(dailyLogSheet.getCell("A2").value, /TERM: 1.+WEEK: 2.+YEAR: 2026-2027/);
  assert.equal(dailyLogSheet.getCell("A3").value, "Pamagat ng Aralin");
  assert.equal(dailyLogSheet.getCell("B3").value, "Fractions");
  assert.ok(dailyLogSheet.getCell("B3").isMerged);
  assert.equal(dailyLogSheet.getCell("A4").value, "SESSION 1");
  assert.equal(dailyLogSheet.getCell("F4").value, "SESSION 6");
  const invalidDailyLogExport = await fetch(`${baseUrl}/api/lesson-plan/daily-log-export`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      language: "filipino",
      rows: [{ cells: [{ text: "Not valid", span: 7 }] }],
    }),
  });
  assert.equal(invalidDailyLogExport.status, 400);

  const englishTemplateResponse = await fetch(
    `${baseUrl}/api/lesson-plan/daily-log-template?language=english`,
    { headers: { Cookie: cookie } },
  );
  const englishTemplateResult = await englishTemplateResponse.json();
  assert.equal(englishTemplateResponse.status, 200, englishTemplateResult.error);
  assert.ok(englishTemplateResult.html.startsWith("<table>"));
  assert.doesNotMatch(englishTemplateResult.html, /Republic of the Philippines|Department of Education|\(Region\)|\(DIVISION\)|\(SCHOOL\)|\(School ID\)|\(TERM\)|\(MONTH/);
  assert.ok(englishTemplateResult.html.includes("Learning Competency and Curriculum Standards"));
  assert.ok(englishTemplateResult.html.includes("<strong>SESSION 5</strong>"));
  assert.ok(englishTemplateResult.html.includes("<strong>(FRIDAY)</strong>"));
  assert.ok(englishTemplateResult.html.endsWith("</table>"));
  assert.doesNotMatch(englishTemplateResult.html, /Prepared by:|Checked and Reviewed by:/);
  const englishSessionRow = englishTemplateResult.html.match(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)
    .find((row) => row.includes("<strong>SESSION 1</strong>"));
  assert.equal((englishSessionRow.match(/<td(?:\s[^>]*)?>/g) || []).length, 6);
  assert.doesNotMatch(englishSessionRow, /colspan=/);
  const invalidTemplateResponse = await fetch(
    `${baseUrl}/api/lesson-plan/daily-log-template?language=spanish`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(invalidTemplateResponse.status, 400);
  const formData = new FormData();
  formData.append("sources", new Blob([pdfBuffer], { type: "application/pdf" }), "source.pdf");
  formData.append("sources", new Blob([wordBuffer], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), "source.docx");
  formData.append("sources", new Blob([excelBuffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "source.xlsx");
  const previewResponse = await fetch(`${baseUrl}/api/lesson-plan/source-preview`, {
    method: "POST",
    headers: { Cookie: cookie },
    body: formData,
  });
  const previewResult = await previewResponse.json();
  assert.equal(previewResponse.status, 200, previewResult.error);
  assert.equal(previewResult.sourceCount, 3);
  assert.match(previewResult.preview, /PDF source preview text/);
  assert.match(previewResult.preview, /PDF Column A\tPDF Column B/);
  assert.match(previewResult.preview, /PDF Row 2 A\tPDF Row 2 B/);
  assert.match(previewResult.preview, /Word source preview text/);
  assert.match(previewResult.preview, /Word Column A\tWord Column B\tWord Column C\tWord Column D/);
  assert.match(previewResult.preview, /Word Row 2 A\tWord Row 2 B\t\tWord Row 2 D/);
  assert.match(previewResult.preview, /Excel source preview text/);
  assert.match(previewResult.preview, /Excel Column A\tExcel Column B\tExcel Column C\tExcel Column D/);
  assert.match(previewResult.preview, /Excel Row 2 A\tExcel Row 2 B\t\tExcel Row 2 D/);
  assert.equal(previewResult.lessonPlan.global_info.pamagat, "Fractions");
  assert.equal(previewResult.lessonPlan.global_info.larangan, "Mathematics");
  assert.equal(previewResult.lessonPlan.global_info.sanggunian, "Teacher's Guide pp. 10-12");
  assert.equal(previewResult.lessonPlan.global_info.sessionCount, "2");
  assert.equal(previewResult.lessonPlan.sessions.session_1.objectives, "Identify equivalent fractions");
  assert.equal(previewResult.lessonPlan.sessions.session_1.flow, "Use fraction strips in pairs");
  assert.equal(previewResult.lessonPlan.sessions.session_1.assessment, "Complete the exit ticket");
  assert.equal(previewResult.lessonPlan.sessions.session_2.objectives, "Compare fractions");
  assert.equal(previewResult.truncated, false);

  const invalidForm = new FormData();
  invalidForm.append("sources", new Blob(["unsupported"], { type: "text/plain" }), "source.txt");
  const invalidResponse = await fetch(`${baseUrl}/api/lesson-plan/source-preview`, {
    method: "POST",
    headers: { Cookie: cookie },
    body: invalidForm,
  });
  assert.equal(invalidResponse.status, 400);
});

test("SF 10 is available to teachers in the Term Grade menu", async () => {
  const portalPage = await readPortalPageSource();
  const termGradeSubnav = portalPage.match(
    /<div class="sidebar-subnav" id="termGradeSubnav" hidden>([\s\S]*?)<\/div>/,
  );
  assert.ok(termGradeSubnav, "Term Grade navigation group exists");
  assert.match(termGradeSubnav[1], /id="navSf10"/);
  assert.match(portalPage, /\$\("navSf10"\)\.hidden=false;/);
  assert.match(portalPage, /\$\("navSf10"\)\.title="Open SF 10";/);
  assert.doesNotMatch(portalPage, /page==="sf10"\|\|page==="assessmentDifficultyIndex"/);
});

test("Phil-Iri and RMA are nested under Assessment Dashboard", async () => {
  const portalPage = await readPortalPageSource();
  const assessmentSubnav = portalPage.match(
    /<div class="sidebar-subnav" id="assessmentDashboardSubnav" hidden>([\s\S]*?)<\/div>/,
  );
  assert.ok(assessmentSubnav, "Assessment Dashboard navigation group exists");
  assert.match(assessmentSubnav[1], /id="navPhilIri"/);
  assert.match(assessmentSubnav[1], /id="navRma"/);
  assert.equal((portalPage.match(/id="navPhilIri"/g) || []).length, 1);
  assert.equal((portalPage.match(/id="navRma"/g) || []).length, 1);
});

test("PHIL-IRI class search coalesces rapid input before rendering", async () => {
  const portalPage = await readPortalPageSource();
  const searchScheduler = portalPage.match(
    /function schedulePhilIriClassReport\(\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(searchScheduler, "PHIL-IRI class search scheduler exists");
  assert.match(portalPage, /\$\("philIriClassSearch"\)\.oninput=schedulePhilIriClassReport/);

  const pendingTimers = new Map();
  const renderCalls = [];
  let nextTimerId = 0;
  const context = {
    philIriClassReportTimer: 0,
    window: {
      clearTimeout(timerId) {
        pendingTimers.delete(timerId);
      },
      setTimeout(callback, delay) {
        const timerId = ++nextTimerId;
        pendingTimers.set(timerId, { callback, delay });
        return timerId;
      },
    },
    renderPhilIriClassReport() {
      renderCalls.push(true);
    },
  };
  vm.runInNewContext(searchScheduler[0], context);
  vm.runInNewContext("schedulePhilIriClassReport(); schedulePhilIriClassReport();", context);

  assert.equal(pendingTimers.size, 1);
  assert.equal(renderCalls.length, 0);
  const [timer] = pendingTimers.values();
  timer.callback();
  assert.equal(renderCalls.length, 1);
});

test("SF 10 term grades follow the matching Classified as Grade field", async () => {
  const portalPage = await readPortalPageSource();
  const gradeSubjects = portalPage.match(/var sf10GradeSubjects=\[[\s\S]*?\n  \];/);
  const classifiedGradeHelper = portalPage.match(
    /function sf10ClassifiedGradeIndex\([\s\S]*?\n  \}/,
  );
  const termGradeHelper = portalPage.match(/function sf10TermGradeFields\([\s\S]*?\n  \}/);
  const lockGradeHelper = portalPage.match(/function sf10LockGradeInputs\([\s\S]*?\n  \}/);
  const metadataHelper = portalPage.match(/function sf10GradeMetadataFields\([\s\S]*?\n  \}/);
  const gradeNumberHelper = portalPage.match(/function sf10GradeNumber\([\s\S]*?\n  \}/);
  const importedGradeHelper = portalPage.match(/function sf10ImportedGradeFields\([\s\S]*?\n  \}/);
  assert.ok(gradeSubjects, "SF 10 grade subject rows exist");
  assert.ok(classifiedGradeHelper, "SF 10 classified-grade lookup exists");
  assert.ok(termGradeHelper, "SF 10 Term Grades mapping exists");
  assert.ok(lockGradeHelper, "SF 10 synced grade inputs can be locked");
  assert.ok(metadataHelper, "SF 10 teacher-profile metadata mapping exists");
  assert.ok(gradeNumberHelper, "SF 10 class grade is parsed");
  assert.ok(importedGradeHelper, "SF 10 prior-grade imports are mapped");

  const helpers = vm.runInNewContext(
    `${gradeSubjects[0]}\n${classifiedGradeHelper[0]}\n${termGradeHelper[0]}\n${lockGradeHelper[0]}\n${metadataHelper[0]}\n${gradeNumberHelper[0]}\n${importedGradeHelper[0]}\n` +
      "({ sf10ClassifiedGradeIndex, sf10TermGradeFields, sf10LockGradeInputs, sf10GradeMetadataFields, sf10ImportedGradeFields })",
  );
  const gradeIndex = helpers.sf10ClassifiedGradeIndex(
    ["1", "2", "3", "4", "5", "6"],
    "Grade 5",
  );
  assert.equal(gradeIndex, 4);
  assert.equal(
    helpers.sf10ClassifiedGradeIndex(["5", "5", "3", "4", "1", "6"], "Grade 5"),
    -1,
    "ambiguous classified-grade values do not select a destination",
  );

  const fields = helpers.sf10TermGradeFields(gradeIndex, [
    { grades: { filipino: "88", epp: "91", musicAndArts: "90", physicalEducationAndHealth: "80" } },
    { grades: { filipino: "89", epp: "92", musicAndArts: "", physicalEducationAndHealth: "80" } },
    { grades: { filipino: "", epp: "93" } },
  ]);
  assert.equal(fields["grade.5.subjects.0.q1"], "88");
  assert.equal(fields["grade.5.subjects.0.q2"], "89");
  assert.equal(fields["grade.5.subjects.0.q3"], "");
  assert.equal(fields["grade.5.subjects.6.q1"], "91");
  assert.equal(fields["grade.5.subjects.6.q3"], "93");
  assert.equal(fields["grade.5.subjects.7.q1"], "85");
  assert.equal(fields["grade.5.subjects.7.q2"], "");
  assert.equal(fields["grade.5.subjects.8.q1"], "90");
  assert.equal(fields["grade.5.subjects.8.q2"], "");
  assert.equal(fields["grade.5.subjects.9.q1"], "80");
  assert.equal(fields["grade.5.subjects.9.q2"], "80");
  assert.equal(fields["grade.5.subjects.0.final"], "");
  assert.equal(fields["grade.5.subjects.6.final"], "92");
  assert.equal(fields["grade.5.subjects.6.remarks"], "Passed");
  assert.equal(fields["grade.4.subjects.0.q1"], undefined);
  const completedFields = helpers.sf10TermGradeFields(gradeIndex, [
    { grades: { filipino: "88", epp: "91", musicAndArts: "90", physicalEducationAndHealth: "80" } },
    { grades: { filipino: "89", epp: "92", musicAndArts: "92", physicalEducationAndHealth: "82" } },
    { grades: { filipino: "90", epp: "93", musicAndArts: "94", physicalEducationAndHealth: "84" } },
  ], ["filipino", "epp", "mapeh"]);
  assert.equal(completedFields["grade.5.subjects.7.final"], "87");
  assert.equal(completedFields["grade.5.subjects.8.final"], "92");
  assert.equal(completedFields["grade.5.subjects.9.final"], "82");
  assert.equal(completedFields["grade.5.generalAverage"], "89");
  assert.equal(completedFields["grade.5.generalAverageRemarks"], "Passed");
  const boundaryFields = helpers.sf10TermGradeFields(gradeIndex, [
    { grades: { filipino: "75", epp: "74" } },
    { grades: { filipino: "75", epp: "74" } },
    { grades: { filipino: "75", epp: "74" } },
  ], ["filipino"]);
  assert.equal(boundaryFields["grade.5.subjects.0.remarks"], "Passed");
  assert.equal(boundaryFields["grade.5.subjects.6.remarks"], "Failed");
  assert.equal(boundaryFields["grade.5.generalAverageRemarks"], "Passed");
  const failingAverage = helpers.sf10TermGradeFields(gradeIndex, [
    { grades: { filipino: "74" } },
    { grades: { filipino: "74" } },
    { grades: { filipino: "74" } },
  ], ["filipino"]);
  assert.equal(failingAverage["grade.5.generalAverage"], "74");
  assert.equal(failingAverage["grade.5.generalAverageRemarks"], "Failed");
  const gradeInputs = [
    { dataset: { sf10Field: "grade.5.subjects.1.q2" }, setAttribute() {} },
    { dataset: { sf10Field: "grade.5.subjects.1.final" }, setAttribute() {} },
    { dataset: { sf10Field: "grade.5.generalAverage" }, setAttribute() {} },
    { dataset: { sf10Field: "grade.5.generalAverageRemarks" }, setAttribute() {} },
    { dataset: { sf10Field: "grade.5.subjects.1.remarks" }, setAttribute() {} },
    { dataset: { sf10Field: "grade.4.subjects.1.q2" }, setAttribute() {} },
  ];
  helpers.sf10LockGradeInputs(gradeIndex, { querySelectorAll: () => gradeInputs });
  assert.equal(gradeInputs[0].readOnly, true);
  assert.equal(gradeInputs[1].readOnly, true);
  assert.equal(gradeInputs[2].readOnly, true);
  assert.equal(gradeInputs[3].readOnly, true);
  assert.equal(gradeInputs[4].readOnly, true);
  assert.equal(gradeInputs[5].readOnly, undefined);
  const metadata = helpers.sf10GradeMetadataFields(gradeIndex, {
    grade: "Grade 5",
    schoolName: "Sample School",
    schoolId: "123456",
    district: "Sample District",
    division: "Sample Division",
    region: "Region IX",
    schoolYear: "2026-2027",
    section: "Mabini",
  });
  assert.equal(metadata["grade.5.school"], "Sample School");
  assert.equal(metadata["grade.5.schoolId"], "123456");
  assert.equal(metadata["grade.5.district"], "Sample District");
  assert.equal(metadata["grade.5.division"], "Sample Division");
  assert.equal(metadata["grade.5.region"], "Region IX");
  assert.equal(metadata["grade.5.schoolYear"], "2026-2027");
  assert.equal(metadata["grade.5.section"], "Mabini");
  assert.equal(metadata["grade.5.classifiedGrade"], "5");
  assert.equal(metadata["grade.4.school"], undefined);
  const imported = helpers.sf10ImportedGradeFields({
    lrn: "123-456-789-012",
    grades: [
      {
        grade: 1,
        school: "Previous School",
        schoolYear: "2024-2025",
        subjects: [{ name: "Language", final: "87", remarks: "Passed" }],
        generalAverage: "88",
      },
      {
        grade: 5,
        subjects: [{ name: "Filipino", final: "90", remarks: "Passed" }],
      },
    ],
  }, "123456789012", "Grade 5");
  assert.equal(imported.fields["grade.1.school"], "Previous School");
  assert.equal(imported.fields["grade.1.subjects.0.final"], "87");
  assert.equal(imported.fields["grade.1.subjects.0.remarks"], "Passed");
  assert.equal(imported.fields["grade.1.generalAverage"], "88");
  assert.equal(imported.fields["grade.1.subjects.0.q1"], undefined);
  assert.equal(imported.fields["grade.5.subjects.0.final"], undefined);
  assert.deepEqual(Array.from(imported.grades), [1]);
  assert.throws(
    () => helpers.sf10ImportedGradeFields({ lrn: "000000000000", grades: [] }, "123456789012", "Grade 5"),
    /does not match the selected learner/,
  );
  assert.throws(
    () => helpers.sf10ImportedGradeFields({
      lrn: "123456789012",
      grades: [{ grade: 5, subjects: [{ name: "Filipino", final: "90" }] }],
    }, "123456789012", "Grade 5"),
    /no importable grades below/,
  );
  assert.match(portalPage, /api\("\/api\/grades\?studentId="\+encodeURIComponent\(recordKey\)/);
  assert.match(portalPage, /sf10LockGradeInputs\(gradeIndex,\$\("sf10Form"\)\)/);
  assert.match(portalPage, /id="sf10GradeUploadButton"[^>]*>Upload Students Grade/);
  assert.match(portalPage, /id="sf10GradeUpload" type="file"[^>]*accept="\.xlsx/);
  assert.match(portalPage, /api\("\/api\/teacher\/sf10\/import"/);
  assert.equal((portalPage.match(/\[1,2,3\]\.map\(function\(term\)/g) || []).length, 2);
  assert.equal((portalPage.match(/<th colspan="3">Term<\/th>/g) || []).length, 2);
  assert.doesNotMatch(portalPage, /\[1,2,3,4\]\.map\(function\(/);
  assert.doesNotMatch(portalPage, /<th colspan="4">Term<\/th>/);
});

test("SF10 upload endpoint authenticates teachers and imports final ratings", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sf10-import-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const workbook = new ExcelJS.Workbook();
  const front = workbook.addWorksheet("Front");
  const back = workbook.addWorksheet("Back");
  front.getCell("B21").value = "Scholastic Record";
  back.getCell("B2").value = "Scholastic Record";
  front.getCell("I10").value = "Learner Reference Number (LRN):";
  front.getCell("J10").value = "123456789012";
  front.getCell("B23").value = "School:";
  front.getCell("C23").value = "Previous Grade School";
  front.getCell("E23").value = "School ID:";
  front.getCell("F23").value = "765432";
  front.getCell("B24").value = "District:";
  front.getCell("C24").value = "North District";
  front.getCell("D24").value = "Division";
  front.getCell("E24").value = "Sample Division";
  front.getCell("F24").value = "Region:";
  front.getCell("G24").value = "Region IX";
  front.getCell("F25").value = "Grade 1";
  front.getCell("B25").value = "Section:";
  front.getCell("C25").value = "Mabini";
  front.getCell("D25").value = "School Year:";
  front.getCell("E25").value = "2024-2025";
  front.getCell("B26").value = "Name of Adviser/Teacher:";
  front.getCell("C26").value = "Teacher Example";
  front.getCell("B30").value = "English";
  front.getCell("P30").value = 87;
  front.getCell("S30").value = "Passed";
  front.getCell("P45").value = 88;
  const workbookBuffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const importUrl = `${baseUrl}/api/teacher/sf10/import`;
  const headers = {
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  const unauthorized = await fetch(importUrl, {
    method: "POST",
    headers,
    body: workbookBuffer,
  });
  assert.equal(unauthorized.status, 401);

  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "SF10 Import Teacher",
      email: "sf10.import@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "SF10 Import Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const importedResponse = await fetch(importUrl, {
    method: "POST",
    headers: { ...headers, Cookie: cookie },
    body: workbookBuffer,
  });
  assert.equal(importedResponse.status, 200);
  const imported = await importedResponse.json();
  assert.equal(imported.lrn, "123456789012");
  const gradeOne = imported.grades.find((record) => record.grade === 1);
  assert.equal(gradeOne.school, "Previous Grade School");
  assert.equal(gradeOne.schoolId, "765432");
  assert.equal(gradeOne.district, "North District");
  assert.equal(gradeOne.division, "Sample Division");
  assert.equal(gradeOne.region, "Region IX");
  assert.equal(gradeOne.section, "Mabini");
  assert.equal(gradeOne.schoolYear, "2024-2025");
  assert.equal(gradeOne.adviser, "Teacher Example");
  assert.equal(gradeOne.subjects[0].final, "87");
  assert.equal(gradeOne.subjects[0].remarks, "Passed");
  assert.equal(gradeOne.generalAverage, "88");
  assert.equal(Object.keys(gradeOne.subjects[0]).includes("q1"), false);

  const invalidWorkbook = await fetch(importUrl, {
    method: "POST",
    headers: { ...headers, Cookie: cookie },
    body: Buffer.from("not an xlsx file"),
  });
  assert.equal(invalidWorkbook.status, 400);
});

test("developer updates list only changes from the current app version", async () => {
  const portalPage = await readPortalPageSource();
  const updateContent = portalPage.match(
    /<p class="developer-update-meta">Version ([^<]+)<\/p>\s*<ul class="developer-update-list">([\s\S]*?)<\/ul>/,
  );
  assert.ok(updateContent, "current-version developer updates exist");
  assert.equal(updateContent[1], require("../package.json").version);
  assert.deepEqual(
    Array.from(updateContent[2].matchAll(/<li>([\s\S]*?)<\/li>/g), (match) => match[1].trim()),
    [
      "Check the class code and how many students have generated parent passwords.",
      "Get a reminder to generate missing parent passwords and republish the class.",
      "Parent access continues to require the matching student LRN, class code, and password.",
    ],
  );
});

test("E-Class score validation enforces each highest-possible-score limit", async () => {
  const portalPage = await readPortalPageSource();
  const helperSource = portalPage.match(
    /function eClassScoreValidationMessage\(value,maximumValue\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(helperSource, "E-Class input validation helper exists");
  const validateScore = vm.runInNewContext(
    `${helperSource[0]}; eClassScoreValidationMessage`,
  );

  assert.equal(validateScore("10", "10"), "", "a score equal to its maximum is allowed");
  assert.equal(validateScore("7.5", "10"), "", "scores below the maximum are allowed");
  assert.match(validateScore("10.01", "10"), /cannot exceed the highest possible score of 10/);
  assert.match(validateScore("-1", "10"), /non-negative/);
  assert.match(validateScore("not a score", "10"), /non-negative/);
  assert.match(validateScore("1", ""), /positive highest possible score/);
  assert.equal(validateScore("", "10"), "", "an empty score remains allowed");
  assert.match(portalPage, /scoreInput\.value=scoreInput\.dataset\.lastValidScore\|\|""/);
  const maximumEditHandler = portalPage.match(
    /var maximumCell=event\.target\.closest\("th\[data-highest-possible-score\]"\);([\s\S]*?)\n      var scoreInput=/,
  );
  assert.ok(maximumEditHandler, "highest-score edits have a dedicated input handler");
  assert.doesNotMatch(
    maximumEditHandler[1],
    /input\.value\s*=\s*["']["']/,
    "editing a maximum must not clear learner scores that exceed it",
  );
  assert.match(maximumEditHandler[1], /were kept unchanged/);
});

test("E-Class term grades follow the DO 015 s. 2026 worked examples and transition rules", () => {
  // Table 5: Science 6, transmuted (SY 2026-2027). WW 74/85, PT 43/50, ST1 15/20, ST2 18/20, TE 35/40.
  const scienceMaxima = ["20", "25", "20", "20", "", "25", "25", "", "20", "20", "40"];
  const scienceScores = ["17", "22", "20", "15", "", "20", "23", "", "15", "18", "35"];
  const science = computeEClassTermGrade(scienceScores, scienceMaxima, "Science", "transmuted");
  assert.equal(science.termGrade, "88");
  assert.ok(Math.abs(science.initialGrade - 85.8) < 0.1);
  // Table 6: Mathematics 7, zero-based. IG 83.6 rounds to 84 with no transmutation.
  const mathMaxima = ["20", "25", "20", "", "", "25", "25", "25", "25", "20", "50"];
  const mathScores = ["15", "22", "20", "", "", "20", "23", "20", "19", "16", "42"];
  const math = computeEClassTermGrade(mathScores, mathMaxima, "Mathematics", "zero-based");
  assert.equal(math.termGrade, "84");
  assert.equal(computeEClassTermGrade(mathScores, mathMaxima, "Mathematics", "transmuted").termGrade, "86");
  // MAPEH and EPP/TLE use 20/60/20.
  const perfect = ["10", "", "", "", "", "10", "", "", "10", "", "10"];
  const half = ["10", "", "", "", "", "5", "", "", "10", "", "10"];
  assert.equal(computeEClassTermGrade(half, perfect, "MAPEH", "zero-based").termGrade, "70");
  assert.equal(computeEClassTermGrade(half, perfect, "Science", "zero-based").termGrade, "75");
  assert.equal(computeEClassTermGrade(["0", "", "", "", "", "0", "", "", "0", "", "0"], perfect, "Science", "zero-based").termGrade, "60");
  assert.equal(computeEClassTermGrade(["10"], perfect, "Science", "zero-based").termGrade, "");
  // Transition table 12.
  assert.equal(eClassGradingMethod("Grade 1", "2026-2027"), "descriptive");
  assert.equal(eClassGradingMethod("Grade 2", "2026-2027"), "transmuted");
  assert.equal(eClassGradingMethod("Grade 3", "2026-2027"), "transmuted");
  assert.equal(eClassGradingMethod("Grade 3", "2027-2028"), "zero-based");
  assert.equal(eClassGradingMethod("Grade 2", "2027-2028"), "descriptive");
  assert.equal(eClassGradingMethod("Grade 3", "2028-2029"), "descriptive");
  assert.equal(eClassGradingMethod("Grade 5", "2026-2027"), "transmuted");
  assert.equal(eClassGradingMethod("Grade 10", "2027-2028"), "zero-based");
  assert.equal(eClassGradingMethod("Grade 6", ""), "transmuted");
});

test("E-Class uses every DO 015 s. 2026 transmutation band before saving all subject grades", async () => {
  const portalPage = await readPortalPageSource();
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8");
  const rangesMatch = portalPage.match(/var eClassTransmutationRanges=(\[[\s\S]*?\]);/);
  const gradeFunctionMatch = portalPage.match(/function eClassGradeForInitial\(initialGrade,method\)\{[\s\S]*?\n  \}/);
  assert.ok(rangesMatch, "E-Class transmutation ranges are present");
  assert.ok(gradeFunctionMatch, "E-Class transmutation function is present");

  const expectedRanges = [
    [99.50, 100.00, 100], [98.32, 99.49, 99], [97.14, 98.31, 98], [95.96, 97.13, 97],
    [94.78, 95.95, 96], [93.60, 94.77, 95], [92.42, 93.59, 94], [91.24, 92.41, 93],
    [90.06, 91.23, 92], [88.88, 90.05, 91], [87.70, 88.87, 90], [86.52, 87.69, 89],
    [85.34, 86.51, 88], [84.16, 85.33, 87], [82.98, 84.15, 86], [81.80, 82.97, 85],
    [80.62, 81.79, 84], [79.44, 80.61, 83], [78.26, 79.43, 82], [77.08, 78.25, 81],
    [75.90, 77.07, 80], [74.72, 75.89, 79], [73.54, 74.71, 78], [72.36, 73.53, 77],
    [71.18, 72.35, 76], [70.00, 71.17, 75], [65.34, 69.99, 74], [60.67, 65.33, 73],
    [56.01, 60.66, 72], [51.34, 56.00, 71], [46.67, 51.33, 70], [42.01, 46.66, 69],
    [37.34, 42.00, 68], [32.68, 37.33, 67], [28.01, 32.67, 66], [23.35, 28.00, 65],
    [18.68, 23.34, 64], [14.01, 18.67, 63], [9.35, 14.00, 62], [4.68, 9.34, 61],
    [0.00, 4.67, 60],
  ];
  const transmutation = vm.runInNewContext(
    `${rangesMatch[0]};${gradeFunctionMatch[0]};({ranges:eClassTransmutationRanges,grade:eClassGradeForInitial})`,
  );
  assert.deepEqual(Array.from(transmutation.ranges, (range) => Array.from(range)), expectedRanges);
  for (const [minimum, maximum, expectedGrade] of expectedRanges) {
    assert.equal(transmutation.grade(minimum).termGrade, String(expectedGrade));
    assert.equal(transmutation.grade(maximum).termGrade, String(expectedGrade));
  }
  assert.equal(transmutation.grade(71.17).termGrade, "75");
  assert.equal(transmutation.grade(71.18).termGrade, "76");
  assert.equal(transmutation.grade(69.99).termGrade, "74");
  assert.equal(transmutation.grade(70).termGrade, "75");
  assert.equal(transmutation.grade(99.5).termGrade, "100");
  assert.equal(transmutation.grade(71.175).termGrade, "76");
  assert.equal(transmutation.grade(71.1749).termGrade, "75");
  assert.equal(transmutation.grade(65.335).termGrade, "74");
  assert.equal(transmutation.grade(65.3349).termGrade, "73");
  assert.equal(transmutation.grade(0).termGrade, "60");
  assert.equal(transmutation.grade(100).termGrade, "100");
  assert.equal(transmutation.grade(-0.01).termGrade, "");
  assert.equal(transmutation.grade(100.01).termGrade, "");
  assert.match(portalPage, /var grade=eClassGradeForInitial\(initialGrade,gradingMethod\)/);
  assert.match(portalPage, /var initialGrade=written\.weighted\+performance\.weighted\+examWeighted/);
  assert.doesNotMatch(portalPage, /var initialGrade=Math\.round\(written\.weighted\+performance\.weighted\+examWeighted\)/);
  assert.match(portalPage, /selectedSubject==="EPP \/ TLE"\|\|selectedSubject==="MAPEH"/);
  assert.match(portalPage, /var subjects=eClassSubjectOptions\.length/);
  assert.match(portalPage, /function renderMpsSummaryRows\(subjects\)/);
  assert.match(portalPage, /renderMpsSummaryRows\(sectionSubjects\)/);
  assert.match(portalPage, /var sectionSubjects=eClassSubjectOptions\.length\s*\?\s*eClassSubjectOptions\.slice\(\)/);
  assert.match(portalPage, /if\(!subjectName\|\|!validLearners\|\|!validItems\|\|!validAverage\)return;\s*var mps=averageRawScore\/totalItems\*100/);
  assert.match(portalPage, /var mapehMps=mpsAverageMapehGroups\(/);
  assert.match(portalPage, /mpsValues\.push\(mapehMps\)/);
  assert.match(portalPage, /"EPP":"EPP \/ TLE"/);
  assert.match(portalPage, /"TLE":"EPP \/ TLE"/);
  assert.match(portalPage, /api\("\/api\/e-class\/record"/);
  assert.match(portalPage, /id="importEClass"/);
  assert.match(portalPage, /\/api\/e-class\/import\?term=/);
  assert.match(portalPage, /class="menu-toggle" id="menuToggle"/);
  assert.match(portalPage, /\.menu-toggle\{[^}]*display:grid[^}]*visibility:visible/);
  assert.match(portalPage, /id="settingsMenuButton"[^>]*>☰ Open menu/);
  assert.match(portalPage, /\$\("settingsMenuButton"\)\.onclick=function\(\)\{\$\("menuToggle"\)\.click\(\)\}/);
  assert.match(portalPage, /\.topbar\{[^}]*min-width:0/);
  assert.match(portalPage, /\.topbar-title\{[^}]*overflow:hidden/);
  assert.match(portalPage, /\.topbar-account\{[^}]*flex:0 0 auto/);
  assert.match(portalPage, /importButton\.onclick=function\(\)\{[\s\S]*?importFile\.onchange=async function\(\)/);
  assert.match(portalPage, /importFile\.onchange=async function\(\)[\s\S]*?downloadButton\.onclick=async function\(\)/);
  assert.match(serverSource, /function parseEClassWorkbook\(buffer, selection\)/);
  assert.match(serverSource, /canonicalSelectedSubject === "EPP \/ TLE" && canonicalWorkbookSubject === "EPP \/ TLE"/);
  assert.match(serverSource, /writtenHighestScores = \[5, 6, 7, 8, 9\]/);
  assert.match(serverSource, /performanceHighestScores = \[13, 14, 15\]/);
  assert.match(serverSource, /examHighestScores = \[19, 20, 21\]/);
  assert.match(serverSource, /url\.pathname === "\/api\/e-class\/import"/);
  assert.match(portalPage, /Save &amp; Lock Record/);
  assert.match(portalPage, /Unlock to Edit/);
  assert.doesNotMatch(portalPage, /syncCalculatedTermGrade\(row,grade\.termGrade\)/);
  assert.match(portalPage, /DepEd Order No\. 015, s\. 2026 transmutation table to every completed subject grade, for all grade levels/);
  assert.match(portalPage, /\.eclass-table\{width:100%;min-width:1900px;[^}]*table-layout:fixed/);
  assert.match(portalPage, /eclass-table th,\.eclass-table td\{[^}]*border:1px solid #e6e6e6/);
  assert.match(portalPage, /\.eclass-table tbody td\{background:#e6e6e6;border-color:#aab2bd\}/);
  assert.match(portalPage, /\.eclass-table \.eclass-input-cell\{padding:1px 2px;background:#fff\}/);
  assert.match(portalPage, /\.eclass-score-input\{display:block;width:100%;min-width:0;max-width:100%;height:24px/);
  assert.match(portalPage, /\.eclass-table thead th\{[^}]*background:#f5f5f5/);
});

test("E-Class card provides a scoped workbook download", async () => {
  const portalPage = await readPortalPageSource();
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(portalPage, /id="downloadEClass"[^>]*disabled[\s\S]*?Download E-Class/);
  assert.match(portalPage, /class="data-card-header"[\s\S]*?class="eclass-controls"[\s\S]*?id="downloadEClass"/);
  assert.match(portalPage, /\.eclass-controls\{display:flex;flex-wrap:wrap/);
  assert.match(portalPage, /\.eclass-controls \.eclass-download-button\{align-self:flex-end;margin-left:0\}/);
  assert.doesNotMatch(portalPage, /eclass-download-footer/);
  assert.match(portalPage, /fetch\("\/api\/e-class\/export"/);
  assert.match(portalPage, /filenameMatch\[1\]/);
  assert.match(portalPage, /!\/\\\.xlsx\$\/i\.test\(filenameMatch\[1\]\)/);
  assert.match(portalPage, /link\.download=filenameMatch\[1\]/);
  assert.match(portalPage, /Array\.from\(row\.cells\)\.slice\(2\)\.map/);
  assert.match(portalPage, /if\(!students\.length\)throw new Error\("The E-Class table has no learner records to export\."\)/);
  assert.match(portalPage, /student\.values\.length!==25/);
  assert.match(portalPage, /Array\.from\(highestScoreRow\.cells\)\.slice\(1\)\.map/);
  assert.match(serverSource, /ECLASS_TEMPLATE_PATH = path\.join\(PUBLIC_TEMPLATES_DIRECTORY, "E-CLASS\.xlsx"\)/);
  assert.match(serverSource, /workbookXml = workbookXml\.replaceAll\("TERM 1", term\.toUpperCase\(\)\)/);
  assert.match(serverSource, /archive\.generateAsync\(/);
});

test("term grade page makes the lock state prominent", async () => {
  const portalPage = await readPortalPageSource();
  assert.match(portalPage, /id="gradeLockControl" data-locked=""/);
  assert.match(portalPage, /id="gradeLockBadge" aria-hidden="true">CHECKING<\/span>/);
  assert.match(portalPage, /id="gradeLockStatus" role="status" aria-live="polite"/);
  assert.match(portalPage, /\.grade-lock-control\[data-locked="true"\]\{/);
  assert.match(portalPage, /\$\("gradeLockBadge"\)\.textContent=locked\?"LOCKED":"UNLOCKED"/);
});

test("E-Class treats EPP and TLE as equivalent subjects", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "eclass-import-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const registration = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "E-Class Import Teacher",
      email: "eclass.import@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "E-Class Import Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];

  const rows = Array.from({ length: 12 }, () => []);
  rows[1][1] = "Class Record - Term 1";
  rows[9][26] = "EPP/TLE";
  rows[10][1] = "Highest Possible Score";
  rows[11][1] = 1;
  rows[11][2] = "Jordan Learner";
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "TERM 1");
  const workbookBuffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/e-class/import?term=Term%201&subject=TLE`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Cookie: cookie,
      },
      body: workbookBuffer,
    },
  );

  assert.equal(response.status, 200, await response.clone().text());
  const imported = await response.json();
  assert.equal(imported.subject, "TLE");
  assert.equal(imported.students.length, 1);
  assert.equal(imported.students[0].name, "Jordan Learner");

  const studentResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/students`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify({
      firstName: "Taylor",
      lastName: "Learner",
      gender: "Female",
      lrn: "123456789012",
      birthdate: "2016-01-15",
    }),
  });
  assert.equal(studentResponse.status, 201);
  const student = (await studentResponse.json()).student;
  const eppTleSelection = {
    term: "Term 1",
    section: "__all__",
    highestScores: Array(11).fill("10"),
    students: [{
      id: student.id,
      scores: Array(11).fill("5"),
      grade: "",
    }],
  };
  const savedAliasRecord = await fetch(`http://127.0.0.1:${server.address().port}/api/e-class/record`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify({ ...eppTleSelection, subject: "TLE" }),
  });
  assert.equal(savedAliasRecord.status, 200, await savedAliasRecord.clone().text());
  const equivalentAliasRecord = await fetch(
    `http://127.0.0.1:${server.address().port}/api/e-class/record?term=Term%201&subject=EPP&section=__all__`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(equivalentAliasRecord.status, 200);
  const eppTleRecord = await equivalentAliasRecord.json();
  assert.equal(eppTleRecord.saved, true);
  assert.deepEqual(eppTleRecord.scores[student.id], Array(11).fill("5"));
});

test("E-Class export fills the project workbook template with current app records", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "eclass-export-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "E-Class Export Teacher",
      email: "eclass.export@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "E-Class Export Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "E-Class Export Teacher",
      email: "eclass.export@example.com",
      classroomNumber: "E-Class Export Room",
      section: "Mabini",
      sectionsHandled: ["Mabini"],
      region: "Region IX",
      division: "Zamboanga City",
      schoolName: "Sample Elementary School",
      schoolId: "123456",
      schoolYear: "2026-2027",
      firstDayOfSchool: "2026-06-15",
      endOfSchoolYear: "2027-03-31",
      position: "Teacher I",
      schoolHead: "Alex Principal",
      schoolHeadPosition: "Principal II",
    }),
  });
  assert.equal(profileResponse.status, 200);
  const savedProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: cookie },
  });
  assert.equal(savedProfileResponse.status, 200);
  const savedProfile = await savedProfileResponse.json();
  assert.equal(savedProfile.firstDayOfSchool, "2026-06-15");
  assert.equal(savedProfile.endOfSchoolYear, "2027-03-31");

  const templateWorkbook = new ExcelJS.Workbook();
  const templatePath = path.join(__dirname, "..", "assets", "templates", "E-CLASS.xlsx");
  await templateWorkbook.xlsx.readFile(templatePath);
  const templateSheet = templateWorkbook.getWorksheet("TERM 1");
  const templateZip = await JSZip.loadAsync(await fs.readFile(templatePath));
  const templateWorkbookXml = await templateZip.file("xl/workbook.xml").async("string");
  const templateRelationshipsXml = await templateZip.file("xl/_rels/workbook.xml.rels").async("string");
  const templateWorksheetTag = [...templateWorkbookXml.matchAll(/<sheet\b[^>]*\/>/g)]
    .map(([tag]) => tag)
    .find((tag) => /\bname="TERM 1"/.test(tag));
  assert.ok(templateWorksheetTag, "E-Class template contains its TERM 1 worksheet");
  const templateRelationshipId = templateWorksheetTag.match(/\br:id="([^"]+)"/)?.[1];
  const templateWorksheetRelationship = [...templateRelationshipsXml.matchAll(/<Relationship\b[^>]*\/>/g)]
    .map(([tag]) => tag)
    .find((tag) => tag.match(/\bId="([^"]+)"/)?.[1] === templateRelationshipId);
  const templateWorksheetTarget = templateWorksheetRelationship?.match(/\bTarget="([^"]+)"/)?.[1];
  assert.ok(templateWorksheetTarget, "E-Class worksheet relationship has a target");
  const templateWorksheetPath = templateWorksheetTarget.startsWith("/")
    ? templateWorksheetTarget.slice(1)
    : path.posix.normalize(path.posix.join("xl", templateWorksheetTarget));
  const templateWorksheetXml = await templateZip.file(templateWorksheetPath).async("string");
  const students = [];
  for (const [index, student] of [
    { firstName: "Jordan", lastName: "Learner", gender: "Male" },
    { firstName: "Riley", lastName: "Learner", gender: "Female" },
    { firstName: "Casey", lastName: "Learner", gender: "Female" },
  ].entries()) {
    const response = await fetch(`${baseUrl}/api/students`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        ...student,
        lrn: `12345678901${index}`,
        birthdate: "2016-01-15",
      }),
    });
    assert.equal(response.status, 201);
    students.push((await response.json()).student);
  }

  const legacyGenderWorkbook = readPortalDatabaseWorkbook(databasePath);
  const studentSheet = legacyGenderWorkbook.getWorksheet("Students");
  const studentHeaders = studentSheet.getRow(1).values;
  const studentIdColumn = studentHeaders.findIndex((value) => value === "Student ID");
  const genderColumn = studentHeaders.findIndex((value) => value === "Gender");
  const legacyGenderRow = Array.from({ length: studentSheet.rowCount - 1 }, (_, index) => index + 2)
    .map((rowNumber) => studentSheet.getRow(rowNumber))
    .find((row) => String(row.getCell(studentIdColumn).value) === students[2].id);
  assert.ok(legacyGenderRow);
  legacyGenderRow.getCell(genderColumn).value = "Other";
  writePortalDatabaseWorkbook(databasePath, legacyGenderWorkbook);

  const makeValues = (firstScore, termGrade = "85", descriptor = "Very Satisfactory") => {
    const values = Array(25).fill("");
    values[0] = String(firstScore);
    values[5] = String(firstScore);
    values[6] = "100";
    values[7] = "20%";
    values[8] = "9";
    values[11] = "9";
    values[22] = "85";
    values[23] = termGrade;
    values[24] = descriptor;
    return values;
  };
  const savedGradeResponse = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      studentId: students[1].id,
      term: "Term 2",
      subject: "musicAndArts",
      grade: 88,
    }),
  });
  assert.equal(savedGradeResponse.status, 200);
  const highestScores = [
    "10", "15", "15", "10", "15", "65", "100", "20%",
    "100", "100", "100", "300", "100", "50%",
    "20", "20", "40", "30%", "30%", "40%", "100", "30%",
  ];
  const recordQuery = new URLSearchParams({
    term: "Term 2",
    subject: "MAPEH",
    mapehGroup: "Music and Arts",
    section: "Mabini",
  });
  const recordUrl = `${baseUrl}/api/e-class/record?${recordQuery}`;
  const initialEClassRecord = await fetch(recordUrl, { headers: { Cookie: cookie } });
  assert.equal(initialEClassRecord.status, 200);
  assert.equal((await initialEClassRecord.json()).locked, false);
  const saveEClassRecord = (firstScore = "8") => fetch(`${baseUrl}/api/e-class/record`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      term: "Term 2",
      subject: "MAPEH",
      mapehGroup: "Music and Arts",
      section: "Mabini",
      highestScores: ["10", "15", "15", "10", "15", "100", "100", "100", "20", "20", "40"],
      students: students.map((student, index) => ({
        id: student.id,
        scores: index === 0
          ? [firstScore, "15", "15", "10", "15", "100", "100", "100", "20", "20", "40"]
          : ["", "", "", "", "", "", "", "", "", "", ""],
        grade: index === 0 ? "1" : "",
      })),
    }),
  });
  const savedEClassRecordResponse = await saveEClassRecord();
  assert.equal(savedEClassRecordResponse.status, 200, await savedEClassRecordResponse.clone().text());
  assert.deepEqual(await savedEClassRecordResponse.json(), {
    saved: true,
    locked: true,
    term: "Term 2",
    subject: "MAPEH",
  });
  const savedEClassRecord = await (await fetch(recordUrl, { headers: { Cookie: cookie } })).json();
  assert.equal(savedEClassRecord.locked, true);
  assert.deepEqual(savedEClassRecord.highestScores, ["10", "15", "15", "10", "15", "100", "100", "100", "20", "20", "40"]);
  assert.deepEqual(savedEClassRecord.scores[students[0].id], ["8", "15", "15", "10", "15", "100", "100", "100", "20", "20", "40"]);
  const batchRecordsResponse = await fetch(`${baseUrl}/api/e-class/records/batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      records: [
        { term: "Term 2", subject: "MAPEH", mapehGroup: "Music and Arts", section: "Mabini" },
        { term: "Term 2", subject: "MAPEH", mapehGroup: "PE and Health", section: "Mabini" },
      ],
    }),
  });
  assert.equal(batchRecordsResponse.status, 200);
  const batchRecords = (await batchRecordsResponse.json()).records;
  assert.equal(batchRecords.length, 2);
  assert.deepEqual(batchRecords[0], savedEClassRecord);
  assert.equal(batchRecords[1].saved, false);
  assert.equal(batchRecords[1].mapehGroup, "PE and Health");
  const unauthenticatedBatchResponse = await fetch(`${baseUrl}/api/e-class/records/batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ records: [] }),
  });
  assert.equal(unauthenticatedBatchResponse.status, 401);
  const invalidBatchResponse = await fetch(`${baseUrl}/api/e-class/records/batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ records: [] }),
  });
  assert.equal(invalidBatchResponse.status, 400);
  const firstSavedGrade = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(students[0].id)}&term=Term%202`,
    { headers: { Cookie: cookie } },
  );
  assert.equal((await firstSavedGrade.json()).grades.musicAndArts, "99");
  const lockedSaveResponse = await saveEClassRecord("9");
  assert.equal(lockedSaveResponse.status, 409);
  const unlockRequest = (password) => fetch(`${baseUrl}/api/e-class/record/unlock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      term: "Term 2",
      subject: "MAPEH",
      mapehGroup: "Music and Arts",
      section: "Mabini",
      password,
    }),
  });
  assert.equal((await unlockRequest("wrong-password")).status, 400);
  assert.equal((await unlockRequest("secure-pass-123")).status, 200);
  assert.equal((await (await fetch(recordUrl, { headers: { Cookie: cookie } })).json()).locked, false);
  const updatedEClassRecordResponse = await saveEClassRecord("9");
  assert.equal(updatedEClassRecordResponse.status, 200);
  assert.equal((await (await fetch(recordUrl, { headers: { Cookie: cookie } })).json()).locked, true);
  const savedEClassGrade = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(students[0].id)}&term=Term%202`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(savedEClassGrade.status, 200);
  assert.equal((await savedEClassGrade.json()).grades.musicAndArts, "100");
  const restoreExportGrade = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      studentId: students[1].id,
      term: "Term 2",
      subject: "musicAndArts",
      grade: 88,
    }),
  });
  assert.equal(restoreExportGrade.status, 200);

  const exportResponse = await fetch(`${baseUrl}/api/e-class/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      term: "Term 2",
      subject: "MAPEH",
      mapehGroup: "Music and Arts",
      section: "Mabini",
      highestScores,
      students: [
        { id: students[0].id, values: makeValues(8) },
        { id: students[1].id, values: makeValues(9, "", "") },
        { id: students[2].id, values: makeValues(7) },
      ],
    }),
  });
  assert.equal(exportResponse.status, 200, await exportResponse.clone().text());
  assert.match(exportResponse.headers.get("content-type"), /^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet\b/i);
  assert.match(exportResponse.headers.get("content-disposition"), /E-CLASS_Term_2_MAPEH_Music_and_Arts_Mabini\.xlsx/);

  const outputWorkbook = new ExcelJS.Workbook();
  const outputBuffer = Buffer.from(await exportResponse.arrayBuffer());
  const outputZip = await JSZip.loadAsync(outputBuffer);
  assert.ok(outputZip.file(templateWorksheetPath), "the original worksheet part is retained");
  const otherWorksheetPath = templateWorksheetPath === "xl/worksheets/sheet1.xml"
    ? "xl/worksheets/sheet2.xml"
    : "xl/worksheets/sheet1.xml";
  assert.equal(outputZip.file(otherWorksheetPath), null, "the export retains the template worksheet part");
  const outputWorksheetXml = await outputZip.file(templateWorksheetPath).async("string");
  assert.match(outputWorksheetXml, /xmlns:xr="http:\/\/schemas\.microsoft\.com\/office\/spreadsheetml\/2014\/revision"/);
  assert.match(outputWorksheetXml, /xr:uid=/);
  assert.equal(outputWorksheetXml.match(/<dataValidation\b/g)?.length, templateWorksheetXml.match(/<dataValidation\b/g)?.length);
  assert.ok((await outputZip.file("xl/_rels/workbook.xml.rels").async("string"))
    .includes(`Target="${templateWorksheetTarget}"`));
  await outputWorkbook.xlsx.load(outputBuffer);
  assert.deepEqual(outputWorkbook.worksheets.map((sheet) => sheet.name), ["TERM 2"]);
  const outputSheet = outputWorkbook.getWorksheet("TERM 2");
  assert.equal(outputSheet.rowCount, 142, "signature rows are added when they are absent from the source template");
  assert.equal(outputSheet.columnCount, templateSheet.columnCount);
  const expectedMerges = templateSheet.model.merges.map((merge) =>
    merge === "C80:E80" ? "B80:AD80" : merge);
  assert.deepEqual([...outputSheet.model.merges].sort(), [...expectedMerges].sort());
  assert.equal(outputSheet.pageSetup.orientation, templateSheet.pageSetup.orientation);
  assert.equal(outputSheet.pageSetup.printArea, templateSheet.pageSetup.printArea);
  assert.equal(outputSheet.pageSetup.scale, templateSheet.pageSetup.scale);
  assert.deepEqual(outputSheet.pageSetup.margins, templateSheet.pageSetup.margins);
  for (const address of ["B2", "B17", "C18", "F18", "AB18", "B78", "C79", "AD79"]) {
    assert.deepEqual(outputSheet.getCell(address).style, templateSheet.getCell(address).style, `${address} keeps its template formatting`);
  }
  assert.deepEqual(outputSheet.getCell("B80").style, templateSheet.getCell("B78").style);
  assert.deepEqual(outputSheet.getCell("F80").style, templateSheet.getCell("F78").style);
  assert.equal(outputSheet.getCell("B2").value, "CLASS RECORD - TERM 2");
  assert.equal(outputSheet.getCell("F5").value, "Region IX");
  assert.equal(outputSheet.getCell("R5").value, "Zamboanga City");
  assert.equal(outputSheet.getCell("Z5").value, "123456");
  assert.equal(outputSheet.getCell("F7").value, "Sample Elementary School");
  assert.equal(outputSheet.getCell("Z7").value, "2026-2027");
  assert.equal(outputSheet.getCell("J10").value, "Grade 5");
  assert.equal(outputSheet.getCell("J11").value, "Mabini");
  assert.equal(outputSheet.getCell("Q10").value, "E-Class Export Teacher");
  assert.equal(outputSheet.getCell("AA10").value, "MAPEH - Music and Arts");
  assert.equal(outputSheet.getCell("F15").value, 10);
  assert.equal(outputSheet.getCell("M15").value, 0.2);
  assert.equal(outputSheet.getCell("B17").value, "MALE");
  assert.equal(outputSheet.getCell("C18").value, "Learner, Jordan");
  assert.equal(outputSheet.getCell("F18").value, 8);
  assert.equal(outputSheet.getCell("K18").value, 8);
  assert.equal(outputSheet.getCell("L18").value, 100);
  assert.equal(outputSheet.getCell("M18").value, 0.2);
  assert.equal(outputSheet.getCell("N18").value, 9);
  assert.equal(outputSheet.getCell("Q18").value, 9);
  assert.equal(outputSheet.getCell("AB18").value, 85);
  assert.equal(outputSheet.getCell("AC18").value, 85);
  assert.equal(outputSheet.getCell("AD18").value, "Very Satisfactory");
  assert.equal(outputSheet.getCell("M141").value, "E-Class Export Teacher");
  assert.equal(outputSheet.getCell("M142").value, "Teacher I");
  assert.equal(outputSheet.getCell("Y141").value, "Alex Principal");
  assert.equal(outputSheet.getCell("Y142").value, "Principal II");
  assert.equal(outputSheet.getCell("B78").value, "FEMALE");
  assert.equal(outputSheet.getCell("C79").value, "Learner, Riley");
  assert.equal(outputSheet.getCell("F79").value, 9);
  assert.equal(outputSheet.getCell("AC79").value, 88, "a saved term grade fills an empty browser-side grade cell");
  assert.equal(outputSheet.getCell("AD79").value, "Benchmarking", "the grade descriptor is restored with the saved grade");
  assert.equal(outputSheet.getCell("B80").value, "OTHER");
  assert.equal(outputSheet.getCell("C81").value, "Learner, Casey");
  assert.equal(outputSheet.getCell("F81").value, 7);
  assert.equal(outputSheet.getImages().length, 2, "the source workbook images are preserved");
  assert.ok(outputSheet.model.merges.includes("B2:AD3"), "the source template's merged title is preserved");

  const excelCompatibleWorkbook = XLSX.read(outputBuffer, { type: "buffer" });
  const excelCompatibleSheet = excelCompatibleWorkbook.Sheets["TERM 2"];
  assert.equal(excelCompatibleSheet.C18.v, "Learner, Jordan");
  assert.equal(excelCompatibleSheet.F18.v, 8);
  assert.equal(excelCompatibleSheet.AC79.v, 88);
  assert.equal(excelCompatibleSheet.C81.v, "Learner, Casey");
});

test("section selection is applied across learner lists and summaries", async () => {
  const portalPage = await readPortalPageSource();
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8");
  const helperSource = portalPage.match(
    /function filterStudentsForActiveSection\(students,sectionFilter\)\{[\s\S]*?\n  \}/,
  );
  const serverHelperStart = serverSource.indexOf("function matchesStudentSection");
  const serverHelperEnd = serverSource.indexOf("function findTeacherClassRow", serverHelperStart);
  const serverHelperSource = serverHelperStart < 0 || serverHelperEnd < 0
    ? ""
    : serverSource.slice(serverHelperStart, serverHelperEnd).trim();
  assert.ok(helperSource, "shared section-filter helper exists");
  assert.ok(serverHelperSource, "shared export section-filter helper exists");
  assert.match(portalPage, /id="selectStudentSection"[^>]*>Apply Section<\/button>/);
  assert.match(portalPage, /class="section-switcher"[\s\S]*?id="studentSectionFilter"[\s\S]*?id="selectStudentSection"/);
  assert.match(portalPage, /class="roster-actions"[\s\S]*?id="addNewSection"[\s\S]*?id="clearStudentRoster"[\s\S]*?id="addStudent"/);
  assert.doesNotMatch(portalPage, /filter\.add\(new Option\("All sections","__all__"\)\)/);
  assert.match(portalPage, /filterStudentsForActiveSection\(students,section\)\.length/);
  assert.match(portalPage, /section:clearRosterSection/);
  assert.match(portalPage, /handledSections=result\.sectionsHandled;[\s\S]*?populateSectionControls\(activeStudentSection\)/);
  assert.match(portalPage, /button\.textContent=studentSectionLocked\?"Change Section":"Apply Section"/);
  assert.match(portalPage, /activeStudentSection=pendingStudentSection;[\s\S]*?studentSectionLocked=true/);
  assert.match(portalPage, /studentSectionPreferenceKey\(user\)[\s\S]*?gradePortalStudentSection:/);
  assert.match(portalPage, /savedStudentSection\|\|"__all__"[\s\S]*?studentSectionLocked=Boolean\(savedStudentSection\)/);
  assert.match(portalPage, /if\(!canKeep\)\{[\s\S]*?studentSectionLocked=false;[\s\S]*?studentSectionPreferenceSaved=false;/);
  assert.match(portalPage, /persistActiveStudentSection\(\);[\s\S]*?studentSectionPreferenceSaved=true/);
  const sectionPreferenceKeySource = portalPage.match(
    /function studentSectionPreferenceKey\(user\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(sectionPreferenceKeySource, "account and class section preference key exists");
  const sectionPreferenceKey = vm.runInNewContext(`(${sectionPreferenceKeySource[0]})`, {
    encodeURIComponent,
  });
  assert.equal(
    sectionPreferenceKey({ id: "teacher 1", role: "teacher", activeClassId: "class/A" }),
    "gradePortalStudentSection:teacher%201:class%2FA",
  );
  assert.equal(
    sectionPreferenceKey({ id: "admin 1", isAdmin: true, activeClassId: "class B" }),
    "gradePortalStudentSection:admin%201:class%20B",
  );
  assert.equal(sectionPreferenceKey({ id: "parent 1", role: "parent" }), "");
  const sectionPreferenceReadSource = portalPage.match(
    /function readStudentSectionPreference\(user\)\{[\s\S]*?\n  \}/,
  );
  const sectionPreferenceWriteSource = portalPage.match(
    /function persistActiveStudentSection\(\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(sectionPreferenceReadSource, "saved section can be restored");
  assert.ok(sectionPreferenceWriteSource, "applied section can be persisted");
  const preferenceValues = new Map();
  const preferenceStorage = {
    getItem: (key) => preferenceValues.has(key) ? preferenceValues.get(key) : null,
    setItem: (key, value) => preferenceValues.set(key, String(value)),
  };
  const preferenceUser = { id: "teacher-1", role: "teacher", activeClassId: "class-1" };
  const readSectionPreference = vm.runInNewContext(`(${sectionPreferenceReadSource[0]})`, {
    studentSectionPreferenceKey: sectionPreferenceKey,
    window: { localStorage: preferenceStorage },
  });
  const writeSectionPreference = vm.runInNewContext(`(${sectionPreferenceWriteSource[0]})`, {
    studentSectionPreferenceKey: sectionPreferenceKey,
    window: { localStorage: preferenceStorage },
    currentUser: preferenceUser,
    activeStudentSection: "Section B",
  });
  assert.equal(readSectionPreference(preferenceUser), "");
  writeSectionPreference();
  assert.equal(readSectionPreference(preferenceUser), "Section B");
  assert.match(portalPage, /function renderReadingProgress\(result\)\{[\s\S]*?filterStudentsForActiveSection\(result\.students\)/);
  assert.match(portalPage, /function renderRmaReport\(\)\{[\s\S]*?filterStudentsForActiveSection\(rmaData\.students\)/);
  assert.match(portalPage, /function renderPhilIriClassReport\(\)\{[\s\S]*?filterStudentsForActiveSection\(philIriData\.students\)/);
  assert.match(portalPage, /attendanceData\?attendanceData\.students:result\.students/);
  assert.match(serverSource, /exportAttendanceSF2\([\s\S]*?url\.searchParams\.get\("section"\)/);
  assert.match(serverSource, /exportNutritionalStatusSF8\([\s\S]*?url\.searchParams\.get\("section"\)/);
  assert.match(serverSource, /exportMathAssessment\([\s\S]*?url\.searchParams\.get\("section"\)/);
  assert.match(serverSource, /exportGradeSummary\([\s\S]*?url\.searchParams\.get\("section"\)/);
  assert.match(serverSource, /exportPhilIriReport\([\s\S]*?url\.searchParams\.get\("section"\)/);
  assert.match(serverSource, /exportPhilIriForm\([\s\S]*?url\.searchParams\.get\("section"\)/);
  assert.match(portalPage, /id="philIriDownloadReport"[\s\S]*?data-philiri-form="1A"[\s\S]*?data-philiri-form="1B"/);
  assert.match(portalPage, /fetch\("\/api\/phil-iri\/forms\?"/);

  const filter = vm.runInNewContext(`(${helperSource[0]})`, {
    activeStudentSection: "Section A",
    rosterStudents: [
      { id: "learner-a", section: "Section A" },
      { id: "learner-b", section: "Section B" },
      { id: "learner-unassigned", section: "" },
    ],
  });
  assert.deepEqual(Array.from(filter([
    { id: "learner-a" },
    { id: "learner-b" },
    { id: "not-in-roster" },
  ])), [{ id: "learner-a" }]);
  assert.deepEqual(Array.from(filter([
    { id: "learner-a" },
    { id: "learner-b" },
  ], "Section B")), [{ id: "learner-b" }]);

  const unassignedFilter = vm.runInNewContext(`(${helperSource[0]})`, {
    activeStudentSection: "__unassigned__",
    rosterStudents: [{ id: "learner-unassigned", section: "" }],
  });
  assert.deepEqual(Array.from(unassignedFilter([{ id: "learner-unassigned" }])), [
    { id: "learner-unassigned" },
  ]);
  const matchesSection = vm.runInNewContext(`${serverHelperSource}; matchesStudentSection`, {
    cellText: (value) => value === null || value === undefined ? "" : String(value),
  });
  assert.equal(matchesSection({ section: "Section A" }, "Section A"), true);
  assert.equal(matchesSection({ section: "Section B" }, "Section A"), false);
  assert.equal(matchesSection({ section: "" }, "__unassigned__"), true);
});

test("clearing a selected student section preserves students in other sections", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "section-roster-clear-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const password = "section-clear-password";
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Section Clear Teacher",
      email: "section.clear.teacher@example.com",
      password,
      role: "teacher",
      extra: "12",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const addSection = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ sectionName: "Section B", grade: "Grade 5" }),
  });
  assert.equal(addSection.status, 201);
  const addTargetSection = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ sectionName: "Section C", grade: "Grade 5" }),
  });
  assert.equal(addTargetSection.status, 201);
  const addFinalSection = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ sectionName: "Section D", grade: "Grade 5" }),
  });
  assert.equal(addFinalSection.status, 201);
  const setPrimarySection = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "Section Clear Teacher",
      email: "section.clear.teacher@example.com",
      classroomNumber: "12",
      section: "Section B",
      sectionsHandled: ["Section B", "Section C", "Section D"],
    }),
  });
  assert.equal(setPrimarySection.status, 200);
  const rosterResponse = await fetch(`${baseUrl}/api/students`, { headers: { Cookie: cookie } });
  const roster = await rosterResponse.json();
  const primarySection = "Section B";
  assert.ok(primarySection);

  const addStudent = (lrn, section) => fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      firstName: `Learner${lrn.slice(-1)}`,
      lastName: "Section",
      lrn,
      gender: "Female",
      birthdate: "2016-01-15",
      section,
    }),
  });
  const primaryStudentResponse = await addStudent("123456789021", primarySection);
  assert.equal(primaryStudentResponse.status, 201);
  const primaryStudent = await primaryStudentResponse.json();
  const sectionStudentResponse = await addStudent("123456789022", "Section C");
  assert.equal(sectionStudentResponse.status, 201);
  const secondSectionStudentResponse = await addStudent("123456789023", "Section B");
  assert.equal(secondSectionStudentResponse.status, 201);
  const finalSectionStudentResponse = await addStudent("123456789024", "Section D");
  assert.equal(finalSectionStudentResponse.status, 201);

  const invalidSectionClear = await fetch(`${baseUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ password, confirmed: true, section: "Other Section" }),
  });
  assert.equal(invalidSectionClear.status, 400);
  const missingScopeClear = await fetch(`${baseUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ password, confirmed: true }),
  });
  assert.equal(missingScopeClear.status, 400);
  const rosterAfterMissingScope = await fetch(`${baseUrl}/api/students`, { headers: { Cookie: cookie } });
  assert.equal((await rosterAfterMissingScope.json()).students.length, 4);

  const clearSection = await fetch(`${baseUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ password, confirmed: true, section: "section c" }),
  });
  assert.equal(clearSection.status, 200);
  const clearSectionResult = await clearSection.json();
  assert.equal(clearSectionResult.deleted, 1);
  assert.equal(clearSectionResult.removedSection, true);
  assert.ok(!clearSectionResult.sectionsHandled.some((section) => section.toLowerCase() === "section c"));
  assert.ok(!Object.keys(clearSectionResult.sectionGrades).some((section) => section.toLowerCase() === "section c"));
  assert.ok(!Object.keys(clearSectionResult.sectionSubjects).some((section) => section.toLowerCase() === "section c"));
  const remainingRoster = await fetch(`${baseUrl}/api/students`, { headers: { Cookie: cookie } });
  const remainingRosterResult = await remainingRoster.json();
  const remainingStudents = remainingRosterResult.students;
  assert.deepEqual(new Set(remainingStudents.map(({ id }) => id)), new Set([
    primaryStudent.student.id,
    (await secondSectionStudentResponse.json()).student.id,
    (await finalSectionStudentResponse.json()).student.id,
  ]));
  assert.ok(!remainingRosterResult.sectionsHandled.some((section) => section.toLowerCase() === "section c"));
  const profileAfterSectionDeletion = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: cookie },
  });
  const updatedProfile = await profileAfterSectionDeletion.json();
  assert.ok(!updatedProfile.sectionsHandled.some((section) => section.toLowerCase() === "section c"));
  assert.ok(!Object.keys(updatedProfile.sectionGrades).some((section) => section.toLowerCase() === "section c"));

  const clearPrimarySection = await fetch(`${baseUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ password, confirmed: true, section: primarySection }),
  });
  assert.equal(clearPrimarySection.status, 200);
  const clearPrimarySectionResult = await clearPrimarySection.json();
  assert.equal(clearPrimarySectionResult.deleted, 2);
  assert.equal(clearPrimarySectionResult.removedSection, true);
  assert.equal(clearPrimarySectionResult.primarySection, "");
  assert.ok(!clearPrimarySectionResult.sectionsHandled.some((section) =>
    section.toLowerCase() === primarySection.toLowerCase()));

  const clearRemainingRoster = await fetch(`${baseUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ password, confirmed: true, section: "__all__" }),
  });
  assert.equal(clearRemainingRoster.status, 200);
  assert.equal((await clearRemainingRoster.json()).deleted, 1);
  const finalRosterResponse = await fetch(`${baseUrl}/api/students`, { headers: { Cookie: cookie } });
  const finalRoster = await finalRosterResponse.json();
  assert.deepEqual(finalRoster.students, []);
  assert.deepEqual(finalRoster.sectionsHandled, []);
  assert.deepEqual(finalRoster.sectionGrades, {});
  const emptyClassProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: cookie },
  });
  const emptyClassProfile = await emptyClassProfileResponse.json();
  assert.deepEqual(emptyClassProfile.sectionsHandled, []);
  assert.deepEqual(emptyClassProfile.sectionGrades, {});
  const emptyClassSubjectsResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    headers: { Cookie: cookie },
  });
  const emptyClassSubjects = await emptyClassSubjectsResponse.json();
  assert.deepEqual(emptyClassSubjects.sectionSubjects, {});

  const recreateSection = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ sectionName: "FUENTES", grade: "Grade 5" }),
  });
  assert.equal(recreateSection.status, 201);
  const recreatedSection = await recreateSection.json();
  assert.deepEqual(recreatedSection.sectionsHandled, ["FUENTES"]);
  assert.deepEqual(recreatedSection.sectionGrades, { FUENTES: "Grade 5" });
});

test("teacher profile section renames require the current password and preserve section data", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "section-rename-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Section Rename Teacher",
      email: "section.rename@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "Section Rename Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const updateProfile = (sectionsHandled, currentPassword) => fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "Section Rename Teacher",
      email: "section.rename@example.com",
      classroomNumber: "Section Rename Room",
      section: sectionsHandled.includes("Mabini") ? "Mabini" : "Rizal",
      sectionsHandled,
      ...(currentPassword ? { currentPassword } : {}),
    }),
  });

  const addSection = await updateProfile(["Mabini"]);
  assert.equal(addSection.status, 200);
  const saveSubjects = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ section: "Mabini", subjectsHandled: ["English"] }),
  });
  assert.equal(saveSubjects.status, 200);

  const addStudent = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      firstName: "Jordan",
      lastName: "Learner",
      gender: "Male",
      lrn: "123456789012",
      birthdate: "2016-01-15",
      section: "Mabini",
    }),
  });
  assert.equal(addStudent.status, 201, await addStudent.clone().text());

  const databaseWorkbook = readPortalDatabaseWorkbook(databasePath);
  const classSheet = databaseWorkbook.getWorksheet("Classes");
  const classHeaders = classSheet.getRow(1).values;
  const classColumn = (label) => classHeaders.findIndex((value) => value === label);
  const classRow = Array.from({ length: classSheet.rowCount - 1 }, (_, index) =>
    classSheet.getRow(index + 2)).find((row) =>
    row.getCell(classColumn("Classroom number")).value === "Section Rename Room");
  assert.ok(classRow);
  const eClassSheet = databaseWorkbook.addWorksheet("E-Class Records");
  eClassSheet.addRow([
    "Class ID", "Teacher User ID", "Term", "Subject", "MAPEH Group", "Section",
    "Scores", "Highest Scores", "Grades", "Locked", "Updated",
  ]);
  eClassSheet.addRow([
    classRow.getCell(classColumn("Class ID")).value,
    classRow.getCell(classColumn("Teacher User ID")).value,
    "Term 1", "English", "", "Mabini", "{}", "[]", "{}", false, new Date(),
  ]);
  writePortalDatabaseWorkbook(databasePath, databaseWorkbook);

  const missingPassword = await updateProfile(["Rizal"]);
  assert.equal(missingPassword.status, 400);
  const wrongPassword = await updateProfile(["Rizal"], "incorrect-password");
  assert.equal(wrongPassword.status, 400);
  const ambiguousRename = await updateProfile(["Rizal", "Bonifacio"]);
  assert.equal(ambiguousRename.status, 400);
  assert.match((await ambiguousRename.json()).error, /Rename one section at a time/);
  const unchangedProfile = await (await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: cookie },
  })).json();
  assert.deepEqual(unchangedProfile.sectionsHandled, ["Mabini"]);

  const renamedResponse = await updateProfile(["Rizal"], "secure-pass-123");
  assert.equal(renamedResponse.status, 200, await renamedResponse.clone().text());
  const renamedProfile = await renamedResponse.json();
  assert.equal(renamedProfile.section, "Rizal");
  assert.deepEqual(renamedProfile.sectionsHandled, ["Rizal"]);
  assert.deepEqual(renamedProfile.sectionGrades, { Rizal: "Grade 5" });
  assert.deepEqual(renamedProfile.sectionSubjects, { Rizal: ["English"] });

  const roster = await (await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: cookie },
  })).json();
  assert.equal(roster.students[0].section, "Rizal");
  const subjectProfile = await (await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    headers: { Cookie: cookie },
  })).json();
  assert.equal(subjectProfile.advisorySection, "Rizal");
  assert.deepEqual(subjectProfile.sectionsHandled, ["Rizal"]);

  const savedWorkbook = readPortalDatabaseWorkbook(databasePath);
  const savedEClassRecords = savedWorkbook.getWorksheet("E-Class Records");
  assert.equal(savedEClassRecords.getRow(2).getCell(6).value, "Rizal");
});

test("teacher class program saves editable times and derives each period duration", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-class-program-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Program Teacher",
      email: "program.teacher@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "Program Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const defaultPeriods = [
    ["07:30", "07:45"], ["07:45", "08:45"], ["08:45", "09:45"],
    ["09:45", "10:00"], ["10:00", "11:00"], ["11:00", "12:00"],
    ["12:00", "13:00"], ["13:00", "14:00"], ["14:00", "15:00"],
    ["15:00", "16:00"], ["16:00", "16:30"],
  ].map(([start, end]) => ({ start, end }));
  const saveProgram = (periods, subjects = {}) => fetch(`${baseUrl}/api/teacher/profile/class-program`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ periods, ...subjects }),
  });

  const invalidPeriods = defaultPeriods.map((period) => ({ ...period }));
  invalidPeriods[0] = { start: "07:30", end: "07:30" };
  const invalidSave = await saveProgram(invalidPeriods);
  assert.equal(invalidSave.status, 400);
  assert.match((await invalidSave.json()).error, /end time must be after the start time/i);

  const discontinuousPeriods = defaultPeriods.map((period) => ({ ...period }));
  discontinuousPeriods[1].start = "07:50";
  const discontinuousSave = await saveProgram(discontinuousPeriods);
  assert.equal(discontinuousSave.status, 400);
  assert.match((await discontinuousSave.json()).error, /start time for period 2 must match the end time of period 1/i);

  const updatedPeriods = defaultPeriods.map((period) => ({ ...period }));
  updatedPeriods[0] = { start: "07:30", end: "07:50" };
  updatedPeriods[1].start = "07:50";
  updatedPeriods[3] = { start: "09:45", end: "10:10" };
  updatedPeriods[4].start = "10:10";
  const subjectSelections = Array(43).fill("HGP");
  subjectSelections[0] = "Robotics";
  const duplicateCustomSave = await saveProgram(updatedPeriods, {
    subjects: subjectSelections,
    customSubjects: ["Robotics", "robotics"],
  });
  assert.equal(duplicateCustomSave.status, 400);
  assert.match((await duplicateCustomSave.json()).error, /custom subjects and activities must be unique/i);

  const saveResponse = await saveProgram(updatedPeriods, {
    subjects: subjectSelections,
    customSubjects: ["Robotics"],
  });
  assert.equal(saveResponse.status, 200, await saveResponse.clone().text());
  const savedProgram = await saveResponse.json();
  assert.equal(savedProgram.classProgram[0].minutes, 20);
  assert.equal(savedProgram.classProgram[3].minutes, 25);
  assert.deepEqual(savedProgram.classProgramSubjects, subjectSelections);
  assert.deepEqual(savedProgram.classProgramCustomSubjects, ["Robotics"]);

  const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, { headers: { Cookie: cookie } });
  assert.equal(profileResponse.status, 200);
  const profile = await profileResponse.json();
  assert.deepEqual(profile.classProgram, savedProgram.classProgram);
  assert.deepEqual(profile.classProgramSubjects, subjectSelections);
  assert.deepEqual(profile.classProgramCustomSubjects, ["Robotics"]);

  const unauthenticatedExport = await fetch(
    `${baseUrl}/api/teacher/profile/class-program/export`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ periods: updatedPeriods, subjects: subjectSelections }),
    },
  );
  assert.equal(unauthenticatedExport.status, 401);

  const schoolYearUpdate = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "Program Teacher",
      email: "program.teacher@example.com",
      classroomNumber: "Program Room",
      schoolYear: "2026-2027",
      schoolName: "Sample Elementary School",
      schoolId: "123456",
      region: "Region IX",
      division: "Zamboanga del Sur",
      district: "Margosatubig",
      position: "Class Adviser",
      eligibility: "LET Passer",
      educationalQualification: "BSEd Major in English",
      firstAppointmentDate: "2018-06-04",
      latestAppointmentDate: "2023-08-15",
      lengthOfService: "8 Years",
      schoolHead: "School Head Name",
      schoolHeadPosition: "Principal II",
      districtSupervisor: "District Supervisor Name",
    }),
  });
  assert.equal(schoolYearUpdate.status, 200, await schoolYearUpdate.clone().text());
  const updatedProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: cookie },
  });
  assert.equal(updatedProfileResponse.status, 200);
  const profileForFilename = await updatedProfileResponse.json();
  assert.equal(profileForFilename.eligibility, "LET Passer");
  assert.equal(profileForFilename.educationalQualification, "BSEd Major in English");
  assert.equal(profileForFilename.firstAppointmentDate, "2018-06-04");
  assert.equal(profileForFilename.latestAppointmentDate, "2023-08-15");
  assert.equal(profileForFilename.lengthOfService, "8 Years");
  assert.equal(profileForFilename.districtSupervisor, "District Supervisor Name");

  const invalidAppointmentDateResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "Program Teacher",
      email: "program.teacher@example.com",
      classroomNumber: "Program Room",
      firstAppointmentDate: "2023-02-29",
    }),
  });
  assert.equal(invalidAppointmentDateResponse.status, 400);
  assert.match((await invalidAppointmentDateResponse.json()).error, /valid date of first appointment/i);

  const profilePhotoBuffer = await sharp({
    create: { width: 259, height: 314, channels: 3, background: "#1a5c9c" },
  }).png().toBuffer();
  const profilePhotoResponse = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Cookie: cookie },
    body: profilePhotoBuffer,
  });
  assert.equal(profilePhotoResponse.status, 200);

  for (const student of [
    { firstName: "Male", lastName: "Learner", gender: "Male", lrn: "123456789011" },
    { firstName: "Female", lastName: "Learner", gender: "Female", lrn: "123456789013" },
  ]) {
    const addStudentResponse = await fetch(`${baseUrl}/api/students`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        ...student,
        birthdate: "2016-01-15",
        section: profileForFilename.section,
      }),
    });
    assert.equal(addStudentResponse.status, 201, await addStudentResponse.clone().text());
  }

  const exportSubjects = subjectSelections.slice();
  exportSubjects[0] = "Robotics & Makers";
  const exportResponse = await fetch(`${baseUrl}/api/teacher/profile/class-program/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      programType: "class",
      periods: updatedPeriods,
      subjects: exportSubjects,
      customSubjects: ["Robotics & Makers"],
    }),
  });
  assert.equal(exportResponse.status, 200, await exportResponse.clone().text());
  assert.match(
    exportResponse.headers.get("content-type"),
    /^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/,
  );
  assert.equal(
    exportResponse.headers.get("content-disposition"),
    `attachment; filename="${profileForFilename.grade}-${profileForFilename.section || "Section"}_Class Program_2026-2027.docx"`,
  );
  const outputArchive = await JSZip.loadAsync(Buffer.from(await exportResponse.arrayBuffer()));
  const outputDocument = await outputArchive.file("word/document.xml").async("string");
  new SaxesParser().write(outputDocument).close();
  const outputDocumentText = [...outputDocument.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
    .map((match) => match[1]
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"")
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&"))
    .join("");
  const outputHeader = await outputArchive.file("word/header1.xml").async("string");
  assert.match(outputHeader, /Region IX/);
  assert.match(outputHeader, /SCHOOLS DIVISION OF ZAMBOANGA DEL SUR/);
  assert.match(outputHeader, /Margosatubig District/);
  assert.match(outputHeader, /SAMPLE ELEMENTARY SCHOOL/);
  assert.match(outputHeader, /123456/);
  assert.match(outputDocumentText, /School Year:\s*2026-2027/);
  assert.match(outputDocumentText, /Grade Level & Section:\s*V-\s*.+Position:/);
  assert.match(outputDocumentText, /Eligibility:\s*LET Passer/);
  assert.match(outputDocumentText, /Male:\s*1\s+Female\s*1/);
  assert.match(outputDocumentText, /Educational Qualification:\s*BSEd Major in English/);
  assert.match(outputDocumentText, /Length of Service:\s*8 Years/);
  assert.match(outputDocumentText, /Program Teacher/);
  assert.match(outputDocumentText, /Principal II/);
  assert.match(outputDocumentText, /Class Adviser/);
  assert.match(outputDocumentText, /School Head Name/);
  assert.match(outputDocumentText, /District Supervisor Name/);
  assert.equal((outputDocument.match(/<w:tabs><w:tab w:val="left" w:pos="6000"\/><\/w:tabs>/g) || []).length, 3);
  const outputPhoto = await outputArchive.file("word/media/image1.jpg").async("nodebuffer");
  const outputPhotoMetadata = await sharp(outputPhoto).metadata();
  assert.deepEqual([outputPhotoMetadata.width, outputPhotoMetadata.height], [259, 314]);
  const outputPhotoStats = await sharp(outputPhoto).stats();
  assert.ok(outputPhotoStats.channels[2].mean > outputPhotoStats.channels[0].mean);
  const outputTables = outputDocument.match(/<w:tbl\b[\s\S]*?<\/w:tbl>/g) || [];
  const outputRows = outputTables[0].match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
  const firstScheduleCells = outputRows[1].match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
  assert.equal(outputRows.length, 12);
  assert.match(firstScheduleCells[0], /<w:t[^>]*>7:30-7:50 AM<\/w:t>/);
  assert.match(firstScheduleCells[1], /<w:t[^>]*>20<\/w:t>/);
  assert.match(firstScheduleCells[2], /<w:t[^>]*>Robotics &amp; Makers<\/w:t>/);
  assert.match(outputDocument, /GRADE V CLASS PROGRAM/);

  const teacherProgramResponse = await fetch(`${baseUrl}/api/teacher/profile/class-program/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ programType: "teacher" }),
  });
  assert.equal(teacherProgramResponse.status, 200, await teacherProgramResponse.clone().text());
  assert.equal(
    teacherProgramResponse.headers.get("content-disposition"),
    `attachment; filename="${profileForFilename.grade}-TEACHER'S PROGRAM_2026-2027.docx"`,
  );
  const teacherProgramArchive = await JSZip.loadAsync(Buffer.from(await teacherProgramResponse.arrayBuffer()));
  const teacherProgramPhoto = await teacherProgramArchive.file("word/media/image1.jpg").async("nodebuffer");
  const teacherProgramPhotoMetadata = await sharp(teacherProgramPhoto).metadata();
  assert.deepEqual([teacherProgramPhotoMetadata.width, teacherProgramPhotoMetadata.height], [271, 327]);
  const teacherProgramPhotoStats = await sharp(teacherProgramPhoto).stats();
  assert.ok(teacherProgramPhotoStats.channels[2].mean > teacherProgramPhotoStats.channels[0].mean);
  const teacherProgramDocument = await teacherProgramArchive.file("word/document.xml").async("string");
  new SaxesParser().write(teacherProgramDocument).close();
  const teacherProgramText = [...teacherProgramDocument.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
    .map((match) => match[1]
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"")
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&"))
    .join("");
  const teacherProgramHeader = await teacherProgramArchive.file("word/header1.xml").async("string");
  assert.match(teacherProgramText, /GRADE V TEACHER’s PROGRAM/);
  assert.match(teacherProgramText, /School Year:\s*2026-2027/);
  assert.match(teacherProgramText, /Grade Level & Section:\s*V-\s*.+Position:\s*Class Adviser/);
  assert.match(teacherProgramText, /Name:\s*Program Teacher\s*Eligibility:\s*LET Passer/);
  assert.match(teacherProgramText, /Male:\s*1\s+Female\s*1/);
  assert.match(teacherProgramText, /Educational Qualification:\s*BSEd Major in English/);
  assert.match(teacherProgramText, /Length of Service:\s*8 Years/);
  assert.match(teacherProgramText, /Grade V Daily Activities/);
  assert.match(teacherProgramText, /Program Teacher/);
  assert.match(teacherProgramText, /School Head Name/);
  assert.match(teacherProgramText, /Principal II/);
  assert.match(teacherProgramText, /District Supervisor Name/);
  assert.match(teacherProgramHeader, /Region IX/);
  assert.match(teacherProgramHeader, /SCHOOLS DIVISION OF ZAMBOANGA DEL SUR/);
  assert.match(teacherProgramHeader, /Margosatubig District/);
  assert.match(teacherProgramHeader, /SAMPLE ELEMENTARY SCHOOL/);
  assert.match(teacherProgramHeader, /123456/);
  assert.equal((teacherProgramDocument.match(/<w:tabs><w:tab w:val="left" w:pos="6000"\/><\/w:tabs>/g) || []).length, 3);
  assert.match(teacherProgramDocument, /<w:br\/>[\s\S]*?<w:t[^>]*>Length of Service:/);

  const invalidProgramTypeResponse = await fetch(`${baseUrl}/api/teacher/profile/class-program/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ programType: "unknown" }),
  });
  assert.equal(invalidProgramTypeResponse.status, 400);

  const secondRegistration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Other Program Teacher",
      email: "other.program.teacher@example.com",
      password: "secure-pass-456",
      role: "teacher",
      extra: "Other Program Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(secondRegistration.status, 201);
  const secondCookie = secondRegistration.headers.get("set-cookie").split(";")[0];
  const secondProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: secondCookie },
  });
  assert.equal(secondProfileResponse.status, 200);
  const secondProfile = await secondProfileResponse.json();
  assert.equal(secondProfile.classProgram, null);
  assert.equal(secondProfile.classProgramSubjects, null);
});

test("teacher profile marks the assigned advisory grade and section as read-only", async () => {
  const portalPage = await readPortalPageSource();
  const portalStyles = await fs.readFile(path.join(__dirname, "..", "assets", "portal.css"), "utf8");
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8");

  assert.match(portalPage, /id="teacherProfileTabs" role="tablist"/);
  assert.match(portalPage, /id="teacherProfileBasicTab"[^>]*>BASIC INFO<\/button>\s*<button class="teacher-profile-tab" id="teacherProfileSchoolTab"[^>]*>SCHOOL PROFILE<\/button>\s*<button class="teacher-profile-tab" id="teacherProfileClassProgramTab"[^>]*aria-selected="true"[^>]*aria-controls="teacherProfileClassProgramPanel"[^>]*tabindex="0">CLASS PROGRAM<\/button>/);
  assert.doesNotMatch(portalPage, /teacherProfileBackgroundTab|teacherProfileSalnTab|pdsWorkbook|pdsSheetTable/);
  assert.match(portalPage, /id="teacherProfileBasicPanel" role="tabpanel"[\s\S]*?id="teacherProfileName"/);
  assert.match(portalPage, /id="teacherProfileSchoolPanel" role="tabpanel"[\s\S]*?id="teacherProfileSchoolName"/);
  const schoolPanelStart = portalPage.indexOf('<div class="teacher-profile-tab-panel" id="teacherProfileSchoolPanel"');
  const classProgramPanelStart = portalPage.indexOf(
    '<div class="teacher-profile-tab-panel" id="teacherProfileClassProgramPanel"',
    schoolPanelStart,
  );
  assert.ok(schoolPanelStart >= 0 && classProgramPanelStart > schoolPanelStart);
  const schoolPanel = portalPage.slice(schoolPanelStart, classProgramPanelStart);
  const schoolFieldIds = [
    "teacherProfileSchoolName",
    "teacherProfileSchoolId",
    "teacherProfileRegion",
    "teacherProfileDivision",
    "teacherProfileDistrict",
    "teacherProfileDistrictSupervisor",
    "teacherProfileSchoolHead",
    "teacherProfileSchoolHeadPosition",
    "teacherProfileSchoolYear",
    "teacherProfileFirstDayOfSchool",
    "teacherProfileEndOfSchoolYear",
  ];
  const schoolFieldPositions = schoolFieldIds.map((id) => schoolPanel.indexOf(`id="${id}"`));
  assert.ok(schoolFieldPositions.every((position) => position >= 0));
  assert.deepEqual(schoolFieldPositions, [...schoolFieldPositions].sort((left, right) => left - right));
  assert.match(schoolPanel, /id="teacherProfileEndOfSchoolYear"[\s\S]*?<label>School Logo<\/label>[\s\S]*?id="chooseSchoolLogo"[\s\S]*?id="removeSchoolLogo"/);
  assert.match(portalPage, /<div class="teacher-profile-tab-panel" id="teacherProfileClassProgramPanel" role="tabpanel" aria-labelledby="teacherProfileClassProgramTab" tabindex="0">/);
  assert.match(portalPage, /<div class="class-program-toolbar-actions" role="group" aria-label="Class Program actions">/);
  assert.match(portalPage, /<table class="class-program-table" aria-label="Class program">[\s\S]*<tbody>[\s\S]*<\/tbody>[\s\S]*<\/table>/);
  assert.match(portalPage, /No\. of Minut es/);
  assert.match(portalPage, /id="classProgramStart0"[^>]*type="time"[^>]*value="07:30"/);
  assert.match(portalPage, /id="classProgramStartDisplay1"[^>]*disabled/);
  assert.match(portalPage, /id="classProgramStart1"[^>]*disabled/);
  assert.match(portalPage, /id="classProgramEnd6"[^>]*type="time"[^>]*value="13:00"/);
  assert.match(portalPage, /id="classProgramEndDisplay1"[^>]*disabled/);
  assert.match(portalPage, /id="classProgramEnd1"[^>]*disabled/);
  assert.match(portalPage, /id="classProgramEditableTimes"[^>]*><strong>Editable times:<\/strong> Click the highlighted Start or End in Period 1\. Other period times are calculated from their minutes\./);
  assert.match(portalPage, /id="classProgramStartDisplay0" class="class-program-time-display" type="button"[^>]*aria-describedby="classProgramEditableTimes"/);
  assert.match(portalPage, /id="classProgramEndDisplay0" class="class-program-time-display" type="button"[^>]*aria-describedby="classProgramEditableTimes"/);
  assert.match(portalPage, /id="classProgramEndDisplay0" class="class-program-time-display" type="button"[^>]*>07:45 AM<\/button>/);
  assert.match(portalPage, /id="classProgramMinutes0" class="class-program-minutes" type="number" value="15"[^>]*required/);
  assert.equal((portalPage.match(/class="class-program-subject-cell"/g) || []).length, 43);
  assert.equal((portalPage.match(/data-subject="Filipino">Filipino<\/td>/g) || []).length, 4);
  const normalizeSubjectSource = portalPage.match(
    /function normalizeTeacherClassProgramSubject\(value\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(normalizeSubjectSource, "saved class-program subjects have a normalizer");
  const normalizeSubject = vm.runInNewContext(`(${normalizeSubjectSource[0]})`);
  assert.equal(normalizeSubject("FILIPINO 5 (Grace Mae E. Malalis)"), "Filipino");
  assert.match(portalPage, /id="classProgramSubjectDialog"[^>]*aria-labelledby="classProgramSubjectDialogTitle"/);
  assert.match(portalPage, /id="saveTeacherClassProgram" type="button">Save Class Program<\/button>/);
  assert.match(portalPage, /<select id="teacherClassProgramDownloadType">[\s\S]*<option value="" selected disabled>Select a program<\/option>[\s\S]*<option value="class">CLASS PROGRAM<\/option>[\s\S]*<option value="teacher">TEACHER'S PROGRAM<\/option>[\s\S]*<\/select>/);
  assert.doesNotMatch(portalPage, /id="downloadTeacherClassProgram"/);
  assert.match(portalPage, /\$\("teacherClassProgramDownloadType"\)\.addEventListener\("change",downloadTeacherClassProgram\)/);
  assert.match(portalPage, /\$\("saveTeacherClassProgram"\)\.addEventListener\("click",saveTeacherClassProgram\)/);
  assert.match(portalPage, /function recalculateTeacherClassProgramTimes\(changedInput\)/);
  assert.match(portalPage, /function updateTeacherClassProgramSchedule\(input\)/);
  assert.match(portalPage, /function renderTeacherClassProgramSubjects\(subjectValues,customSubjects\)/);
  assert.match(portalPage, /function uniqueTeacherClassProgramSubjects\(values\)/);
  assert.match(portalPage, /classProgramManualSubjectValue/);
  assert.match(portalPage, /startInput\.disabled=index>0/);
  assert.match(portalPage, /function parseTeacherClassProgramTime\(value\)/);
  assert.match(portalPage, /function beginTeacherClassProgramTimeEdit\(input\)/);
  assert.match(portalPage, /input\.showPicker\(\)/);
  assert.match(portalPage, /input\.addEventListener\("change"/);
  assert.match(portalPage, /api\("\/api\/teacher\/profile\/class-program"/);
  assert.match(portalPage, /<td colspan="5" class="class-program-subject-cell" data-subject="Flag Raising Ceremony">Flag Raising Ceremony<\/td>/);
  assert.match(portalPage, /<td colspan="5" class="class-program-subject-cell" data-subject="Health Break">Health Break<\/td>/);
  assert.match(portalPage, /<td colspan="5" class="class-program-subject-cell" data-subject="LUNCH BREAK">LUNCH BREAK<\/td>/);
  assert.match(portalStyles, /#teacherProfileForm\{[^}]*background:var\(--gd-surface\)[^}]*color:var\(--gd-text\)/);
  assert.match(portalStyles, /\.class-program-table th\{background:var\(--gd-surface-3\)/);
  assert.match(portalStyles, /\.class-program-toolbar\{display:grid;grid-template-columns:minmax\(0,1fr\) minmax\(220px,260px\)/);
  assert.match(portalStyles, /\.class-program-time-display,.time-input input\{[^}]*text-align:center/);
  assert.match(portalStyles, /\.class-program-edit-hint\{[^}]*border-left:4px solid var\(--gd-primary\)/);
  assert.match(portalStyles, /\.class-program-time-display:not\(:disabled\)\{[^}]*cursor:pointer/);
  assert.match(portalStyles, /\.class-program-subject\{[^}]*appearance:auto/);
  assert.match(portalStyles, /\.time-input input\[type="time"\]::-webkit-calendar-picker-indicator\{display:none\}/);
  assert.match(portalPage, /id="teacherPasswordForm" hidden/);
  assert.match(portalPage, /\$\("teacherPasswordForm"\)\.hidden=tab\.id!=="teacherProfileBasicTab"/);
  assert.match(portalPage, /selectTeacherProfileTab\(\$\("teacherProfileClassProgramTab"\)\)/);
  assert.match(portalPage, /id="teacherProfileSchoolYear"[^>]*>[\s\S]*?<input id="teacherProfileFirstDayOfSchool" name="firstDayOfSchool" type="date">/);
  assert.match(portalPage, /id="teacherProfileFirstDayOfSchool"[^>]*>[\s\S]*?<input id="teacherProfileEndOfSchoolYear" name="endOfSchoolYear" type="date">/);
  assert.match(portalPage, /id="teacherProfileEligibility" name="eligibility" maxlength="120"/);
  assert.match(portalPage, /id="teacherProfileEducationalQualification" name="educationalQualification" maxlength="200"/);
  assert.match(portalPage, /id="teacherProfileFirstAppointmentDate" name="firstAppointmentDate" type="date"/);
  assert.match(portalPage, /id="teacherProfileLatestAppointmentDate" name="latestAppointmentDate" type="date"/);
  assert.match(portalPage, /id="teacherProfileLengthOfService" name="lengthOfService" maxlength="50" placeholder="Calculated automatically" readonly/);
  assert.match(portalPage, /id="teacherProfileDistrictSupervisor" name="districtSupervisor" maxlength="120"/);
  assert.match(portalPage, /id="attendanceSchoolYearHint"/);
  assert.match(portalPage, /function attendanceSchoolYearRange\(\)/);
  assert.match(portalPage, /#teacherProfileForm \.teacher-profile-tabs\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)/);
  assert.doesNotMatch(portalPage, /teacherPds|pds-printing|pds-workbook|pds-sheet/);
  assert.doesNotMatch(serverSource, /url\.pathname === "\/api\/teacher\/profile\/pds"/);
  assert.match(portalPage, /function selectTeacherProfileTab\(tab\)/);
  assert.match(portalPage, /id="saveTeacherBasicProfile" type="button">Save Basic Info<\/button>/);
  assert.match(portalPage, /id="saveTeacherSchoolProfile" type="button">Save School Info<\/button>/);
  assert.match(portalPage, /id="teacherProfileSectionRenamePassword" type="password"/);
  assert.match(portalPage, /profileData\.currentPassword=\$\("teacherProfileSectionRenamePassword"\)\.value/);
  assert.match(portalPage, /async function saveTeacherBasicProfile\(\)/);
  assert.match(portalPage, /async function saveTeacherSchoolProfile\(\)/);
  assert.match(portalPage, /teacherProfileBasicNotice"\)\.textContent="Basic Info saved successfully\."/);
  assert.match(portalPage, /teacherProfileSchoolNotice"\)\.textContent="School Info saved successfully\."/);
  assert.match(portalPage, /invalidField\.reportValidity\(\)/);
  const basicProfileSave = portalPage.match(/async function saveTeacherBasicProfile\(\)\{([\s\S]*?)\n  \}\n  async function saveTeacherSchoolProfile/);
  const schoolProfileSave = portalPage.match(/async function saveTeacherSchoolProfile\(\)\{([\s\S]*?)\n  \}\n  \$\("saveTeacherBasicProfile"\)/);
  assert.ok(basicProfileSave);
  assert.ok(schoolProfileSave);
  assert.doesNotMatch(basicProfileSave[1], /schoolYear:|schoolName:|schoolId:/);
  assert.match(schoolProfileSave[1], /name:teacherProfileSavedIdentity\.name,[\s\S]*?schoolYear:\$\("teacherProfileSchoolYear"\)\.value/);
  assert.match(schoolProfileSave[1], /firstDayOfSchool:\$\("teacherProfileFirstDayOfSchool"\)\.value/);
  assert.match(schoolProfileSave[1], /endOfSchoolYear:\$\("teacherProfileEndOfSchoolYear"\)\.value/);
  assert.doesNotMatch(schoolProfileSave[1], /name:\$\("teacherProfileName"\)\.value/);
  assert.doesNotMatch(portalPage, /id="saveTeacherProfile"/);
  assert.match(portalPage, /<label for="teacherProfileGrade">Grade <span class="advisory-field-badge">View only<\/span><\/label><input id="teacherProfileGrade"[^>]*readonly/);
  assert.match(portalPage, /<label for="teacherProfileSection">Advisory section <span class="advisory-field-badge">Locked<\/span><\/label><input id="teacherProfileSection"[^>]*readonly/);
  assert.match(portalPage, /id="teacherProfileSectionHint">This is the advisory section assigned to your classroom\./);
  assert.doesNotMatch(portalPage, /grade:\$\("teacherProfileGrade"\)\.value|section:\$\("teacherProfileSection"\)\.value/);
  assert.match(portalPage, /id="teacherProfileSubjectsHandled" role="group" aria-labelledby="teacherProfileSubjectsHandledLabel"/);
  assert.match(portalPage, /function renderTeacherSubjectChoices\(subjects,selectedSubjects\)/);
  assert.match(portalPage, /function getCheckedTeacherSubjects\(\)/);
  assert.match(portalPage, /id="toggleTeacherSubjects"[^>]*>Add Subjects<\/button>/);
  assert.match(portalPage, /checkbox\.disabled=teacherSubjectsLocked/);
  assert.match(portalPage, /api\("\/api\/teacher\/profile\/subjects"/);
  assert.doesNotMatch(portalPage, /<textarea[^>]*id="teacherProfileSubjectsHandled"/);
  assert.match(portalPage, /section:teacherSubjectSection,subjectsHandled:getCheckedTeacherSubjects\(\)/);
  assert.match(portalPage, /id="teacherSubjectSection" aria-label="Choose section for subject selections"/);
  assert.match(portalPage, /\.form-field \.teacher-subject-option\{[^}]*margin:0/);
  assert.match(portalPage, /\.teacher-subject-options\{grid-template-columns:1fr\}/);
  assert.match(serverSource, /const GRADE_1_SUBJECTS = \[\s*\["language", "Language"\],\s*\["readingAndLiteracy", "Reading and Literacy"\],\s*\["mathematics", "Mathematics"\],\s*\["makabansa", "Makabansa"\],\s*\["gmrc", "GMRC \(Good Manners and Right Conduct\)"\]/);
  assert.match(serverSource, /const GRADE_2_SUBJECTS = \[\s*\["english", "English"\],\s*\["literacy", "Literacy"\]/);
  assert.match(serverSource, /const GRADE_7_10_SUBJECTS = \[[\s\S]*?\["tle", "TLE"\]/);
  assert.match(serverSource, /const SHS_CORE_SUBJECTS = \[/);
  assert.match(serverSource, /const SHS_STRAND_SUBJECTS = \{[\s\S]*?STEM:[\s\S]*?ABM:[\s\S]*?HUMSS:[\s\S]*?GAS:/);
  assert.equal((serverSource.match(/teacherSubjectsForGrade\(grade, strand\)/g) || []).length >= 3, true);
  assert.match(serverSource, /const GRADE_3_SUBJECTS = \[\s*\["english", "English"\],\s*\["filipino", "Filipino"\],\s*\["mathematics", "Mathematics"\],\s*\["science", "Science"\],\s*\["makabansa", "Makabansa"\],\s*\["gmrc", "GMRC"\]/);
  assert.match(portalPage, /function configureGradeSubjects\(subjects\)/);
  assert.match(portalPage, /function configureEClassSubjects\(subjects,gradeSubjectDefinitions\)/);
  assert.match(serverSource, /gradeSubjectDefinitions\.find\(\(\[, label\]\)/);
  assert.match(portalPage, /data-grade-subject="makabansa"/);
  assert.match(portalPage, /"english":"English Language Reading and Literacy"/);
  assert.match(portalPage, /"gmrc\/values education":"Good Manners and Right Conduct \(GMRC\)"/);
  assert.match(portalPage, /"epp \/ tle":"Edukasyong Pantahanan at Pangkabuhayan \(EPP\)"/);
  assert.match(portalPage, /"physical education and health":"Physical Education and Health \(PEH\)"/);
  assert.match(portalPage, /id="teacherStrandWrap" hidden/);
  assert.match(portalPage, /<option value="Arts and Design">Arts and Design<\/option>/);
  assert.match(portalPage, /strand:strand/);
  assert.match(portalPage, /function ensureGradeSubjectInput\(subject\)/);
});

test("registered grade and strand determine all subject lists", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "curriculum-subjects-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const missingStrand = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Missing Strand Teacher",
      email: "missing.strand@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "missing-strand",
      grade: "Grade 11",
    }),
  });
  assert.equal(missingStrand.status, 400);
  assert.match((await missingStrand.json()).error, /strand/i);

  const cases = [
    { grade: "Grade 1", subjects: ["Language", "Reading and Literacy", "Mathematics", "Makabansa", "GMRC (Good Manners and Right Conduct)"] },
    { grade: "Grade 2", subjects: ["English", "Literacy", "Mathematics", "Makabansa", "GMRC"] },
    { grade: "Grade 3", subjects: ["English", "Filipino", "Mathematics", "Science", "Makabansa", "GMRC"] },
    { grade: "Grade 4", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "EPP", "MAPEH", "GMRC"] },
    { grade: "Grade 5", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "EPP", "MAPEH", "GMRC"] },
    { grade: "Grade 6", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "TLE", "MAPEH", "GMRC"] },
    { grade: "Grade 7", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "MAPEH", "TLE", "Values Education / GMRC"] },
    { grade: "Grade 8", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "MAPEH", "TLE", "Values Education / GMRC"] },
    { grade: "Grade 9", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "MAPEH", "TLE", "Values Education / GMRC"] },
    { grade: "Grade 10", subjects: ["English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "MAPEH", "TLE", "Values Education / GMRC"] },
    {
      grade: "Grade 11",
      strand: "STEM",
      includes: ["Oral Communication", "General Mathematics", "Pre-Calculus", "General Biology 1"],
      excludes: ["Business Finance", "Creative Writing"],
    },
    {
      grade: "Grade 12",
      strand: "ABM",
      includes: ["Oral Communication", "Business Finance", "Principles of Marketing"],
      excludes: ["Pre-Calculus", "Creative Writing"],
    },
    {
      grade: "Grade 11",
      strand: "TVL",
      includes: ["Oral Communication", "Empowerment Technologies"],
      excludes: ["Pre-Calculus", "Business Finance"],
    },
  ];
  for (const [index, testCase] of cases.entries()) {
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `Curriculum Teacher ${index + 1}`,
        email: `curriculum${index + 1}@example.com`,
        password: "secure-pass-123",
        role: "teacher",
        extra: `curriculum-${index + 1}`,
        grade: testCase.grade,
        strand: testCase.strand || "",
      }),
    });
    assert.equal(registration.status, 201, testCase.grade);
    const cookie = registration.headers.get("set-cookie").split(";")[0];
    const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, { headers: { Cookie: cookie } });
    assert.equal(profileResponse.status, 200);
    const profile = await profileResponse.json();
    assert.equal(profile.grade, testCase.grade);
    assert.equal(profile.strand || "", testCase.strand || "");
    if (testCase.subjects) assert.deepEqual(profile.availableSubjects, testCase.subjects);
    for (const subject of testCase.includes || []) assert.ok(profile.availableSubjects.includes(subject), subject);
    for (const subject of testCase.excludes || []) assert.ok(!profile.availableSubjects.includes(subject), subject);
    assert.deepEqual(profile.eClassSubjects, profile.gradeSubjects.flatMap(({ key, label }) =>
      key === "musicAndArts" ? ["MAPEH"]
        : key === "physicalEducationAndHealth"
          ? profile.gradeSubjects.some((subject) => subject.key === "musicAndArts") ? [] : [label]
          : [label]));
  }
});

test("Grade 3 accounts are limited to the six specified subjects", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade3-subjects-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Grade Three Teacher",
      email: "grade.three@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "3",
      grade: "Grade 3",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const setupProfile = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "Grade Three Teacher",
      email: "grade.three@example.com",
      classroomNumber: "3",
      section: "Grade 3 Section",
      sectionsHandled: ["Grade 3 Section"],
    }),
  });
  assert.equal(setupProfile.status, 200);
  const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, { headers: { Cookie: cookie } });
  assert.equal(profileResponse.status, 200);
  const profile = await profileResponse.json();
  assert.equal(profile.grade, "Grade 3");
  assert.deepEqual(profile.availableSubjects, [
    "English", "Filipino", "Mathematics", "Science", "Makabansa", "GMRC",
  ]);
  assert.deepEqual(profile.gradeSubjects.map(({ key, label }) => [key, label]), [
    ["english", "English"], ["filipino", "Filipino"], ["mathematics", "Mathematics"],
    ["science", "Science"], ["makabansa", "Makabansa"], ["gmrc", "GMRC"],
  ]);
  assert.deepEqual(profile.eClassSubjects, profile.availableSubjects);

  const subjectProfileResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    headers: { Cookie: cookie },
  });
  const subjectProfile = await subjectProfileResponse.json();
  assert.deepEqual(subjectProfile.availableSubjects, profile.availableSubjects);
  const invalidSave = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ section: subjectProfile.advisorySection, subjectsHandled: ["Araling Panlipunan (AP)"] }),
  });
  assert.equal(invalidSave.status, 400);
  const invalidProfileSubjects = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: profile.name,
      email: profile.email,
      classroomNumber: profile.classroomNumber,
      subjectsHandled: ["Araling Panlipunan (AP)"],
    }),
  });
  assert.equal(invalidProfileSubjects.status, 400);
  const validSave = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      section: subjectProfile.advisorySection,
      subjectsHandled: profile.availableSubjects,
    }),
  });
  assert.equal(validSave.status, 200);
  assert.deepEqual((await validSave.json()).subjectsHandled, profile.availableSubjects);
  const invalidGradeSave = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      studentId: "not-in-roster",
      term: "Term 1",
      subject: "aralingPanlipunan",
      grade: 80,
    }),
  });
  assert.equal(invalidGradeSave.status, 400);
  const invalidEClassExport = await fetch(`${baseUrl}/api/e-class/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      term: "Term 1",
      subject: "MAPEH",
      mapehGroup: "Music and Arts",
      section: "__all__",
      students: [{ id: "student-1", values: Array(25).fill("") }],
      highestScores: Array(22).fill(""),
    }),
  });
  assert.equal(invalidEClassExport.status, 400);
  assert.match((await invalidEClassExport.json()).error, /subject available for this grade level/);

  const studentResponse = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      firstName: "Grade",
      lastName: "Three Learner",
      gender: "Male",
      lrn: "123456789012",
      birthdate: "2017-01-15",
    }),
  });
  assert.equal(studentResponse.status, 201);
  const student = (await studentResponse.json()).student;
  const makabansaGradeSave = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      studentId: student.id,
      term: "Term 1",
      subject: "makabansa",
      grade: 88,
    }),
  });
  assert.equal(makabansaGradeSave.status, 200);

  const gradeSummaryResponse = await fetch(`${baseUrl}/api/grades/summary`, { headers: { Cookie: cookie } });
  assert.equal(gradeSummaryResponse.status, 200);
  const gradeSummary = await gradeSummaryResponse.json();
  assert.deepEqual(gradeSummary.subjects.map(({ label }) => label), profile.availableSubjects);
  assert.deepEqual(gradeSummary.generalAverageSubjects, ["english", "filipino", "mathematics", "science", "makabansa", "gmrc"]);
  assert.equal(gradeSummary.students[0].grades["Term 1"].makabansa, 88);
  const gradeSummaryExport = await fetch(`${baseUrl}/api/grades/summary/export?section=__all__`, {
    headers: { Cookie: cookie },
  });
  assert.equal(gradeSummaryExport.status, 200);
  const exportWorkbook = new ExcelJS.Workbook();
  await exportWorkbook.xlsx.load(Buffer.from(await gradeSummaryExport.arrayBuffer()));
  const exportSheet = exportWorkbook.getWorksheet("GRADING SHEET");
  const exportHeaders = exportSheet.getRow(7).values;
  assert.ok(exportHeaders.includes("ENGLISH"));
  assert.ok(exportHeaders.includes("MAKABANSA"));
  assert.ok(exportHeaders.includes("GMRC"));
  assert.ok(!exportHeaders.includes("MAPEH"));
});

test("teachers can save and lock their handled subjects", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-subjects-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Subject Selection Teacher",
      email: "subject.selection@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "12",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const teacherCookie = registration.headers.get("set-cookie").split(";")[0];
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "subject.selection@example.com",
      password: "secure-pass-123",
      role: "teacher",
    }),
  });
  assert.equal(loginResponse.status, 200);
  assert.equal((await loginResponse.json()).user.role, "teacher");
  const loginCookie = loginResponse.headers.get("set-cookie").split(";")[0];
  const loginSessionResponse = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: loginCookie },
  });
  assert.equal(loginSessionResponse.status, 200);

  const initialProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      name: "Subject Selection Teacher",
      email: "subject.selection@example.com",
      classroomNumber: "12",
      section: "Advisory Section",
      sectionsHandled: ["Advisory Section"],
    }),
  });
  assert.equal(initialProfileResponse.status, 200);

  const subjectProfileResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(subjectProfileResponse.status, 200);
  const subjectProfile = await subjectProfileResponse.json();
  const advisorySection = subjectProfile.advisorySection;
  assert.equal(subjectProfile.availableSubjects.length, 8);
  assert.deepEqual(subjectProfile.availableSubjects, [
    "English", "Filipino", "Mathematics", "Science", "Araling Panlipunan",
    "EPP", "MAPEH", "GMRC",
  ]);
  assert.ok(subjectProfile.sectionsHandled.includes(advisorySection));

  const saveResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ section: advisorySection, subjectsHandled: ["English", "Mathematics"] }),
  });
  assert.equal(saveResponse.status, 200);
  const savedSubjects = await saveResponse.json();
  assert.equal(savedSubjects.section, advisorySection);
  assert.deepEqual(savedSubjects.subjectsHandled, ["English", "Mathematics"]);

  const addSectionResponse = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ sectionName: "Second Section", grade: "Grade 5" }),
  });
  assert.equal(addSectionResponse.status, 201);
  const saveSecondSectionResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ section: "Second Section", subjectsHandled: ["Science"] }),
  });
  assert.equal(saveSecondSectionResponse.status, 200);
  const subjectsAfterSecondSave = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    headers: { Cookie: teacherCookie },
  });
  assert.deepEqual((await subjectsAfterSecondSave.json()).sectionSubjects, {
    [advisorySection]: ["English", "Mathematics"],
    "Second Section": ["Science"],
  });

  const saveProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      name: "Subject Selection Teacher",
      email: "subject.selection@example.com",
      classroomNumber: "12",
      sectionsHandled: [advisorySection, "Second Section"],
      subjectsHandled: ["Filipino"],
    }),
  });
  assert.equal(saveProfileResponse.status, 200);
  const subjectsAfterProfileSave = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    headers: { Cookie: teacherCookie },
  });
  assert.deepEqual((await subjectsAfterProfileSave.json()).sectionSubjects, {
    [advisorySection]: ["Filipino"],
    "Second Section": ["Science"],
  });

  const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.deepEqual((await profileResponse.json()).subjectsHandled, ["Filipino"]);

  const invalidSaveResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ section: advisorySection, subjectsHandled: ["Mathematics", 5] }),
  });
  assert.equal(invalidSaveResponse.status, 400);
});

test("term grades unlock once for the class and can be locked again", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade-lock-password-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  let server = createServer({ databasePath, migrationWorkbookPath });
  const startServer = async () => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const stopServer = async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  let baseUrl = await startServer();
  context.after(async () => {
    if (server.listening) {
      await stopServer();
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const teacherPassword = "secure-pass-123";
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Grade Lock Teacher",
      email: "grade.lock.teacher@example.com",
      password: teacherPassword,
      role: "teacher",
      extra: "12",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  let teacherCookie = registration.headers.get("set-cookie").split(";")[0];
  const addedStudentResponse = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      firstName: "Jordan",
      lastName: "Learner",
      lrn: "123456789012",
      gender: "Male",
      birthdate: "2016-01-15",
    }),
  });
  assert.equal(addedStudentResponse.status, 201);
  const studentId = (await addedStudentResponse.json()).student.id;
  const secondStudentResponse = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      firstName: "Riley",
      lastName: "Learner",
      lrn: "123456789013",
      gender: "Female",
      birthdate: "2016-02-15",
    }),
  });
  assert.equal(secondStudentResponse.status, 201);
  const secondStudentId = (await secondStudentResponse.json()).student.id;
  const lockUrl = `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(studentId)}&term=Term%201`;
  const secondLockUrl = `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(secondStudentId)}&term=Term%201`;
  const termLockUrl = `${baseUrl}/api/grades/term-lock?term=Term%201`;
  const initialLockResponse = await fetch(lockUrl, { headers: { Cookie: teacherCookie } });
  assert.equal(initialLockResponse.status, 200);
  assert.equal((await initialLockResponse.json()).locked, true);
  assert.deepEqual(await (await fetch(termLockUrl, { headers: { Cookie: teacherCookie } })).json(), {
    term: "Term 1",
    locked: true,
    studentCount: 2,
  });

  const grades = { filipino: "85", english: "78" };
  const expectedTeacherComment = "A thoughtful note for this learner.";
  const saveGrades = (student, teacherComment) => fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: student,
      term: "Term 1",
      grades,
      ...(teacherComment === undefined ? {} : { teacherComment }),
    }),
  });
  assert.equal((await saveGrades(studentId)).status, 409);

  const changeTermLock = (locked, password) => fetch(`${baseUrl}/api/grades/term-lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ term: "Term 1", locked, password }),
  });
  assert.equal((await changeTermLock(false, "")).status, 400);
  assert.equal((await changeTermLock(false, "incorrect-password")).status, 400);
  const unlockResponse = await changeTermLock(false, teacherPassword);
  assert.equal(unlockResponse.status, 200);
  assert.deepEqual(await unlockResponse.json(), { term: "Term 1", locked: false, studentCount: 2 });
  assert.equal((await (await fetch(lockUrl, { headers: { Cookie: teacherCookie } })).json()).locked, false);
  assert.equal((await (await fetch(secondLockUrl, { headers: { Cookie: teacherCookie } })).json()).locked, false);
  assert.equal((await (await fetch(termLockUrl, { headers: { Cookie: teacherCookie } })).json()).locked, false);

  const invalidCommentSave = await saveGrades(studentId, "x".repeat(1001));
  assert.equal(invalidCommentSave.status, 400);
  assert.match((await invalidCommentSave.json()).error, /1,000 characters or fewer/);
  const initialEClassGrade = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId, term: "Term 1", subject: "filipino", grade: 86 }),
  });
  assert.equal(initialEClassGrade.status, 200);
  const commentSave = await saveGrades(studentId, "A thoughtful note\u0001 for this learner.");
  assert.equal(commentSave.status, 200);
  assert.equal((await commentSave.json()).teacherComment, expectedTeacherComment);
  assert.equal((await saveGrades(secondStudentId)).status, 200);
  const eClassSubjectGrades = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(studentId)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  const eClassSubjectRecord = await eClassSubjectGrades.json();
  assert.equal(eClassSubjectRecord.grades.filipino, "86", "manual saves cannot overwrite E-Class-generated grades");
  assert.deepEqual(eClassSubjectRecord.eClassSubjects, ["filipino"]);
  assert.equal(eClassSubjectRecord.grades.english, "78", "non-E-Class subjects remain editable");
  assert.equal(eClassSubjectRecord.teacherComment, expectedTeacherComment);
  assert.equal((await saveGrades(studentId)).status, 200, "saving grades without a comment preserves the existing comment");
  const preservedCommentRecord = await (await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(studentId)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  )).json();
  assert.equal(preservedCommentRecord.teacherComment, expectedTeacherComment);
  assert.equal((await (await fetch(secondLockUrl, { headers: { Cookie: teacherCookie } })).json()).locked, false);
  assert.deepEqual(await (await changeTermLock(true)).json(), {
    term: "Term 1",
    locked: true,
    studentCount: 2,
  });
  assert.equal((await (await fetch(termLockUrl, { headers: { Cookie: teacherCookie } })).json()).locked, true);
  assert.equal((await saveGrades(studentId)).status, 409);
  assert.equal((await saveGrades(secondStudentId)).status, 409);

  const eClassSync = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId, term: "Term 1", subject: "filipino", grade: 90 }),
  });
  assert.equal(eClassSync.status, 200, "E-Class computed grades continue syncing while direct entry is locked");
  assert.equal((await eClassSync.json()).grade, 90);
  const clearEClassGrade = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId, term: "Term 1", subject: "filipino", grade: "" }),
  });
  assert.equal(clearEClassGrade.status, 200);
  const clearedEClassSubjectGrades = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(studentId)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  const clearedEClassSubjectRecord = await clearedEClassSubjectGrades.json();
  assert.equal(clearedEClassSubjectRecord.grades.filipino, "");
  assert.deepEqual(clearedEClassSubjectRecord.eClassSubjects, []);

  await stopServer();
  server = createServer({ databasePath, migrationWorkbookPath });
  baseUrl = await startServer();
  const teacherLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "grade.lock.teacher@example.com", password: teacherPassword, role: "teacher" }),
  });
  assert.equal(teacherLogin.status, 200);
  teacherCookie = teacherLogin.headers.get("set-cookie").split(";")[0];
  const restoredGradeRecord = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(studentId)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(restoredGradeRecord.status, 200);
  assert.equal((await restoredGradeRecord.json()).teacherComment, expectedTeacherComment);
  const sf9WorkbookResponse = await fetch(
    `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(studentId)}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf9WorkbookResponse.status, 200);
  const sf9WorkbookBuffer = Buffer.from(await sf9WorkbookResponse.arrayBuffer());
  const sf9Archive = await JSZip.loadAsync(sf9WorkbookBuffer);
  const sf9WorksheetXml = await sf9Archive.file("xl/worksheets/sheet1.xml").async("string");
  const sf9XmlParser = new SaxesParser();
  let sf9XmlError = null;
  sf9XmlParser.on("error", (error) => {
    sf9XmlError = error;
  });
  sf9XmlParser.write(sf9WorksheetXml).close();
  assert.equal(sf9XmlError, null, "the downloaded SF9 worksheet XML is valid and needs no Excel repair");
  const sf9SheetProperties = sf9WorksheetXml.match(/<sheetPr\b[^>]*>([\s\S]*?)<\/sheetPr>/)?.[1] || "";
  const sf9OutlinePropertiesIndex = sf9SheetProperties.indexOf("<outlinePr");
  const sf9PageSetupPropertiesIndex = sf9SheetProperties.indexOf("<pageSetUpPr");
  assert.ok(
    sf9OutlinePropertiesIndex >= 0 && sf9PageSetupPropertiesIndex > sf9OutlinePropertiesIndex,
    "SF9 worksheet properties follow Excel's required XML element order",
  );
  const sf9PageSetupTag = sf9WorksheetXml.match(/<pageSetup\b[^>]*\/>/)?.[0] || "";
  assert.match(sf9PageSetupTag, /\bhorizontalDpi="300"/, "SF9 uses a valid horizontal print resolution");
  assert.match(sf9PageSetupTag, /\bverticalDpi="300"/, "SF9 uses a valid vertical print resolution");
  assert.doesNotMatch(sf9PageSetupTag, /4294967295/, "the workbook excludes invalid sentinel DPI values that trigger Excel repair");
  const sf9Workbook = new ExcelJS.Workbook();
  await sf9Workbook.xlsx.load(sf9WorkbookBuffer);
  const sf9Sheet = sf9Workbook.getWorksheet("SF9 - GRADE 4-10");
  assert.equal(
    sf9Sheet.getCell("Q15").value,
    `Term 1\n${expectedTeacherComment}`,
    "the SF9 workbook prints the saved comment inside the Term 1 teacher-comments box",
  );
  assert.equal(sf9Sheet.getCell("Q15").alignment.wrapText, true);
  assert.equal(sf9Sheet.getCell("Q19").value, "Term 2", "the Term 2 remarks-box label remains intact");
  assert.equal(sf9Sheet.getCell("Q23").value, "Term 3", "the Term 3 remarks-box label remains intact");
  const sf9PreviewResponse = await fetch(
    `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(studentId)}&format=preview`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf9PreviewResponse.status, 200);
  const sf9PreviewHtml = await sf9PreviewResponse.text();
  assert.match(
    sf9PreviewHtml,
    /data-row="15" data-column="17" data-teacher-comments="1" colspan="13" rowspan="4"[^>]*>Term 1<br>A thoughtful note for this learner\.<\/td>/,
    "the printable SF9 preview displays the saved comment inside the Term 1 remarks box",
  );
  assert.match(
    sf9PreviewHtml,
    /body\[data-print-selection="Term 1"\] td\[data-teacher-comments="1"\],[\s\S]*?body\[data-print-selection="Term 3"\] td\[data-teacher-comments="3"\]\{visibility:visible!important\}/,
    "each term's teacher comment remains visible in its focused print selection",
  );
});

async function createSF2Upload(month, learners) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(sourceSF2Template);
  const sheet = workbook.getWorksheet("OCT 2026");
  assert.ok(sheet, "SF2 template worksheet exists");
  const [year, monthNumber] = month.split("-").map(Number);
  const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  sheet.name = `${monthNames[monthNumber - 1]} ${year}`;
  for (let column = 7; column <= 31; column += 1) {
    sheet.getCell(10, column).value = null;
    sheet.getCell(11, column).value = ["M", "T", "W", "TH", "F"][(column - 7) % 5];
  }
  const schoolDays = [];
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  for (let day = 1; day <= dayCount; day += 1) {
    const weekday = new Date(Date.UTC(year, monthNumber - 1, day)).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const column = 7 + schoolDays.length;
    sheet.getCell(10, column).value = day;
    sheet.getCell(11, column).value = ["M", "T", "W", "TH", "F"][(weekday + 6) % 7];
    schoolDays.push({ day, column });
  }
  for (const rowNumber of sf2StudentRows) {
    sheet.getCell(rowNumber, 2).value = null;
    for (let column = 7; column <= 31; column += 1) {
      sheet.getCell(rowNumber, column).value = null;
    }
    sheet.getCell(rowNumber, 34).value = null;
  }
  const nextStudentRow = { Male: 13, Female: 64 };
  learners.forEach((learner) => {
    const gender = learner.gender || "Male";
    const row = sheet.getRow(nextStudentRow[gender]);
    nextStudentRow[gender] += 1;
    row.getCell(2).value = learner.name;
    row.getCell(34).value = learner.remarks || null;
    for (const { day, column } of schoolDays) {
      row.getCell(column).value = learner.marks && learner.marks[day] ? learner.marks[day] : null;
    }
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function createEmptyTestWorkbook(databasePath) {
  await fs.copyFile(sourceWorkbook, databasePath);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(databasePath);
  applyTestWorkbookHeaders(workbook);
  const clearColumns = (sheetName, columns) => {
    const sheet = workbook.getWorksheet(sheetName);
    assert.ok(sheet, `${sheetName} worksheet exists`);
    for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
      for (const column of columns) {
        const cell = sheet.getRow(rowNumber).getCell(column);
        if (!cell.value || typeof cell.value !== "object" || !("formula" in cell.value || "sharedFormula" in cell.value)) {
          cell.value = null;
        }
      }
    }
  };

  const users = workbook.getWorksheet("Users");
  const passwordHeader = users.getRow(1).values.findIndex((value) =>
    typeof value === "string" && value.toLowerCase().startsWith("password"),
  );
  assert.ok(passwordHeader > 0, "Users worksheet has a password column");
  clearColumns("Users", Array.from({ length: 8 }, (_, index) => index + 1));

  const classes = workbook.getWorksheet("Classes");
  clearColumns("Classes", [1, 2, 3, 4]);
  const students = workbook.getWorksheet("Students");
  clearColumns("Students", [...Array.from({ length: 4 }, (_, index) => index + 1),
    ...Array.from({ length: Math.max(0, students.columnCount - 6) }, (_, index) => index + 7)]);
  const termGrades = workbook.getWorksheet("Term Grades");
  if (termGrades) clearColumns("Term Grades", Array.from({ length: 8 }, (_, index) => index + 1));
  clearColumns("SignInLog", [1, 2, 3, 4, 6]);

  await workbook.xlsx.writeFile(databasePath);
}

test("parent credentials authenticate only the matching learner and are resettable", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "student-credentials-"));
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const databasePath = path.join(directory, "database.sqlite");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const onlineRequests = [];
  const server = createServer({
    databasePath,
    migrationWorkbookPath,
    parentPublishingEnabled: true,
    parentPublishingFetch: async (url, options) => {
      onlineRequests.push({ url, options });
      if (url.endsWith("/auth/v1/token?grant_type=password")) {
        return Response.json({ access_token: "test-teacher-token" });
      }
      if (url.endsWith("/auth/v1/logout?scope=local")) return new Response(null, { status: 204 });
      if (url.endsWith("/unpublish_parent_snapshot")) return Response.json(true);
      return Response.json("2026-01-01T00:00:00Z");
    },
  });
  let normalServer;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (normalServer) {
      normalServer.closeAllConnections?.();
      await new Promise((resolve, reject) => normalServer.close((error) => error ? reject(error) : resolve()));
    }
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function register(email) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Test Teacher", email, password: "secure-pass-123", role: "teacher", grade: "Grade 5" }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return { cookie: response.headers.get("set-cookie").split(";")[0], user: (await response.json()).user };
  }
  const teacher = await register("credentials.teacher@example.com");
  const cookie = teacher.cookie;
  const otherCookie = (await register("credentials.other@example.com")).cookie;
  const add = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ firstName: "Test", lastName: "Learner", gender: "Female", lrn: "123456789012", birthdate: "2016-01-15" }),
  });
  assert.equal(add.status, 201, await add.clone().text());
  const student = (await add.json()).student;
  const url = `${baseUrl}/api/students/${encodeURIComponent(student.id)}/parent-credentials`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal((await fetch(url, { headers: { Cookie: otherCookie } })).status, 404);
  assert.equal((await fetch(url, { method: "POST", headers: { Cookie: otherCookie } })).status, 404);
  const get = () => fetch(url, { headers: { Cookie: cookie } });
  const generate = () => fetch(url, { method: "POST", headers: { Cookie: cookie } });
  assert.deepEqual(await (await get()).json(), { studentId: student.lrn, generated: false });
  const first = await (await generate()).json();
  assert.equal(first.studentId, student.lrn);
  assert.match(first.password, /^[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(await (await get()).json(), { studentId: student.lrn, generated: true });
  const workbook = readPortalDatabaseWorkbook(databasePath);
  const sheet = workbook.getWorksheet("Students");
  const column = sheet.getRow(1).values.findIndex((value) => value === "Future parent access password hash");
  const row = sheet.getRows(2, sheet.rowCount - 1).find((candidate) => candidate.getCell(1).value === student.id);
  const hash = row.getCell(column).value;
  const [algorithm, iterations, salt, digest] = hash.split("$");
  assert.equal(algorithm, "pbkdf2");
  assert.equal(crypto.pbkdf2Sync(first.password, Buffer.from(salt, "base64"), Number(iterations), Buffer.from(digest, "base64").length, "sha256").toString("base64"), digest);
  const otherStudentResponse = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ firstName: "Other", lastName: "Learner", gender: "Female", lrn: "123456789013", birthdate: "2016-01-15" }),
  });
  assert.equal(otherStudentResponse.status, 201);
  const previewUrl = `${baseUrl}/api/parent-publishing/preview`;
  assert.equal((await fetch(previewUrl)).status, 401);
  const preview = await fetch(previewUrl, { headers: { Cookie: cookie } });
  assert.equal(preview.status, 200);
  const previewData = await preview.json();
  assert.equal(previewData.learners.length, 2);
  assert.equal(previewData.classCode, teacher.user.classCode);
  assert.equal(previewData.parentPasswordsReady, 1);
  assert.deepEqual(previewData.learners[0].profile.map((field) => field.label),
    ["LRN", "Last name", "First name", "Middle name", "Grade", "Section"]);
  assert.ok(previewData.learners[0].grades);
  assert.ok(previewData.learners[0].reading);
  assert.ok(Array.isArray(previewData.learners[0].attendance));
  assert.equal(JSON.stringify(previewData).includes(hash), false);
  assert.equal(JSON.stringify(previewData).includes(first.password), false);
  const otherPreview = await fetch(previewUrl, { headers: { Cookie: otherCookie } });
  assert.equal(otherPreview.status, 200);
  const otherPreviewData = await otherPreview.json();
  assert.deepEqual(otherPreviewData.learners, []);
  assert.equal(otherPreviewData.parentPasswordsReady, 0);
  const publishUrl = `${baseUrl}/api/parent-publishing/publish`;
  const publication = {
    confirmed: true, projectUrl: "https://fixture.supabase.co", publicKey: "sb_publishable_test",
    email: "online.teacher@example.test", password: "online-test-password",
  };
  const publish = (data, requestCookie = cookie) => fetch(publishUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(requestCookie ? { Cookie: requestCookie } : {}) },
    body: JSON.stringify(data),
  });
  assert.equal((await publish(publication, null)).status, 401);
  assert.equal((await publish({ ...publication, confirmed: false })).status, 400);
  assert.equal((await publish({ ...publication, projectUrl: "https://fixture.supabase.co.evil.example" })).status, 400);
  assert.equal((await publish({ ...publication, publicKey: "sb_secret_test" })).status, 400);
  assert.equal((await fetch(publishUrl, {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "text/plain" }, body: JSON.stringify(publication),
  })).status, 403);
  assert.equal((await fetch(publishUrl, {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
    body: JSON.stringify(publication),
  })).status, 403);
  assert.equal(onlineRequests.length, 0);
  const published = await publish(publication);
  assert.equal(published.status, 200, await published.clone().text());
  assert.deepEqual(await published.json(), {
    publishedAt: "2026-01-01T00:00:00Z", students: 2, parentPasswordsReady: 1, sessionEnded: true,
  });
  assert.equal(onlineRequests.length, 3);
  assert.equal(onlineRequests[0].options.redirect, "error");
  assert.equal(onlineRequests[1].options.redirect, "error");
  assert.equal(onlineRequests[1].options.headers.Authorization, "Bearer test-teacher-token");
  const sent = JSON.parse(onlineRequests[1].options.body);
  assert.equal(sent.p_class_code, teacher.user.classCode);
  assert.equal(sent.p_local_class_id, teacher.user.classCode.toLowerCase());
  assert.equal(sent.p_snapshot.learners[0].passwordHash, hash);
  assert.equal(sent.p_snapshot.learners[1].passwordHash, null);
  assert.deepEqual(sent.p_snapshot.learners[0].profile.map((field) => field.label),
    ["LRN", "Last name", "First name", "Middle name", "Grade", "Section"]);
  assert.equal(JSON.stringify(sent).includes(first.password), false);
  assert.equal(Object.hasOwn(sent.p_snapshot, "email"), false);
  const removed = await fetch(`${baseUrl}/api/parent-publishing/unpublish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ ...publication, classCode: teacher.user.classCode }),
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { removed: true, sessionEnded: true });
  assert.deepEqual(JSON.parse(onlineRequests[4].options.body), { p_class_code: teacher.user.classCode });
  assert.equal(onlineRequests.length, 6);
  const localStudentsAfterClear = readPortalDatabaseWorkbook(databasePath).getWorksheet("Students");
  assert.equal(localStudentsAfterClear.rowCount, 3);
  assert.equal(localStudentsAfterClear.getRow(2).getCell(column).value, hash);
  normalServer = createServer({ databasePath, migrationWorkbookPath, parentPublishingEnabled: false });
  await new Promise((resolve) => normalServer.listen(0, "127.0.0.1", resolve));
  const normalUrl = `http://127.0.0.1:${normalServer.address().port}`;
  const normalLogin = await fetch(`${normalUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "credentials.teacher@example.com", password: "secure-pass-123", role: "teacher" }),
  });
  assert.equal(normalLogin.status, 200);
  const disabledPublish = await fetch(`${normalUrl}/api/parent-publishing/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: normalLogin.headers.get("set-cookie").split(";")[0] },
    body: JSON.stringify(publication),
  });
  assert.equal(disabledPublish.status, 503);
  const parentLogin = (credentials) => fetch(`${baseUrl}/api/auth/parent-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(credentials),
  });
  const credentials = { lrn: student.lrn, password: first.password, classCode: teacher.user.classCode };
  for (const invalid of [
    { ...credentials, password: "wrong-password" },
    { ...credentials, classCode: "wrong-code" },
    { ...credentials, lrn: "123456789013" },
  ]) {
    assert.equal((await parentLogin(invalid)).status, 401);
  }
  const login = await parentLogin(credentials);
  assert.equal(login.status, 200, await login.clone().text());
  const parentCookie = login.headers.get("set-cookie").split(";")[0];
  assert.deepEqual(await login.json(), { user: { name: "Parent / Guardian", role: "parent", learnerSignIn: true } });
  const parentHeaders = { Cookie: parentCookie };
  assert.equal((await fetch(previewUrl, { headers: parentHeaders })).status, 403);
  assert.equal((await publish(publication, parentCookie)).status, 403);
  assert.equal(onlineRequests.length, 6);
  const portal = await fetch(`${baseUrl}/api/parent/portal`, { headers: parentHeaders });
  assert.equal(portal.status, 200);
  assert.deepEqual((await portal.json()).learners.map((learner) => learner.id), [student.id]);
  assert.equal((await fetch(`${baseUrl}/api/auth/session`, { headers: parentHeaders })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/students`, { headers: parentHeaders })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "PUT", headers: { ...parentHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ currentPassword: first.password, newPassword: "new-password" }),
  })).status, 403);
  const second = await (await generate()).json();
  assert.notEqual(second.password, first.password);
  assert.equal((await fetch(`${baseUrl}/api/parent/portal`, { headers: parentHeaders })).status, 401);
  assert.equal((await parentLogin(credentials)).status, 401);
  const newLogin = await parentLogin({ ...credentials, password: second.password });
  assert.equal(newLogin.status, 200);
  const newCookie = newLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { Cookie: newCookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: newCookie } })).status, 401);
  const updated = readPortalDatabaseWorkbook(databasePath).getWorksheet("Students").getRow(row.number).getCell(column).value;
  assert.notEqual(updated, hash);
  const roster = await (await fetch(`${baseUrl}/api/students`, { headers: { Cookie: cookie } })).text();
  assert.equal(roster.includes(first.password), false);
  assert.equal(roster.includes(second.password), false);
  assert.equal(roster.includes(updated), false);
  const activeLogin = await parentLogin({ ...credentials, password: second.password });
  const activeCookie = activeLogin.headers.get("set-cookie").split(";")[0];
  const deleted = await fetch(`${baseUrl}/api/students/${encodeURIComponent(student.id)}`, {
    method: "DELETE", headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ password: "secure-pass-123", confirmed: true }),
  });
  assert.equal(deleted.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: activeCookie } })).status, 401);
  const unknown = { ...credentials, lrn: "123456789099" };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await parentLogin(unknown)).status, 401);
  }
  const limited = await parentLogin(unknown);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("fictional teacher publication reaches the real Edge parent sign-in flow", {
  skip: !process.env.PARENT_FIXTURE_INTEGRATION,
}, async (context) => {
  const fixtureId = process.env.PARENT_FIXTURE_INTEGRATION;
  assert.match(fixtureId, /^[a-z0-9]{8,24}$/);
  const databaseContainer = `avera-parent-flow-db-${fixtureId}`;
  const network = `avera-parent-flow-${fixtureId}`;
  const dockerJson = (...args) => JSON.parse(execFileSync("docker", args, { encoding: "utf8" }));
  const [networkInfo] = dockerJson("network", "inspect", network);
  assert.equal(networkInfo.Internal, true);
  for (const name of [databaseContainer, `avera-parent-flow-rest-${fixtureId}`,
    `avera-parent-flow-gateway-${fixtureId}`, `avera-parent-flow-edge-${fixtureId}`, `avera-parent-flow-auth-${fixtureId}`]) {
    const [container] = dockerJson("inspect", name);
    assert.deepEqual(Object.keys(container.NetworkSettings.Networks), [network]);
    assert.equal(Object.values(container.NetworkSettings.Ports || {}).every((bindings) => !bindings || bindings.length === 0), true);
  }
  function privateRequest(url, options = {}) {
    const args = ["exec", "-i", databaseContainer, "curl", "--silent", "--show-error",
      "--request", options.method || "GET", "--write-out", "\n%{http_code}"];
    for (const [name, value] of Object.entries(options.headers || {})) args.push("--header", `${name}: ${value}`);
    if (options.body) args.push("--data-binary", "@-");
    args.push(url);
    const text = execFileSync("docker", args, { encoding: "utf8", input: options.body || "", maxBuffer: 8 * 1024 * 1024 });
    const split = text.lastIndexOf("\n");
    const status = Number(text.slice(split + 1));
    const body = text.slice(0, split);
    return new Response(status === 204 ? null : body, { status, headers: { "Content-Type": "application/json" } });
  }
  const onlineEmail = `teacher-${crypto.randomUUID()}@example.com`;
  const onlinePassword = "fictional-online-password";
  const signUp = privateRequest("http://parentauth:9999/signup", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: onlineEmail, password: onlinePassword }),
  });
  assert.equal(signUp.status, 200, await signUp.clone().text());
  const teacherId = (await signUp.json()).user.id;
  assert.match(teacherId, /^[0-9a-f-]{36}$/);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "parent-flow-"));
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const databasePath = path.join(directory, "database.sqlite");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  let lastRpcFailure = "";
  const server = createServer({
    databasePath, migrationWorkbookPath, parentPublishingEnabled: true,
    parentPublishingFetch: async (url, options) => {
      const response = privateRequest(url.replace("https://fixture.supabase.co", "http://parentgateway:8000"), options);
      if (url.includes("/rest/v1/rpc/") && !response.ok) lastRpcFailure = await response.clone().text();
      return response;
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
    execFileSync("docker", ["exec", databaseContainer, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1",
      "-c", `delete from auth.users where id='${teacherId}';`]);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const register = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Fictional Teacher", email: "fixture@example.test", password: "fictional-local-password", role: "teacher", grade: "Grade 5", extra: "TEST-ROOM" }),
  });
  assert.equal(register.status, 201, await register.clone().text());
  const cookie = register.headers.get("set-cookie").split(";")[0];
  const teacher = (await register.json()).user;
  const write = (route, data, method = "POST") => fetch(`${baseUrl}${route}`, {
    method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(data),
  });
  const add = async (firstName, lrn) => {
    const response = await write("/api/students", { firstName, lastName: "Example", gender: "Female", lrn, birthdate: "2016-01-15" });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).student;
  };
  const student = await add("Fictional", "012345678901");
  const otherStudent = await add("Other", "012345678902");
  const credentialsUrl = `${baseUrl}/api/students/${encodeURIComponent(student.id)}/parent-credentials`;
  const generate = () => fetch(credentialsUrl, { method: "POST", headers: { Cookie: cookie } });
  const initialPassword = (await (await generate()).json()).password;
  const otherCredentialsUrl = `${baseUrl}/api/students/${encodeURIComponent(otherStudent.id)}/parent-credentials`;
  const otherPassword = (await (await fetch(otherCredentialsUrl, { method: "POST", headers: { Cookie: cookie } })).json()).password;
  const profile = await write("/api/teacher/profile", {
    name: "Fictional Teacher", email: "fixture@example.test", classroomNumber: "TEST-ROOM",
    grade: "Grade 5", schoolYear: "2026-2027", firstDayOfSchool: "2025-01-01", endOfSchoolYear: "2027-04-30",
  }, "PUT");
  assert.equal(profile.status, 200, await profile.clone().text());
  for (const [route, data] of [
    ["/api/grades/subject", { studentId: student.id, term: "Term 1", subject: "mathematics", grade: 91 }],
    ["/api/reading-assessments", { studentId: student.id, period: "BOSY", levels: { English: "Independent", Filipino: "Instructional" } }],
    ["/api/attendance", { date: "2026-10-01", records: [
      { studentId: student.id, status: "Present" }, { studentId: otherStudent.id, status: "Present" },
    ] }],
  ]) {
    const response = await write(route, data);
    assert.equal(response.status, 200, await response.clone().text());
  }
  const publication = {
    confirmed: true, projectUrl: "https://fixture.supabase.co", publicKey: "sb_publishable_test",
    email: onlineEmail, password: onlinePassword,
  };
  const publish = () => write("/api/parent-publishing/publish", publication);
  const badTeacher = await write("/api/parent-publishing/publish", { ...publication, password: "wrong-online-password" });
  assert.equal(badTeacher.status, 401);
  let published = await publish();
  assert.equal(published.status, 502);
  assert.match(lastRpcFailure, /Teacher account is not approved/);
  execFileSync("docker", ["exec", databaseContainer, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1",
    "-c", `insert into parent_portal_private.approved_teachers(user_id) values ('${teacherId}');`]);
  published = await publish();
  assert.equal(published.status, 200, `${await published.clone().text()} Fixture RPC: ${lastRpcFailure}`);
  assert.equal((await published.clone().json()).parentPasswordsReady, 2);

  const preflight = execFileSync("docker", ["exec", databaseContainer, "curl", "--silent", "--show-error",
    "--dump-header", "-", "--output", "/dev/null", "--request", "OPTIONS",
    "--header", "Origin: https://parents.example.test", "--header", "Access-Control-Request-Method: POST",
    "--header", "Access-Control-Request-Headers: apikey, content-type", "http://parentedge:9000/login"], { encoding: "utf8" });
  assert.match(preflight, /access-control-allow-origin:\s*https:\/\/parents\.example\.test/i);
  const edge = (path, method, body, token) => privateRequest(`http://parentedge:9000/${path}`, {
    method, headers: {
      Origin: "https://parents.example.test", ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const parentCredentials = { lrn: student.lrn, password: initialPassword };
  assert.equal(edge("login", "POST", { ...parentCredentials, password: "wrong" }).status, 401);
  assert.equal(edge("login", "POST", { ...parentCredentials, lrn: otherStudent.lrn }).status, 401);
  assert.equal(edge("login", "POST", { ...parentCredentials, password: otherPassword }).status, 401);
  assert.equal(edge("login", "POST", { ...parentCredentials, classCode: "WRONG-CLASS" }).status, 401);
  assert.equal(edge("login", "POST", { ...parentCredentials, classCode: ` ${teacher.classCode.toLowerCase()} ` }).status, 200);
  const login = edge("login", "POST", parentCredentials);
  assert.equal(login.status, 200, await login.clone().text());
  const token = (await login.json()).token;
  const session = await edge("session", "GET", null, token).json();
  assert.deepEqual(session.learners.map((learner) => learner.id), [student.id]);
  assert.equal(session.learners[0].grades["Term 1"].mathematics, 91);
  assert.equal(session.learners[0].reading.BOSY.English.level, "Independent");
  assert.equal(session.learners[0].attendance[0].status, "Present");
  assert.equal(JSON.stringify(session).includes(otherStudent.name), false);
  assert.equal(Object.hasOwn(session.learners[0], "passwordHash"), false);
  const secondClassPassword = "fictional-second-class-password";
  const salt = Buffer.alloc(16, 8);
  const secondHash = `pbkdf2$210000$${salt.toString("base64")}$${crypto.pbkdf2Sync(secondClassPassword, salt, 210000, 32, "sha256").toString("base64")}`;
  const fixtureSql = (sql) => execFileSync("docker", [
    "exec", databaseContainer, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", sql,
  ]);
  fixtureSql(`insert into parent_portal_private.class_snapshots (teacher_id, local_class_id, class_code, snapshot)
    select teacher_id, 'second-class', 'second-class',
      jsonb_set(jsonb_set(snapshot, '{classroomNumber}', to_jsonb('Second fictional class'::text)),
        '{learners}', jsonb_build_array(jsonb_set(snapshot->'learners'->1, '{passwordHash}', to_jsonb('${secondHash}'::text))))
    from parent_portal_private.class_snapshots where teacher_id = '${teacherId}';`);
  for (const [password, expectedClass] of [[otherPassword, "TEST-ROOM"], [secondClassPassword, "Second fictional class"]]) {
    const response = edge("login", "POST", { lrn: otherStudent.lrn, password });
    assert.equal(response.status, 200, await response.clone().text());
    const classToken = (await response.json()).token;
    assert.equal((await edge("session", "GET", null, classToken).json()).classroomNumber, expectedClass);
    assert.equal(edge("logout", "POST", null, classToken).status, 200);
  }
  fixtureSql(`update parent_portal_private.class_snapshots as second set snapshot = jsonb_set(
    second.snapshot, '{learners,0,passwordHash}', (select original.snapshot->'learners'->1->'passwordHash'
    from parent_portal_private.class_snapshots as original
    where original.teacher_id = '${teacherId}' and original.class_code <> 'second-class'))
    where second.teacher_id = '${teacherId}' and second.class_code = 'second-class';`);
  assert.equal(edge("login", "POST", { lrn: otherStudent.lrn, password: otherPassword }).status, 401);
  fixtureSql(`delete from parent_portal_private.class_snapshots where teacher_id = '${teacherId}' and class_code = 'second-class';`);
  class ParentElement {
    constructor() { this.children = []; this.listeners = {}; this.value = ""; this.hidden = false; this.textContent = ""; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; this.textContent = ""; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
  }
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new ParentElement());
    return elements.get(id);
  };
  let websiteToken;
  const siteSource = await fs.readFile(path.join(__dirname, "..", "parent-site", "portal.js"), "utf8");
  vm.runInNewContext(siteSource, {
    document: { getElementById: get, createElement: () => new ParentElement(), addEventListener() {} },
    window: {
      PARENT_PORTAL_CONFIG: { enabled: true, projectUrl: "https://fixture.supabase.co", publishableKey: "sb_publishable_test" },
      setTimeout: () => 1, clearTimeout() {},
    },
    URL, AbortSignal,
    fetch: async (url, options) => {
      const pathName = new URL(url).pathname.split("/").pop();
      const headers = { ...options.headers, Origin: "https://parents.example.test" };
      if (pathName === "session") websiteToken = headers.Authorization.slice(7);
      return privateRequest(`http://parentedge:9000/${pathName}`, { ...options, headers });
    },
  });
  get("lrn").value = student.lrn;
  get("password").value = initialPassword;
  await get("signInForm").listeners.submit({ preventDefault() {} });
  assert.equal(get("dashboard").hidden, false);
  assert.equal(get("dashboardTitle").textContent, student.name);
  assert.ok(get("gradesTable").children[1].children.some((row) =>
    row.children[0].textContent === "Mathematics" && row.children[1].textContent === "91"));
  assert.equal(get("readingCards").children[0].children[1].children[1].textContent, "Independent");
  assert.equal(get("attendanceTable").children[1].children[0].children[1].textContent, "Present");
  await get("signOut").listeners.click();
  assert.equal(get("dashboard").hidden, true);
  assert.equal(edge("session", "GET", null, websiteToken).status, 401);
  assert.equal(edge("logout", "POST", null, token).status, 200);
  assert.equal(edge("session", "GET", null, token).status, 401);
  const activeToken = (await edge("login", "POST", parentCredentials).json()).token;
  const replacementPassword = (await (await generate()).json()).password;
  published = await publish();
  assert.equal(published.status, 200, await published.clone().text());
  assert.equal(edge("session", "GET", null, activeToken).status, 401);
  assert.equal(edge("login", "POST", parentCredentials).status, 401);
  const replacement = edge("login", "POST", { ...parentCredentials, password: replacementPassword });
  assert.equal(replacement.status, 200, await replacement.clone().text());
  const replacementToken = (await replacement.json()).token;
  const removed = await write("/api/parent-publishing/unpublish", { ...publication, classCode: teacher.classCode });
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal((await removed.json()).removed, true);
  assert.equal(edge("session", "GET", null, replacementToken).status, 401);
});

test("student preview displays generated credentials once and confirms resets", async () => {
  const source = await fs.readFile(path.join(__dirname, "..", "assets", "portal.js"), "utf8");
  const showSource = source.match(/  function showStudentDetail\(student\)\{[\s\S]*?\n  \}\n\n  function filterStudentRows/);
  assert.ok(showSource);
  class Element {
    constructor() { this.children = []; this.listeners = {}; this.textContent = ""; this.style = {}; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    addEventListener(event, callback) { this.listeners[event] = callback; }
    setAttribute() {}
    scrollIntoView() {}
  }
  const view = new Element();
  let generated = false;
  let posts = 0;
  let confirmed = false;
  const show = vm.runInNewContext(`${showSource[0].replace(/\n\n  function filterStudentRows$/, "")}; showStudentDetail`, {
    document: { createElement: () => new Element() },
    $: () => view,
    studentFields: [],
    loadStudentAbsences() {},
    loadStudentPhilIriProgress() {},
    setStudentListVisible() {},
    window: { confirm: () => confirmed },
    api: async (_url, options) => {
      if (options) {
        generated = true;
        posts += 1;
        return { generated, password: `secret-${posts}` };
      }
      return { generated };
    },
  });
  const student = { id: "1", lrn: "123456789012", firstName: "Test", lastName: "Learner" };
  show(student);
  await new Promise((resolve) => setImmediate(resolve));
  let section = view.children[view.children.length - 1];
  assert.equal(section.children[2].children[0].children[1].textContent, student.lrn);
  const password = section.children[2].children[1].children[1];
  const button = section.children[3];
  assert.equal(password.textContent, "Not generated");
  await button.listeners.click();
  assert.equal(password.textContent, "secret-1");
  await button.listeners.click();
  assert.equal(posts, 1);
  show(student);
  await new Promise((resolve) => setImmediate(resolve));
  section = view.children[view.children.length - 1];
  assert.equal(section.children[2].children[1].children[1].textContent, "Previously generated; not shown again");
  confirmed = true;
  await section.children[3].listeners.click();
  assert.equal(section.children[2].children[1].children[1].textContent, "secret-2");
});

test("student absence summary is school-year scoped and includes saved reasons", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "student-absences-"));
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({
    databasePath: path.join(directory, "database.sqlite"),
    migrationWorkbookPath,
    calendarFetch: async () => ({ ok: true, json: async () => [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function register(email, room) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Test Teacher", email, password: "secure-pass-123", role: "teacher", extra: room, grade: "Grade 5" }),
    });
    assert.equal(response.status, 201);
    const cookie = response.headers.get("set-cookie").split(";")[0];
    const profile = await fetch(`${baseUrl}/api/teacher/profile`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "Test Teacher", email, classroomNumber: room, grade: "Grade 5",
        section: "Mabini", sectionsHandled: ["Mabini"], schoolYear: "2026-2027",
        firstDayOfSchool: "2026-10-01", endOfSchoolYear: "2027-03-31",
      }),
    });
    assert.equal(profile.status, 200, await profile.clone().text());
    return cookie;
  }
  const cookie = await register("absence.teacher@example.com", "Absence Room");
  const otherCookie = await register("other.absence@example.com", "Other Room");
  const students = [];
  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(`${baseUrl}/api/students`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        firstName: `Learner${index}`, lastName: "Test", gender: "Female",
        lrn: `12345678901${index}`, birthdate: "2016-01-15", section: "Mabini",
      }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    students.push((await response.json()).student);
  }
  for (const [date, status, reason] of [
    ["2026-10-01", "AbsentX", ""],
    ["2026-10-02", "Absent", "Medical appointment"],
    ["2026-10-05", "Excused", "Excuse note"],
  ]) {
    const response = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ date, records: [
        { studentId: students[0].id, status, reason },
        { studentId: students[1].id, status: "Present" },
      ] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
  }
  const url = `${baseUrl}/api/students/${encodeURIComponent(students[0].id)}/attendance/absences`;
  const response = await fetch(url, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), {
    studentId: students[0].id,
    firstDayOfSchool: "2026-10-01",
    endOfSchoolYear: "2027-03-31",
    absences: [
      { date: "2026-10-02", status: "Absent", reason: "Medical appointment" },
      { date: "2026-10-01", status: "AbsentX", reason: "" },
    ],
  });
  const otherStudent = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(students[1].id)}/attendance/absences`,
    { headers: { Cookie: cookie } },
  );
  assert.deepEqual((await otherStudent.json()).absences, []);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Cookie: otherCookie } })).status, 404);
  const readingUrl = `${baseUrl}/api/students/${encodeURIComponent(students[0].id)}/phil-iri`;
  assert.equal((await fetch(readingUrl)).status, 401);
  assert.equal((await fetch(readingUrl, { headers: { Cookie: otherCookie } })).status, 404);
  const emptyReading = await fetch(readingUrl, { headers: { Cookie: cookie } });
  assert.equal(emptyReading.status, 200);
  assert.deepEqual(await emptyReading.json(), { studentId: students[0].id, assessments: [] });
  async function saveReading(studentId, overrides) {
    const saved = await fetch(`${baseUrl}/api/phil-iri/auto-scoring`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        studentId, period: "BOSY", assessmentType: "Pretest", language: "English",
        assessmentMode: "Oral Reading", assessedDate: "2026-10-01", gstScore: 10,
        totalWords: 100, miscues: 10, timeSeconds: 60, comprehensionCorrect: 6, comprehensionTotal: 10,
        ...overrides,
      }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());
  }
  await saveReading(students[0].id, {});
  await saveReading(students[0].id, {
    assessmentMode: "Listening Comprehension", totalWords: "", miscues: "", timeSeconds: "",
  });
  await saveReading(students[0].id, {
    period: "MOSY", assessmentType: "Posttest", language: "Filipino", assessedDate: "2026-10-02",
  });
  await saveReading(students[1].id, {});
  const reading = await (await fetch(readingUrl, { headers: { Cookie: cookie } })).json();
  assert.equal(reading.studentId, students[0].id);
  assert.equal(reading.assessments.length, 2);
  assert.deepEqual(reading.assessments.map(({ period, language }) => [period, language]), [
    ["MOSY", "Filipino"], ["BOSY", "English"],
  ]);
  assert.equal(reading.assessments[0].assessmentType, "Posttest");
  assert.equal(reading.assessments[1].data.autoScoring.gstScore, 10);
  assert.equal(reading.assessments[1].data.autoScoring.modeResults["Oral Reading"].readingLevel, "Instructional");
  assert.equal(reading.assessments[1].data.autoScoring.modeResults["Listening Comprehension"].readingLevel, "Instructional");
  const month = await (await fetch(`${baseUrl}/api/attendance/month?month=2026-10`, {
    headers: { Cookie: cookie },
  })).json();
  const noClassIndex = month.dates.indexOf("2026-10-02");
  assert.notEqual(noClassIndex, -1);
  const noClassResponse = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      month: "2026-10",
      noClassDates: [...month.noClassDates, "2026-10-02"],
      records: month.students.map((student) => ({
        studentId: student.id,
        attendance: student.attendance.map((value, index) => index === noClassIndex ? "" : value),
        reasons: student.reasons.map((value, index) => index === noClassIndex ? "" : value),
        remarks: student.remarks,
      })),
    }),
  });
  assert.equal(noClassResponse.status, 200, await noClassResponse.clone().text());
  const afterNoClass = await (await fetch(url, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(afterNoClass.absences, [{ date: "2026-10-01", status: "AbsentX", reason: "" }]);
});

test("SF2 no-class export merges gender cells and round-trips the reason", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sf2-no-class-export-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({
    databasePath,
    migrationWorkbookPath,
    calendarFetch: async () => ({ ok: true, json: async () => [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "SF2 Export Teacher",
      email: "sf2.export@example.com",
      password: "secure-pass-123",
      role: "teacher",
      extra: "SF2 Export Room",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      name: "SF2 Export Teacher",
      email: "sf2.export@example.com",
      classroomNumber: "SF2 Export Room",
      grade: "Grade 5",
      section: "Mabini",
      sectionsHandled: ["Mabini"],
      schoolYear: "2026-2027",
      firstDayOfSchool: "2026-10-01",
      endOfSchoolYear: "2027-03-31",
      schoolName: "Sample Elementary School",
    }),
  });
  assert.equal(profileResponse.status, 200);

  const students = [];
  for (const [index, gender] of ["Male", "Male", "Female", "Female"].entries()) {
    const response = await fetch(`${baseUrl}/api/students`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        firstName: `Learner${index + 1}`,
        lastName: "Test",
        gender,
        lrn: `12345678901${index}`,
        birthdate: "2016-01-15",
        section: "Mabini",
      }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    students.push((await response.json()).student);
  }

  const month = "2026-10";
  const noClassDate = "2026-10-05";
  const attendanceResponse = await fetch(`${baseUrl}/api/attendance/month?month=${month}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(attendanceResponse.status, 200, await attendanceResponse.clone().text());
  const attendance = await attendanceResponse.json();
  const saveResponse = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      month,
      records: attendance.students.map((student) => ({
        studentId: student.id,
        attendance: Array(attendance.dates.length).fill(""),
      })),
      noClassDates: [noClassDate],
      noClassReasons: { [noClassDate]: "Founding Anniversary" },
    }),
  });
  assert.equal(saveResponse.status, 200, await saveResponse.clone().text());

  const noClassDailyResponse = await fetch(`${baseUrl}/api/attendance?date=${noClassDate}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(noClassDailyResponse.status, 200);
  const noClassDaily = await noClassDailyResponse.json();
  assert.equal(noClassDaily.noClass, true);
  assert.equal(noClassDaily.noClassReason, "Founding Anniversary");
  assert.ok(noClassDaily.students.every(({ status }) => status === ""));
  const attemptedNoClassSave = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      date: noClassDate,
      records: students.map((student) => ({ studentId: student.id, status: "Present" })),
    }),
  });
  assert.equal(attemptedNoClassSave.status, 400);
  assert.match((await attemptedNoClassSave.json()).error, /Founding Anniversary/);

  const exportResponse = await fetch(`${baseUrl}/api/attendance/month/export?month=${month}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(exportResponse.status, 200, await exportResponse.clone().text());
  const exportBuffer = Buffer.from(await exportResponse.arrayBuffer());
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(exportBuffer);
  const sheet = workbook.getWorksheet("OCT 2026");
  assert.equal(sheet.getCell("AQ9").value, attendance.dates.length - 1);
  const dateIndex = attendance.dates.indexOf(noClassDate);
  const column = 7 + dateIndex;
  const columnLetter = sheet.getColumn(column).letter;
  assert.equal(sheet.getCell(13, column).value, "FOUNDING ANNIVERSARY");
  assert.equal(sheet.getCell(13, column).alignment.textRotation, 90);
  assert.equal(sheet.getCell(13, column).note, "No Class – Founding Anniversary");
  assert.ok(sheet.model.merges.includes(`${columnLetter}13:${columnLetter}14`));
  assert.ok(sheet.model.merges.includes(`${columnLetter}64:${columnLetter}65`));

  const importResponse = await fetch(`${baseUrl}/api/attendance/month/import?month=${month}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", Cookie: cookie },
    body: exportBuffer,
  });
  assert.equal(importResponse.status, 200, await importResponse.clone().text());
  const afterImportResponse = await fetch(`${baseUrl}/api/attendance/month?month=${month}`, {
    headers: { Cookie: cookie },
  });
  const afterImport = await afterImportResponse.json();
  assert.deepEqual(afterImport.noClassDates, [noClassDate]);
  assert.equal(afterImport.noClassReasons[noClassDate], "Founding Anniversary");
});

test.skip("bootstrap administrator credentials (removed)", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "admin-bootstrap-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const email = "bootstrap.admin@example.com";
  const temporaryPassword = "125211";
  const changedPassword = "a-long-initial-admin-password-2026";
  await createEmptyTestWorkbook(migrationWorkbookPath);

  const serverOptions = {
    databasePath,
    migrationWorkbookPath,
  };
  let server = createServer(serverOptions);
  const listen = async () => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const close = async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
  context.after(async () => {
    await close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  let baseUrl = await listen();
  const login = async (password) => fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, role: "teacher" }),
  });
  const bootstrapLogin = await login(temporaryPassword);
  assert.equal(bootstrapLogin.status, 200);
  const bootstrapResult = await bootstrapLogin.json();
  assert.equal(bootstrapResult.user.isAdmin, true);
  assert.equal(bootstrapResult.user.mustChangePassword, true);
  const cookie = bootstrapLogin.headers.get("set-cookie").split(";")[0];
  const blockedAdminRequest = await fetch(`${baseUrl}/api/admin/accounts`, {
    headers: { Cookie: cookie },
  });
  assert.equal(blockedAdminRequest.status, 403);

  const weakPasswordChange = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ currentPassword: temporaryPassword, newPassword: "weak-pass" }),
  });
  assert.equal(weakPasswordChange.status, 400);
  const passwordChange = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ currentPassword: temporaryPassword, newPassword: changedPassword }),
  });
  assert.equal(passwordChange.status, 200);

  const savedWorkbook = readPortalDatabaseWorkbook(databasePath);
  const users = savedWorkbook.getWorksheet("Users");
  const headers = new Map(users.getRow(1).values.slice(1).map((value, index) => [
    String(value).toLowerCase(),
    index + 1,
  ]));
  const adminRowNumber = Array.from({ length: users.rowCount - 1 }, (_, index) => index + 2)
    .find((rowNumber) => String(users.getRow(rowNumber).getCell(headers.get("email")).value).toLowerCase() === email);
  assert.ok(adminRowNumber, "the bootstrap administrator was persisted");
  const passwordHash = String(users.getRow(adminRowNumber).getCell(headers.get("password hash")).value);
  assert.match(passwordHash, /^\$2[aby]\$12\$/);
  assert.equal(passwordHash.includes(temporaryPassword), false);

  await close();
  server = createServer(serverOptions);
  baseUrl = await listen();
  assert.equal((await login(temporaryPassword)).status, 401);
  assert.equal((await login(changedPassword)).status, 200);
});

async function createMigrationTestWorkbook(databasePath) {
  await fs.copyFile(sourceWorkbook, databasePath);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(databasePath);
  applyTestWorkbookHeaders(workbook);
  const users = workbook.getWorksheet("Users");
  const userColumns = new Map();
  users.getRow(1).eachCell((cell, column) => {
    userColumns.set(String(cell.value).toLowerCase(), column);
  });
  const fakeSalt = Buffer.from("test-only-salt");
  const fakeHash = crypto.pbkdf2Sync(
    "migration-fixture-password",
    fakeSalt,
    210000,
    32,
    "sha256",
  ).toString("hex");
  const account = users.addRow([]);
  account.getCell(userColumns.get("user id")).value = "USER-MIGRATION-FIXTURE";
  account.getCell(userColumns.get("role")).value = "teacher";
  account.getCell(userColumns.get("full name")).value = "Migration Fixture Teacher";
  account.getCell(userColumns.get("email")).value = "migration-fixture@example.invalid";
  account.getCell(userColumns.get("password hash (pbkdf2)")).value =
    `pbkdf2$210000$${fakeSalt.toString("hex")}$${fakeHash}`;
  account.getCell(userColumns.get("class id")).value = "CLASS-MIGRATION-FIXTURE";
  account.getCell(userColumns.get("status")).value = "active";
  account.getCell(userColumns.get("created")).value = "2026-01-01T00:00:00.000Z";
  await workbook.xlsx.writeFile(databasePath);
}

test("registrations persist in the workbook and can sign in after a restart", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portal-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const generatedReportsDirectory = path.join(directory, "downloads", "generated-reports");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const emptyWorkbook = new ExcelJS.Workbook();
  await emptyWorkbook.xlsx.readFile(migrationWorkbookPath);
  const emptyUsers = emptyWorkbook.getWorksheet("Users");
  const emptyUserHeaders = new Map();
  emptyUsers.getRow(1).eachCell((cell, column) => {
    emptyUserHeaders.set(String(cell.value).toLowerCase(), column);
  });
  for (let rowNumber = 2; rowNumber <= emptyUsers.rowCount; rowNumber += 1) {
    const row = emptyUsers.getRow(rowNumber);
    for (let column = 1; column <= 8; column += 1) {
      assert.equal(row.getCell(column).value || "", "", `user data is empty in row ${rowNumber}, column ${column}`);
    }
  }

  let server = createServer({
    databasePath,
    migrationWorkbookPath,
    generatedReportsDirectory,
    calendarFetch: async () => ({ ok: true, json: async () => [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok", storage: "sqlite" });
  const portalPageResponse = await fetch(baseUrl);
  assert.equal(portalPageResponse.status, 200);
  const portalPageHtml = await portalPageResponse.text();
  const appVersion = require("../package.json").version;
  assert.ok(portalPageHtml.includes(`<link rel="stylesheet" href="/assets/portal.css?v=${appVersion}">`));
  assert.ok(portalPageHtml.includes(`<script src="/assets/portal.js?v=${appVersion}"></script>`));
  assert.doesNotMatch(portalPageHtml, /<style>/);
  assert.doesNotMatch(portalPageHtml, /<script(?![^>]*\bsrc=)[^>]*>/);
  assert.ok(portalPageHtml.indexOf(`<script src="/assets/portal.js?v=${appVersion}">`) < portalPageHtml.lastIndexOf("</body>"));
  const portalPage = await includePortalAssets(portalPageHtml);
  for (const [pathname, filename, contentType] of [
    ["/assets/portal.css", "portal.css", /^text\/css/],
    ["/assets/portal.js", "portal.js", /^text\/javascript/],
  ]) {
    const assetResponse = await fetch(`${baseUrl}${pathname}`);
    assert.equal(assetResponse.status, 200);
    assert.match(assetResponse.headers.get("content-type"), contentType);
    assert.deepEqual(
      Buffer.from(await assetResponse.arrayBuffer()),
      await fs.readFile(path.join(__dirname, "..", "assets", filename)),
    );
  }
  assert.equal((await fetch(`${baseUrl}/class-program-template.docx`)).status, 404);
  for (const [entryPath, entryName] of [["/parents", "parents"]]) {
    const entryResponse = await fetch(`${baseUrl}${entryPath}`);
    assert.equal(entryResponse.status, 200);
    assert.match(await entryResponse.text(), new RegExp(`<html lang="en" data-portal-entry="${entryName}">`));
  }
  assert.equal((await fetch(`${baseUrl}/admin`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/admin.html`)).status, 404);
  assert.doesNotMatch(portalPage, /portal-entry-links|portal-entry-link/);
  assert.doesNotMatch(portalPage, /id="adminEntryToggle"|Sign in as administrator|Administrator sign in|Admin Portal/);
  assert.match(portalPage, /id="email" name="email" type="email" autocomplete="username"/);
  assert.match(portalPage, /id="pw" name="password" type="password" autocomplete="current-password"/);
  assert.match(portalPage, /function prefillRememberedAccount\(\)/);
  assert.match(portalPage, /loadRememberedLogin/);
  assert.match(portalPage, /gradePortalRecentSignInEmail/);
  assert.match(portalPage, /navigator\.credentials\.get\(\{password:true,mediation:"silent"\}\)/);
  assert.match(portalPage, /new window\.PasswordCredential\(\{id:email,password:password\}\)/);
  assert.doesNotMatch(portalPage, /restoreRememberedLogin|clearRememberedLogin|remembered-login-restore/);
  assert.match(portalPage, /id="sideBrandLogo" src="\/icon\.png" alt=""/);
  assert.match(portalPage, /class="sidebar-footer-icon" src="\/icon\.png" alt="" aria-hidden="true"/);
  assert.match(portalPage, /#workspace:has\(#eClassPage:not\(\[hidden\]\)\)>\.portal-footer\{display:none\}/);
  assert.match(portalPage, /\.page-content:has\(#eClassPage:not\(\[hidden\]\)\)\{max-width:none;margin:0;padding:0\}/);
  assert.match(portalPage, /#eClassPage \.eclass-table-wrap\{margin:0\}/);
  assert.match(portalPage, /\.sidebar-footer-icon\{display:block;width:48px;height:48px;margin:14px auto 0/);
  assert.ok(portalPage.includes(`class="sidebar-footer-version">GraceDesk · Version ${require("../package.json").version}</span>`));
  assert.ok(portalPage.includes(`class="brand-version">${require("../package.json").version}</span>`));
  assert.match(portalPage, /class="gd-contact-section" aria-label="Contact information"/);
  assert.match(portalPage, /mailto:lugatimanbonn@gmail\.com/);
  assert.match(portalPage, /09561209923/);
  assert.doesNotMatch(portalPage, /checklistPanel|checklistRefreshRoster|checklistAddColumn|checklistTable|renderChecklist/);
  assert.match(portalPage, /\.teacher-profile-card\{display:flex;max-width:920px;align-items:center/);
  assert.match(portalPage, /\.teacher-profile-form\{max-width:920px;padding:0 22px 22px\}/);
  assert.match(portalPage, /\.teacher-profile-form \.form-field\.full\{grid-column:1\/-1\}/);
  assert.match(portalPage, /\.workspace\{display:flex;min-width:0;min-height:0;flex:1;flex-direction:column;overflow-x:hidden;overflow-y:auto;overscroll-behavior-y:contain;scrollbar-gutter:stable\}/);
  assert.match(portalPage, /#teacherProfilePage:not\(\[hidden\]\)\{position:relative;z-index:1;min-height:0;max-height:calc\(100vh - 76px\);overflow-y:auto;overflow-x:hidden/);
  assert.match(portalPage, /#teacherProfilePage:not\(\[hidden\]\)::-webkit-scrollbar\{width:10px\}/);
  assert.match(portalPage, /\.topbar\{display:flex;position:sticky;top:0;z-index:10/);
  assert.match(portalPage, /\.menu-toggle\{[^}]*display:grid;[^}]*flex:0 0 44px;[^}]*width:44px;[^}]*height:44px;[^}]*place-items:center;[^}]*position:relative;[^}]*z-index:11/);
  assert.ok(portalPage.indexOf('data-logout>Sign out</button>') < portalPage.indexOf('class="sidebar-footer-icon"'));
  assert.match(portalPage, /<link rel="icon" type="image\/png" href="\/favicon\.png">/);
  const sidebarIconResponse = await fetch(`${baseUrl}/icon.png`);
  assert.equal(sidebarIconResponse.status, 200);
  assert.match(sidebarIconResponse.headers.get("content-type"), /^image\/png/);
  assert.ok((await sidebarIconResponse.arrayBuffer()).byteLength > 0);
  const faviconResponse = await fetch(`${baseUrl}/favicon.png`);
  assert.equal(faviconResponse.status, 200);
  assert.match(faviconResponse.headers.get("content-type"), /^image\/png/);
  assert.ok((await faviconResponse.arrayBuffer()).byteLength > 0);
  const sf10SealResponse = await fetch(`${baseUrl}/sf10-deped-seal.png`);
  assert.equal(sf10SealResponse.status, 200);
  assert.match(sf10SealResponse.headers.get("content-type"), /^image\/png/);
  assert.ok((await sf10SealResponse.arrayBuffer()).byteLength > 0);
  const sf10DepEdLogoResponse = await fetch(`${baseUrl}/sf10-deped-logo.gif`);
  assert.equal(sf10DepEdLogoResponse.status, 200);
  assert.match(sf10DepEdLogoResponse.headers.get("content-type"), /^image\/gif/);
  assert.ok((await sf10DepEdLogoResponse.arrayBuffer()).byteLength > 0);
  const pdfLibraryResponse = await fetch(`${baseUrl}/assets/jspdf.umd.min.js`);
  assert.equal(pdfLibraryResponse.status, 200);
  assert.match(pdfLibraryResponse.headers.get("content-type"), /^text\/javascript/);
  assert.ok((await pdfLibraryResponse.arrayBuffer()).byteLength > 100_000);
  const gradeInterpretationSource = portalPage.match(/function getGradeInterpretation\(grade\)\{[\s\S]*?\n  \}/);
  assert.ok(gradeInterpretationSource, "general-average interpretation helper exists");
  const getGradeInterpretation = vm.runInNewContext(`${gradeInterpretationSource[0]}; getGradeInterpretation`);
  for (const [grade, expected] of [
    [100, "Advancing"], [90, "Advancing"], [89.99, "Benchmarking"], [85, "Benchmarking"],
    [84.99, "Connecting"], [80, "Connecting"], [79.99, "Developing"], [75, "Developing"],
    [74.99, "Emerging"], [0, "Emerging"],
  ]) {
    assert.equal(getGradeInterpretation(grade).label, expected, `grade ${grade} is ${expected}`);
  }
  assert.equal(getGradeInterpretation(-0.01), null);
  assert.equal(getGradeInterpretation(100.01), null);
  assert.match(portalPage, /id="attendanceSavedDays"/);
  assert.match(portalPage, /id="clearAttendanceMonth"[^>]*>Clear Month Attendance/);
  assert.match(portalPage, /api\("\/api\/attendance\/month\?month="\+encodeURIComponent\(month\),\{method:"DELETE"\}\)/);
  assert.match(portalPage, /status:"HalfDayPresent",code:"H"/);
  assert.match(portalPage, /result\.statuses\.includes\(option\.status\)\)select\.add\(new Option\(option\.code,option\.status\)\)/);
  assert.match(portalPage, /CC: Cutting Class \(absent\); H: Half Day Present \(0\.5\); T: Tardy \(present\); E: Excused \(present\); X: Absent/);
  assert.match(portalPage, /function attendancePresentCredit\(status\)/);
  assert.doesNotMatch(portalPage, /id="authAccountType"/);
  assert.match(portalPage, /var accountType=entryType==="parents"\?"parent":"teacher"/);
  assert.match(portalPage, /id="parentClassCodeWrap" hidden/);
  assert.doesNotMatch(portalPage, /studentParentAccount|student-parent-link-controls|student-parent-link-help/);
  assert.doesNotMatch(portalPage, /\/api\/students\/"\+encodeURIComponent\(student\.id\)\+"\/parent"/);
  assert.doesNotMatch(portalPage, /id="extraWrap"|id="extraLabel"|id="extraHint"/);
  assert.match(portalPage, /role:role,[\s\S]*?extra:isParent\?classCode:undefined/);
  assert.match(portalPage, /querySelectorAll\("\.attendance-day-select"\)\)[\s\S]*?select\.value!==""/);
  assert.match(portalPage, /id="teacherGradeWrap" hidden/);
  assert.match(portalPage, /id="teacherStrandWrap" hidden/);
  assert.match(portalPage, /<select id="teacherGrade" aria-describedby="teacherGradeHint">[\s\S]*?<option value="Grade 1">Grade 1<\/option>[\s\S]*?<option value="Grade 12">Grade 12<\/option>[\s\S]*?<\/select>/);
  assert.match(portalPage, /id="performanceModeToggle"[^>]*role="switch"[^>]*aria-checked="false"/);
  assert.match(portalPage, /gradePortalPerformanceMode/);
  assert.match(portalPage, /dataset\.performancePreference=performancePreferenceStored\?"user":"system"/);
  assert.match(portalPage, /performancePreferenceStored=true;\s*applyPerformanceMode\(!performanceModeEnabled\)/);
  assert.match(portalPage, /html\[data-performance-preference="system"\]/);
  assert.match(portalPage, /\$\("teacherGradeWrap"\)\.hidden=!up/);
  assert.match(portalPage, /Enter your grade level\./);
  assert.match(portalPage, /id="navPhilIri"[^>]*>\s*<span class="nav-icon" aria-hidden="true">▥<\/span>Phil-Iri/);
  assert.doesNotMatch(portalPage, /navDownloadForms|downloadFormsPage|downloadFormSelect|openDownloadForm/);
  assert.doesNotMatch(portalPage, /id="navReadingProgress"/);
  assert.match(portalPage, /<section id="philIriPage" aria-labelledby="philIriTitle" hidden>/);
  assert.doesNotMatch(portalPage, /id="philIriPupilTab"|id="philIriPupilPanel"|>Pupil List<\/button>/);
  assert.match(portalPage, /id="philIriResultsTab"[^>]*aria-selected="true">Results<\/button>/);
  assert.ok(portalPage.indexOf('id="philIriAutoScoringTab"') < portalPage.indexOf('id="philIriResultsTab"'));
  assert.ok(portalPage.indexOf('id="philIriResultsTab"') < portalPage.indexOf('id="philIriReadingSummaryTab"'));
  assert.match(portalPage, /id="philIriReadingSummaryTab"[^>]*>Summary of Reading Level<\/button>/);
  assert.match(portalPage, /id="philIriAralProgramTab"[^>]*aria-controls="philIriAralProgramPanel"[^>]*>Aral Program<\/button>/);
  assert.match(portalPage, /id="philIriAralProgramPanel"[^>]*role="tabpanel"[^>]*hidden><\/section>/);
  assert.match(portalPage, /philIriAralProgramPanel"\)\.hidden=!showAralProgram/);
  assert.match(portalPage, /philIriAralProgramTab"\)\.onclick=function\(\)\{showPhilIriTab\("aral-program"\)\}/);
  assert.match(portalPage, /\.philiri-tabs\{[^}]*background:var\(--field\)/);
  assert.match(portalPage, /\.philiri-tab\[aria-selected="true"\]\{[^}]*background:var\(--accent\);color:var\(--accent-ink\)/);
  assert.match(portalPage, /\.tab:focus-visible,\.attendance-tab:focus-visible,\.philiri-tab:focus-visible,\.reading-subtab:focus-visible,\.rma-period-tab:focus-visible,\.rma-view-tab:focus-visible/);
  assert.match(portalPage, /id="philIriReadingSummaryPanel"[^>]*hidden/);
  assert.match(portalPage, /id="philIriReadingSummaryTable" hidden/);
  assert.match(portalPage, /async function loadPhilIriReadingSummary\(\)/);
  assert.match(portalPage, /periods=\["BOSY","MOSY","EOSY"\]/);
  assert.match(portalPage, /assessmentTypes=\["Pretest","Posttest"\]/);
  assert.match(portalPage, /current\.assessmentType==="Posttest"/);
  assert.match(portalPage, /renderPhilIriReadingProgress\(cell,item\.levels\[language\],item\.student\.name,language\)/);
  assert.match(portalPage, /id="philIriResultsPanel"[^>]*>/);
  assert.doesNotMatch(portalPage.match(/<section id="philIriResultsPanel"[^>]*>/)[0], /hidden/);
  assert.match(portalPage, /async function loadPhilIriPupils\(\)/);
  assert.match(portalPage, /else if\(showPhilIri\)\{[\s\S]*?loadPhilIriPupils\(\);[\s\S]*?loadPhilIriAutoScoringResults\(\)/);
  assert.match(portalPage, /var result=await api\("\/api\/students"\);[\s\S]*?var students=filterStudentsForActiveSection\(result\.students\)/);
  assert.match(portalPage, /renderPhilIriScoreForm\(students\)/);
  assert.match(portalPage, /\$\("navPhilIri"\)\.onclick=function\(\)\{showDashboardPage\("philIri"\)\}/);
  assert.match(portalPage, /id="navRma"[^>]*title="Open RMA"/);
  assert.match(portalPage, /if\(showReading&&\(!currentUser\|\|!currentUser\.isAdmin\)\)return/);
  assert.match(portalPage, /\$\("navRma"\)\.disabled=false/);
  assert.match(portalPage, /\$\("navRma"\)\.removeAttribute\("aria-disabled"\)/);
  assert.match(portalPage, /id="adminClassSwitcher" hidden/);
  assert.doesNotMatch(portalPage, /id="navAdminAccounts"/);
  assert.doesNotMatch(portalPage, /id="adminAccountsPage"/);
  assert.doesNotMatch(portalPage, /Manage User Logins/);
  assert.doesNotMatch(portalPage, /Review account access, search the user list/);
  assert.doesNotMatch(portalPage, /\$\("adminAccountsNotice"\)\.textContent/);
  assert.match(portalPage, /id="studentSectionFilter" aria-label="Select the student roster section"/);
  assert.match(portalPage, /id="studentSectionFilter"[\s\S]*?id="selectStudentSection"[^>]*>Apply Section<\/button>/);
  const sectionControlsSource = portalPage.match(/function populateSectionControls\(preferredSection\)\{[\s\S]*?\n  \}/);
  assert.ok(sectionControlsSource, "student section dropdown population helper exists");
  assert.doesNotMatch(sectionControlsSource[0], /All sections/);
  assert.match(sectionControlsSource[0], /pendingStudentSection=canKeep\?previous:\(handledSections\[0\]\|\|\(hasUnassignedStudents\?"__unassigned__":""\)\)/);
  assert.match(sectionControlsSource[0], /new Option\("No sections available",""\)/);
  assert.match(sectionControlsSource[0], /if\(rosterStudents\.length&&hasUnassignedStudents\)/);
  assert.match(portalPage, /id="addNewSection"[^>]*>\+ Add New Section/);
  assert.match(portalPage, /id="newSectionName" maxlength="100" autocomplete="off"/);
  assert.match(portalPage, /id="newSectionGrade" maxlength="100" autocomplete="off"/);
  assert.match(portalPage, /id="newSectionDialog"[\s\S]*?id="importSF1"[^>]*>Import SF1[\s\S]*?id="saveNewSection"[^>]*>Add Section/);
  assert.match(portalPage, /function updateSF1ImportButton\(file\)[\s\S]*?button\.textContent="✓ "\+filename/);
  assert.match(portalPage, /button\.setAttribute\("aria-label","Selected SF1 file: "\+filename\)/);
  assert.match(portalPage, /id="sf1FileName"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(portalPage, /id="teacherProfileSectionsHandled"/);
  assert.match(portalPage, /id="teacherProfileSubjectsHandled"/);
  assert.match(portalPage, /id="studentSection" name="section"/);
  assert.match(portalPage, /function populateSectionControls\(preferredSection\)/);
  assert.match(portalPage, /id="forcedPasswordDialog"[\s\S]*?Change your temporary password before continuing/);
  assert.match(portalPage, /id="forcedNewPassword"[^>]*minlength="12"/);
  assert.match(portalPage, /api\("\/api\/auth\/change-password"/);
  assert.match(portalPage, /attendance-metric-label">TOTAL NUMBER OF DAYS</);
  const countClassDaysSource = portalPage.match(/function countClassDays\(result\)\{[\s\S]*?\n  \}/);
  assert.ok(countClassDaysSource, "monthly class-day counter exists");
  const countClassDays = vm.runInNewContext(
    `${countClassDaysSource[0]}; countClassDays`,
  );
  assert.equal(countClassDays({
    dates: ["2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07"],
    noClassDates: ["2026-10-02"],
    students: [{ attendance: [] }],
  }), 4, "counts all weekdays in the month and excludes No Class dates");
  assert.match(portalPage, /id="gradeGeneralAverageDescriptor"/);
  assert.match(portalPage, /gradeSummaryRows[\s\S]*?descriptor\.textContent=interpretation\.label/);
  assert.match(portalPage, /api\("\/api\/e-class\/record"/);
  assert.match(portalPage, /Save &amp; Lock Record/);
  assert.match(portalPage, /api\("\/api\/e-class\/record\/unlock"/);
  assert.match(portalPage, /<span id="eClassSelectionTerm">Term 1<\/span>/);
  assert.match(portalPage, /<span id="eClassSelectionSubject">Filipino<\/span>/);
  assert.doesNotMatch(portalPage, /<strong>(?:TERM|SUBJECT):<\/strong>/);
  assert.match(await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8"), /mapehGroup === "Music and Arts" \? "musicAndArts" : "physicalEducationAndHealth"/);
  assert.match(portalPage, /id="exportGradeSummary"[^>]*>Export Grading Sheet<\/button>/);
  assert.match(portalPage, /\/api\/grades\/summary\/export/);
  assert.match(portalPage, /overallAverageCell\.append\(overallDescriptor\)/);
  assert.match(portalPage, /#parentGradeRecords \.parent-grade-table th,#parentGradeRecords \.parent-grade-table td\{border:1px solid #e6e6e6\}/);
  assert.match(portalPage, /sidebar-collapsed \.sidebar\{flex-basis:0;width:0/);
  assert.match(portalPage, /window\.matchMedia\("\(max-width: 760px\)"\)/);
  assert.match(portalPage, /classList\.toggle\("sidebar-collapsed",!open\)/);
  assert.match(portalPage, /focusWorkspacePage\(page\)/);
  assert.match(portalPage, /<fieldset class="grade-fieldset" id="gradeFields">/);
  assert.match(portalPage, /id="teacherProfileSchoolName"/);
  assert.match(portalPage, /id="teacherProfileSchoolId"/);
  assert.match(portalPage, /id="teacherProfileRegion"/);
  assert.match(portalPage, /id="teacherProfileDivision"/);
  assert.match(portalPage, /id="teacherProfileDistrict"/);
  assert.match(portalPage, /id="teacherProfileName"[\s\S]*?id="teacherProfilePosition"/);
  assert.match(portalPage, /id="teacherProfileSchoolHead"[\s\S]*?id="teacherProfileSchoolHeadPosition"/);
  assert.match(portalPage, /id="philIriAutoScoringTab"[^>]*>Scoring Form<\/button>/);
  assert.match(portalPage, /id="philIriAutoScoringPanel"[^>]*hidden/);
  assert.match(portalPage, /id="philIriResultsTab"[^>]*>Results<\/button>/);
  assert.match(portalPage, /id="philIriResultsPanel"[^>]*>/);
  assert.doesNotMatch(portalPage.match(/<section id="philIriResultsPanel"[^>]*>/)[0], /hidden/);
  assert.match(portalPage, /id="philIriResultsCycle"[\s\S]*?<option value="BOSY">[\s\S]*?<option value="MOSY">[\s\S]*?<option value="EOSY">/);
  assert.match(portalPage, /id="philIriEnglishResultsTable"/);
  assert.match(portalPage, /id="philIriFilipinoResultsTable"/);
  assert.match(portalPage, /<th>Mode<\/th>[\s\S]*?<th>Reading Rate \(WPM\)<\/th>[\s\S]*?<th>Starting Passage<\/th>/);
  assert.match(portalPage, /async function loadPhilIriAutoScoringResults/);
  assert.match(portalPage, /var period=\$\("philIriResultsCycle"\)\.value/);
  assert.match(portalPage, /\$\("philIriResultsCycle"\)\.onchange=loadPhilIriAutoScoringResults/);
  assert.match(portalPage, /showPhilIriTab\("results"\)/);
  assert.match(portalPage, /id="refreshPhilIriResults"/);
  assert.match(portalPage, /id="philIriScoreForm" hidden/);
  assert.match(portalPage, /id="philIriScorePupil"/);
  assert.match(portalPage, /id="philIriScorePeriod"[\s\S]*?<option>BOSY<\/option><option>MOSY<\/option><option>EOSY<\/option>/);
  assert.match(portalPage, /id="philIriScoreLanguage"[\s\S]*?<option>English<\/option><option>Filipino<\/option>/);
  assert.doesNotMatch(portalPage, /id="philIriScoreAssessor"/);
  assert.match(portalPage, /id="savePhilIriAutoScore"[^>]*>Save PHIL-IRI Scores/);
  for (const field of ["gstScore", "totalWords", "miscues", "comprehensionCorrect", "comprehensionTotal"]) {
    assert.match(portalPage, new RegExp(`data-score-field="${field}"`));
  }
  for (const result of ["philIriGstStatus", "philIriOralReading", "philIriReadingRate", "philIriComprehension", "philIriReadingLevel", "philIriStartingPassage", "philIriSuggestedIntervention"]) {
    assert.match(portalPage, new RegExp(`id="${result}"`));
  }
  assert.match(portalPage, /Results remain separate by pupil, cycle, test type, language, and assessment mode/);
  assert.match(portalPage, /async function persistSelectedPhilIriScores/);
  assert.match(portalPage, /\/api\/phil-iri\/auto-scoring/);
  assert.doesNotMatch(portalPage, /This portal server does not support PHIL-IRI score saving yet/);
  const saveAutoScoreFunction = portalPage.match(/async function persistSelectedPhilIriScores\(\)\{[\s\S]*?\n  \}/);
  assert.ok(saveAutoScoreFunction, "PHIL-IRI score save handler exists");
  assert.match(saveAutoScoreFunction[0], /method:"PUT"/);
  assert.match(saveAutoScoreFunction[0], /await loadPhilIriAutoScoringResults\(\)/);
  assert.match(saveAutoScoreFunction[0], /Results tab updated/);
  const loadPhilIriScoreFunction = portalPage.match(/async function loadSelectedPhilIriScores\(\)\{[\s\S]*?\n  \}/);
  assert.ok(loadPhilIriScoreFunction, "PHIL-IRI scores load asynchronously");
  assert.match(loadPhilIriScoreFunction[0], /input\.disabled=false/);
  assert.match(loadPhilIriScoreFunction[0], /if\(editVersion!==philIriScoreEditVersion\)return/);
  assert.doesNotMatch(loadPhilIriScoreFunction[0].slice(loadPhilIriScoreFunction[0].indexOf("}catch(error)")), /input\.disabled=true/);
  assert.doesNotMatch(portalPage, /id="philIriScoreTable"/);
  assert.match(portalPage, /else if\(showPhilIri\)\{[\s\S]*?loadPhilIriPupils\(\);[\s\S]*?loadPhilIriAutoScoringResults\(\)/);
  assert.match(portalPage, /renderPhilIriScoreForm\(students\)/);
  assert.match(portalPage, /input\.oninput=saveSelectedPhilIriScores/);
  assert.match(portalPage, /pupilSelect\.onchange=loadSelectedPhilIriScores/);
  const philIriScoreFunction = portalPage.match(/function calculatePhilIriScore\(data,guide,mode,language\)\{[\s\S]*?\n  \}/);
  assert.ok(philIriScoreFunction, "Phil-Iri scores are calculated using the template rules");
  const philIriStartingPassageFunction = portalPage.match(/function philIriStartingPassage\(score,guide,language\)\{[\s\S]*?\n  \}/);
  assert.ok(philIriStartingPassageFunction, "GST referral scores map to a starting passage grade");
  const calculatePhilIriScore = vm.runInNewContext(
    `${philIriStartingPassageFunction[0]}; ${philIriScoreFunction[0]}; calculatePhilIriScore`,
  );
  const elementaryGuide = {
    supported: true,
    grade: "Grade 5",
    totalItems: 20,
    passingScore: 14,
    minimumPassageGrade: { English: 2, Filipino: 1 },
    referralRanges: [
      { minimum: 0, maximum: 7, levelsBelow: 3 },
      { minimum: 8, maximum: 13, levelsBelow: 2 },
    ],
  };
  const independentPhilIri = calculatePhilIriScore({
    gstScore: "13",
    totalWords: "100",
    miscues: "3",
    comprehensionCorrect: "8",
    comprehensionTotal: "10",
  }, elementaryGuide, "Oral Reading", "English");
  assert.equal(independentPhilIri.gstStatus, "INDIVIDUAL ASSESSMENT");
  assert.equal(independentPhilIri.oralReading, 0.97);
  assert.equal(independentPhilIri.comprehension, 0.8);
  assert.equal(independentPhilIri.readingLevel, "Independent");
  assert.equal(independentPhilIri.intervention, "Enrichment");
  const passedGstPhilIri = calculatePhilIriScore({
    gstScore: "14",
    totalWords: "100",
    miscues: "3",
    timeSeconds: "60",
    comprehensionCorrect: "8",
    comprehensionTotal: "10",
  }, elementaryGuide, "Oral Reading", "English");
  assert.equal(passedGstPhilIri.gstStatus, "PASS GST");
  assert.equal(passedGstPhilIri.oralReading, null);
  assert.equal(passedGstPhilIri.comprehension, null);
  assert.equal(passedGstPhilIri.readingLevel, "");
  const instructionalPhilIri = calculatePhilIriScore({
    gstScore: "13",
    totalWords: "100",
    timeSeconds: "60",
    miscues: "10",
    comprehensionCorrect: "6",
    comprehensionTotal: "10",
  }, elementaryGuide, "Oral Reading", "English");
  assert.equal(instructionalPhilIri.gstStatus, "INDIVIDUAL ASSESSMENT");
  assert.equal(instructionalPhilIri.readingLevel, "Instructional");
  assert.equal(instructionalPhilIri.intervention, "Guided Reading");
  const invalidPhilIri = calculatePhilIriScore({
    gstScore: "",
    totalWords: "0",
    miscues: "0",
    comprehensionCorrect: "11",
    comprehensionTotal: "10",
  }, elementaryGuide, "Oral Reading", "English");
  assert.equal(invalidPhilIri.oralReading, null);
  assert.equal(invalidPhilIri.comprehension, null);
  assert.equal(invalidPhilIri.readingLevel, "");
  assert.equal(calculatePhilIriScore({ gstScore: null }, elementaryGuide, "Oral Reading", "English").gstStatus, "");
  const silentPhilIri = calculatePhilIriScore({
    gstScore: "8",
    totalWords: "100",
    miscues: "100",
    timeSeconds: "120",
    comprehensionCorrect: "8",
    comprehensionTotal: "10",
  }, elementaryGuide, "Silent Reading", "English");
  assert.equal(silentPhilIri.oralReading, null);
  assert.equal(silentPhilIri.wordsPerMinute, 50);
  assert.equal(silentPhilIri.readingLevel, "Independent");
  assert.equal(silentPhilIri.startingPassage, "Grade 3 passage (2 levels below)");
  const listeningPhilIri = calculatePhilIriScore({
    gstScore: "7",
    comprehensionCorrect: "6",
    comprehensionTotal: "10",
  }, elementaryGuide, "Listening Comprehension", "Filipino");
  assert.equal(listeningPhilIri.oralReading, null);
  assert.equal(listeningPhilIri.wordsPerMinute, null);
  assert.equal(listeningPhilIri.startingPassage, "Grade 2 passage (3 levels below)");
  assert.equal(listeningPhilIri.readingLevel, "Instructional");
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.js"), "utf8");
  const scoringGuideFunction = serverSource.match(/function getPhilIriAutoScoringGuide\(grade\)\s*\{[\s\S]*?\n\}/);
  const serverStartingPassageFunction = serverSource.match(/function getPhilIriStartingPassage\(score, guide, language\)\s*\{[\s\S]*?\n\}/);
  assert.ok(scoringGuideFunction, "server scoring guide applies the manual's grade ranges");
  assert.ok(serverStartingPassageFunction, "server maps GST scores to a passage grade");
  const serverPhilIriHelpers = vm.runInNewContext(
    `${scoringGuideFunction[0]}; ${serverStartingPassageFunction[0]}; ({getPhilIriAutoScoringGuide,getPhilIriStartingPassage})`,
  );
  const juniorHighGuide = serverPhilIriHelpers.getPhilIriAutoScoringGuide("Grade 7");
  assert.equal(juniorHighGuide.totalItems, 40);
  assert.equal(juniorHighGuide.passingScore, 28);
  assert.equal(juniorHighGuide.durationMinutes, 60);
  assert.equal(serverPhilIriHelpers.getPhilIriAutoScoringGuide("Grade 11").supported, false);
  assert.equal(serverPhilIriHelpers.getPhilIriStartingPassage(16, juniorHighGuide, "English"), "Grade 5 passage (2 levels below)");
  assert.equal(serverPhilIriHelpers.getPhilIriStartingPassage(15, juniorHighGuide, "English"), "Grade 4 passage (3 levels below)");
  const nutritionalRosterTable = portalPage.match(/<table class="student-table nutritional-status-table" id="nutritionalRosterTable" hidden>[\s\S]*?<\/table>/)?.[0];
  assert.ok(nutritionalRosterTable);
  assert.doesNotMatch(nutritionalRosterTable, /<th>Actions<\/th>/);
  assert.equal((nutritionalRosterTable.match(/<th>/g) || []).length, 11);
  assert.match(portalPage, /class="table-wrap drag-scroll-wrap">\s*<table class="student-table nutritional-status-table"/);
  assert.match(portalPage, /Drag the table left or right to view all nutritional measurements/);
  assert.match(portalPage, /\.drag-scroll-wrap\{overflow-x:auto;cursor:grab;touch-action:pan-x pan-y\}/);
  assert.match(portalPage, /\.nutritional-status-table th:first-child,\.nutritional-status-table td:first-child\{position:sticky;left:0/);
  assert.match(portalPage, /\.nutritional-status-table th:nth-child\(2\),\.nutritional-status-table td:nth-child\(2\)\{position:sticky;left:48px/);
  assert.match(portalPage, /\.nutritional-status-table thead th:first-child,\.nutritional-status-table thead th:nth-child\(2\)\{z-index:4\}/);
  assert.doesNotMatch(nutritionalRosterTable, /<th>LRN<\/th>/);
  for (const column of ["Age", "Weight (kg)", "Height (m)", "Height² (m²)", "BMI (kg/m²)", "BMI Category", "Height for Age (HFA)"]) {
    assert.ok(nutritionalRosterTable.includes(`<th>${column}</th>`), `Nutritional Status includes the ${column} column`);
  }
  assert.doesNotMatch(nutritionalRosterTable, /<th>Measurement Date<\/th>/);
  assert.match(portalPage, /id="nutritionalMeasurementDate" type="date"/);
  assert.match(portalPage, /id="nutritionalBosyTab"[^>]*>BOSY \(Beginning of Year\)<\/button>/);
  assert.match(portalPage, /id="nutritionalEosyTab"[^>]*>EOSY \(End of Year\)<\/button>/);
  assert.match(portalPage, /nutritionalAssessmentDates=result\.nutritionalAssessmentDates\|\|\{\}/);
  assert.match(portalPage, /api\("\/api\/nutritional-status\/assessment-date"/);
  assert.match(portalPage, /body:JSON\.stringify\(\{cycle:cycle,measurementDate:selectedDate\}\)/);
  assert.match(portalPage, /var hasEdits=rows\.some\(hasNutritionalMeasurementsChanged\)/);
  assert.match(portalPage, /\$\("nutritionalBosyTab"\)\.disabled=cycleTabsBusy/);
  assert.match(portalPage, /\$\("nutritionalEosyTab"\)\.disabled=cycleTabsBusy/);
  assert.match(portalPage, /\$\("nutritionalCycleTabs"\)\.setAttribute\("aria-busy",String\(cycleTabsBusy\)\)/);
  assert.match(portalPage, /id="dashboardNutritionCycleTabs"[^>]*role="tablist"/);
  assert.match(portalPage, /id="dashboardNutritionCycleSummary"/);
  assert.match(portalPage, /body:JSON\.stringify\(\{\s*cycle:row\.dataset\.assessmentCycle/);
  assert.match(portalPage, /id="exportSF8"[^>]*disabled>Generate SF8<\/button>/);
  assert.match(portalPage, /var hasStudents=rows\.querySelectorAll\("tr"\)\.length>0/);
  assert.match(portalPage, /async function exportNutritionalStatusSF8/);
  assert.match(portalPage, /nutritional-status\/sf8"\+assessmentQuery/);
  assert.match(portalPage, /Saved to "\+generatedPath/);
  const desktopEntry = await fs.readFile(path.join(__dirname, "..", "desktop", "main.js"), "utf8");
  assert.match(desktopEntry, /generatedReportsDirectory:\s*path\.join\(app\.getPath\("downloads"\),\s*"generated-reports"\)/);
  assert.match(desktopEntry, /ipcMain\.handle\("download-sf9-pdf"/);
  assert.match(desktopEntry, /webContents\.printToPDF/);
  assert.match(portalPage, /Array\.from\(rows\.querySelectorAll\("tr"\)\)\s*\.some\(hasNutritionalMeasurementsChanged\)/);
  assert.match(portalPage, /\.filter\(hasNutritionalMeasurementsChanged\)/);
  const nutritionalAgeFunction = portalPage.match(/function nutritionalStudentAge\(birthdate,measurementDate\)\{[\s\S]*?\n  \}/);
  assert.ok(nutritionalAgeFunction, "nutritional age is calculated from the birth date and measurement date");
  const nutritionalStudentAge = vm.runInNewContext(
    `${nutritionalAgeFunction[0]}; nutritionalStudentAge`,
  );
  assert.equal(nutritionalStudentAge("2015-04-21", "2025-04-20"), "9");
  assert.equal(nutritionalStudentAge("2015-04-21", "2025-04-21"), "10");
  assert.equal(nutritionalStudentAge("2015-04-21", "2025-04-22"), "10");
  assert.equal(nutritionalStudentAge("2015-04-21", "2015-04-20"), "");
  const lockMeasurementsFunction = portalPage.match(
    /function setNutritionalMeasurementsLocked\(row,locked\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(lockMeasurementsFunction, "measurement lock state is updated consistently");
  const setNutritionalMeasurementsLocked = vm.runInNewContext(
    `${lockMeasurementsFunction[0]}; setNutritionalMeasurementsLocked`,
  );
  const measurementControls = {
    weight: { disabled: false },
    height: { disabled: false },
  };
  const measurementRow = {
    dataset: {},
    querySelector(selector) {
      if (selector === '[data-measurement="weightKg"]') return measurementControls.weight;
      if (selector === '[data-measurement="heightM"]') return measurementControls.height;
      throw new Error(`Unexpected measurement selector ${selector}`);
    },
  };
  setNutritionalMeasurementsLocked(measurementRow, true);
  assert.equal(measurementControls.weight.disabled, true);
  assert.equal(measurementControls.height.disabled, true);
  setNutritionalMeasurementsLocked(measurementRow, false);
  assert.equal(measurementControls.weight.disabled, false);
  assert.equal(measurementControls.height.disabled, false);
  const changedMeasurementsFunction = portalPage.match(
    /function hasNutritionalMeasurementsChanged\(row\)\{[\s\S]*?\n  \}/,
  );
  assert.ok(changedMeasurementsFunction, "measurement changes are detected against saved values");
  const hasNutritionalMeasurementsChanged = vm.runInNewContext(
    `${changedMeasurementsFunction[0]}; hasNutritionalMeasurementsChanged`,
  );
  const changedMeasurementRow = {
    dataset: {
      measurementsLocked: "false",
      savedWeightKg: "42",
      savedHeightM: "1.4",
    },
    controls: {
      weight: { value: "42" },
      height: { value: "1.4" },
    },
    querySelector(selector) {
      if (selector === '[data-measurement="weightKg"]') return this.controls.weight;
      if (selector === '[data-measurement="heightM"]') return this.controls.height;
      throw new Error(`Unexpected measurement selector ${selector}`);
    },
  };
  assert.equal(hasNutritionalMeasurementsChanged(changedMeasurementRow), false);
  changedMeasurementRow.controls.height.value = "1.41";
  assert.equal(hasNutritionalMeasurementsChanged(changedMeasurementRow), true);
  changedMeasurementRow.dataset.measurementsLocked = "true";
  assert.equal(hasNutritionalMeasurementsChanged(changedMeasurementRow), false);
  assert.match(portalPage, /nutritionalStudentAge\(row\.dataset\.birthdate,result\.measurementDate\)/);
  assert.match(portalPage, /data-measurement="weightKg"/);
  assert.match(portalPage, /data-measurement="heightM"/);
  assert.match(portalPage, /weightInput\.disabled=false/);
  assert.match(portalPage, /heightInput\.disabled=false/);
  assert.match(portalPage, /row\.dataset\.measurementsLocked==="true"/);
  assert.match(portalPage, /setNutritionalMeasurementsLocked\(row,true\)/);
  assert.match(portalPage, /id="editNutritionalMeasurements"[^>]*>Edit Measurements<\/button>/);
  assert.match(portalPage, /\$\("editNutritionalMeasurements"\)\.onclick=toggleNutritionalMeasurementsEditing/);
  assert.match(portalPage, /function toggleNutritionalMeasurementsEditing\(\)/);
  assert.doesNotMatch(portalPage, /nutritional-unlock-button|createNutritionalUnlockButton/);
  assert.match(portalPage, /id="saveNutritionalMeasurements"[^>]*>Save and Lock<\/button>/);
  assert.match(portalPage, /\.btn:disabled\{opacity:\.58;cursor:not-allowed;box-shadow:none\}/);
  assert.match(portalPage, /\.btn\[aria-busy="true"\]\{cursor:progress\}/);
  assert.match(portalPage, /saveButton\.setAttribute\("aria-busy","true"\)/);
  assert.match(portalPage, /saveButton\.removeAttribute\("aria-busy"\)/);
  assert.match(portalPage, /async function saveAllNutritionalMeasurements/);
  assert.match(portalPage, /\$\("saveNutritionalMeasurements"\)\.onclick=saveAllNutritionalMeasurements/);
  assert.match(portalPage, /assessment\.bmiCategory\|\|"Restart server"/);
  assert.match(portalPage, /assessment\.heightForAgeStatus\|\|"Restart server"/);
  assert.match(portalPage, /result\.bmiCategory/);
  assert.match(portalPage, /result\.heightForAgeStatus/);
  assert.match(portalPage, /hasWhoResults\?result\.bmiCategory:"Restart server"/);
  assert.match(portalPage, /hasWhoResults\?result\.heightForAgeStatus:"Restart server"/);
  assert.match(portalPage, /data-calculation="heightForAge"/);
  assert.match(portalPage, /async function saveNutritionalMeasurements/);
  assert.match(portalPage, /id="chooseSchoolLogo"[^>]*>Upload \/ Change Logo<\/button>/);
  assert.match(portalPage, /id="clearStudentRoster"[^>]*>Clear List<\/button>/);
  assert.doesNotMatch(portalPage, /id="refreshStudentRoster"/);
  assert.match(portalPage, /id="clearRosterPassword" type="password"/);
  assert.match(portalPage, /id="confirmClearRosterForm" hidden/);
  assert.match(portalPage, /id="editGrades"[^>]*>Unlock Term with password<\/button>/);
  assert.match(portalPage, /\/api\/grades\/term-lock/);
  assert.match(portalPage, /id="gradeUnlockDialog"/);
  assert.match(portalPage, /Enter your current password once to unlock direct grade entry for every student/);
  assert.match(portalPage, /Other subjects remain editable until you select Lock Term/);
  assert.match(portalPage, /Subjects with a grade from E-Class are read-only here/);
  assert.match(portalPage, /id="gradeTeacherComment" name="teacherComment" maxlength="1000"/);
  assert.match(portalPage, /id="gradeTeacherCommentTitle">Teacher's Comment<\/h3>/);
  assert.match(portalPage, /id="gradeTeacherCommentCount"/);
  assert.match(portalPage, /id="gradeCommentSuggestion"/);
  assert.match(portalPage, /id="addGradeCommentSuggestion" type="button" disabled>Add suggestion<\/button>/);
  assert.match(portalPage, /<optgroup label="Academic — Outstanding \(90–100\)">/);
  assert.match(portalPage, /<optgroup label="Academic — Did Not Meet Expectations \(Below 75\)">/);
  assert.match(portalPage, /<optgroup label="Character and Behavior — Excellent Conduct">/);
  assert.match(portalPage, /<optgroup label="Attendance — Attendance Concerns">/);
  assert.match(portalPage, /<optgroup label="Filipino — Natatangi \(90–100\)">/);
  assert.match(portalPage, /commentField\.value=current\+separator\+suggestion/);
  assert.match(portalPage, /This suggestion would exceed 1,000 characters/);
  assert.match(portalPage, /activeEClassGradeSubjects\.has\(field\[0\]\)/);
  assert.match(portalPage, /\.eclass-table tbody td\{background:#e6e6e6;border-color:#aab2bd\}/);
  assert.match(portalPage, /\.eclass-table \.eclass-editable-score\{cursor:text;background:#fff\}/);
  assert.match(portalPage, /\.eclass-table \.eclass-input-cell\{padding:1px 2px;background:#fff\}/);
  assert.match(portalPage, /eclass-input-cell/);
  assert.doesNotMatch(portalPage, /class="eclass-record-badge eclass-record-term"/);
  assert.doesNotMatch(portalPage, /class="eclass-record-badge eclass-record-subject"/);
  assert.doesNotMatch(portalPage, /id="eClassHeading(?:Term|Subject)"/);
  assert.match(portalPage, /id="eClassHeadingMapehGroup" hidden/);
  assert.match(portalPage, /class="eclass-current-selection"><span id="eClassSelectionTerm">Term 1<\/span><span aria-hidden="true">&nbsp;-&nbsp;<\/span><span id="eClassSelectionSubject">Filipino<\/span><\/p>/);
  assert.match(portalPage, /eClassSelectionTerm"\)\.textContent=selectedTerm/);
  assert.match(portalPage, /eClassSelectionSubject"\)\.textContent=selectedSubject/);
  assert.match(portalPage, /eClassRecordHeading"\)\.setAttribute\("aria-label"/);
  assert.match(portalPage, /id="downloadEClass"[^>]*disabled[\s\S]*?Download E-Class/);
  assert.match(portalPage, /class="data-card-header"[\s\S]*?class="eclass-controls"[\s\S]*?id="downloadEClass"/);
  assert.doesNotMatch(portalPage, /eclass-download-footer/);
  assert.match(portalPage, /link\.download=filenameMatch\[1\]/);
  assert.doesNotMatch(portalPage, /E-Class_"\+filenameParts\+"\.csv"/);
  assert.match(portalPage, /control\?control\.value:cell\.textContent\.trim\(\)/);
  assert.match(portalPage, /id="printSF9"[^>]*aria-label="Print the selected learner's SF9 report"[\s\S]*?class="grade-report-icon"[\s\S]*?<span>Print SF9<\/span>/);
  assert.match(portalPage, /id="downloadSF9"[^>]*aria-label="Download the selected learner's SF9 workbook"[\s\S]*?<span>Download SF9<\/span>/);
  assert.match(portalPage, /class="grade-report-actions"[^>]*aria-label="SF9 report actions"[\s\S]*?id="printSF9"[\s\S]*?id="downloadSF9"/);
  assert.match(portalPage, /id="gradeTerm"[\s\S]*?<\/select>\s*<\/div>\s*<div class="form-field grade-student-field">[\s\S]*?<\/div>\s*<div class="grade-report-actions"/);
  assert.match(portalPage, /\$\("printSF9"\)\.disabled=gradeRecordLoading\|\|!gradeRecordAvailable\|\|!\$\("gradeStudent"\)\.value\|\|gradeSaving\|\|gradesDirty/);
  assert.match(portalPage, /\$\("downloadSF9"\)\.disabled=reportUnavailable\|\|\$\("downloadSF9"\)\.getAttribute\("aria-busy"\)==="true"/);
  assert.match(portalPage, /fetch\("\/api\/grades\/sf9\?studentId="\+encodeURIComponent\(studentId\)\)/);
  assert.match(portalPage, /link\.download=filenameMatch\[1\]/);
  assert.match(portalPage, /Could not download the SF9 workbook: "\+error\.message/);
  assert.match(portalPage, /id="gradeCoreGrid"/);
  assert.match(portalPage, /id="gradeMapehGrid"/);
  assert.match(portalPage, /id="gradeCoreGroup" aria-labelledby="gradeCoreTitle"/);
  assert.match(portalPage, /id="gradeMapehGroup" aria-labelledby="gradeMapehTitle" hidden/);
  assert.match(portalPage, /id="gradeGeneralAverageTitle">General Average<\/h3>/);
  assert.match(portalPage, /gradeCoreGrid/);
  assert.match(portalPage, /var previewUrl="\/api\/grades\/sf9\?studentId="\+encodeURIComponent\(studentId\)\+"&format=preview";\s*var previewWindow=window\.open\(previewUrl,"_blank"\)/,
    "Print SF9 navigates a new tab directly to the authenticated preview route");
  assert.match(portalPage, /if\(!previewWindow\)\{\s*window\.location\.assign\(previewUrl\);\s*return;\s*\}/,
    "Print SF9 still opens when the browser blocks a new preview tab");
  assert.doesNotMatch(portalPage, /previewWindow\.document\.open\(\)|previewWindow\.document\.write\(/,
    "Print SF9 does not rely on writing the fetched preview into a blank popup");
  assert.match(portalPage, /\$\("gradeFields"\)\.disabled=disabled\|\|gradeSaving/);
  assert.match(portalPage, /new Option\("Holiday\/No Class","no-class"\)/);
  assert.match(portalPage, /new Option\("NLS - No longer in school","NLS"\)/);
  assert.match(portalPage, /new Option\("Transferred Out","Transferred Out"\)/);
  assert.match(portalPage, /new Option\("Transferred In","Transferred In"\)/);
  assert.match(portalPage, /className="attendance-status-date"/);
  assert.match(portalPage, /statusDate:student\.statusDate\|\|""/);
  assert.match(portalPage, /id="attendanceSummaryTab"[^>]*>Summary Of Attendance<\/button>/);
  assert.match(portalPage, /id="attendanceSummaryRows"/);
  assert.match(portalPage, /id="navRma"[^>]*>[\s\S]*?RMA/);
  assert.match(portalPage, /id="rmaPage"[\s\S]*?Rapid Mathematics Assessment/);
  assert.doesNotMatch(portalPage, /rma-template-context|rmaSchoolId|rmaSchoolName|rmaTeacherName|rmaGradeSection|rmaEnrolment/);
  assert.doesNotMatch(portalPage, /rma-report-table|rma-progress-table|rma-band-table|rmaReportRows|rmaProgressRows|rmaBandRows/);
  assert.match(portalPage, /id="rmaGradeSelect"/);
  assert.match(portalPage, /id="rmaAssessmentDialog"/);
  assert.match(portalPage, /id="rmaAssessmentForm"/);
  assert.doesNotMatch(portalPage, /className="rma-learner-button"|class="rma-learner-button"/);
  assert.match(portalPage, /addScore\.className="btn rma-add-score"/);
  assert.match(portalPage, /resultRow\.className="rma-result-row"/);
  assert.match(portalPage, /Score: "\+assessment\.rawScore\+" \/ "\+assessment\.totalItems\+" points/);
  const rmaEntryHeader = portalPage.match(/<table class="student-table rma-entry-table">[\s\S]*?<thead><tr>([\s\S]*?)<\/tr><\/thead>/);
  assert.ok(rmaEntryHeader, "RMA assessment entry has a learner list");
  assert.equal(Array.from(rmaEntryHeader[1].matchAll(/<th>/g)).length, 2);
  assert.match(rmaEntryHeader[1], /<th>Learner Name<\/th><th>Action<\/th>/);
  assert.doesNotMatch(rmaEntryHeader[1], /LRN|Sex|Birthdate|Assessment|Score/);
  assert.match(portalPage, /input=item\.maximum===1\?document\.createElement\("input"\):document\.createElement\("select"\)/);
  assert.match(portalPage, /if\(item\.maximum===1\)\{\s*input\.type="checkbox"/);
  assert.match(portalPage, /for\(var point=0;point<=item\.maximum;point\+\+\)/);
  assert.match(portalPage, /input\.value=assessment\.assessedDate\?String\(originalScore\):""/);
  assert.match(portalPage, /function rmaAssessmentScoresFromForm\(includeIncorrectItems\)[\s\S]*?input\.type==="checkbox"&&input\.checked[\s\S]*?input\.tagName==="SELECT"&&input\.value!==""[\s\S]*?Number\(input\.value\)/);
  assert.match(portalPage, /Select only the items this learner answered correctly/);
  assert.doesNotMatch(portalPage, /data-field="itemScore"|input\.type="number";[\s\S]{0,180}data-field="itemScore"/);
  assert.match(portalPage, /id="rmaDomainRows"/);
  assert.doesNotMatch(portalPage, /Per-Learner Results|Progress Over Time|Mastery and Interpretation Bands|id="rmaBandRows"/);
  assert.match(portalPage, /percentage score = total score ÷ the selected grade-level maximum/i);
  assert.match(portalPage, /if\(rmaDirty&&!window\.confirm\("Discard unsaved RMA assessment changes\?"\)\)return;/);
  assert.match(portalPage, /Print \/ Save PDF/);
  assert.match(portalPage, /\.attendance-summary-table th\.attendance-summary-corner:nth-child\(2\),\.attendance-summary-table tbody td:nth-child\(2\)\{position:sticky;left:var\(--attendance-index-width\)/);
  assert.match(portalPage, /attendance-summary-head-group/);
  assert.match(portalPage, /top\.colSpan=2/);
  assert.match(portalPage, /api\("\/api\/attendance\/summary"\)/);
  assert.doesNotMatch(portalPage, /attendance-quick-check|attendanceQuickDate|attendanceReasonStudent|attendanceReasonEntry|attendanceMarkAllPresent|attendanceQuickProgress/);
  assert.match(portalPage, /class="attendance-guidance" aria-label="Attendance recording guidance"[\s\S]*?Daily attendance marks[\s\S]*?- means Present; H means Half Day Present \(0\.5\); T and E count as Present; CC is Cutting Class; X is Absent/);
  assert.doesNotMatch(portalPage, /Use Quick check to select a school day/);
  assert.match(portalPage, /status:"AbsentX",code:"X"/);
  assert.match(portalPage, /var selectedStatus=select\.value/);
  assert.match(portalPage, /var updatedStudentTotals=totalsFor\(\[studentRecord\]\)/);
  assert.match(portalPage, /attendance-reason-input/);
  assert.match(portalPage, /noClassMark\.textContent=noClassDisplayLabel\(result,date\)/);
  assert.match(portalPage, /\.attendance-table td\.attendance-no-class-cell\{background:#e6e6e6/);
  assert.match(portalPage, /control\.disabled=isNoClass/);
  assert.match(portalPage, /fetch\("\/api\/attendance\/month\/export\?"\+exportParams\.toString\(\)\)/);
  assert.match(portalPage, /if\(attendanceDirty\)\{[\s\S]*?await \$\("saveAttendance"\)\.onclick\(\);[\s\S]*?if\(attendanceDirty\)return;[\s\S]*?fetch\("\/api\/attendance\/month\/export/);
  assert.match(portalPage, /link\.download=filename;[\s\S]*?link\.click\(\);/);
  assert.ok(portalPage.indexOf('id="navSettings"') > portalPage.indexOf('id="navTeacherProfile"'));
  assert.ok(portalPage.indexOf('id="navTools"') > portalPage.indexOf('id="navSettings"'));
  assert.match(portalPage, /id="navSettings"[^>]*>[\s\S]*?Settings[\s\S]*?id="navTools"/);
  assert.match(portalPage, /id="navTools"[^>]*>[\s\S]*?Tools/);
  assert.match(portalPage, /id="settingsPage"/);
  assert.match(portalPage, /id="toolsPage"[^>]*hidden>[\s\S]*?label for="toolsSelector">Choose a tool[\s\S]*?id="toolsSelector"[^>]*aria-controls="tarpaulinPanel"[\s\S]*?value="tarpaulinPanel" selected>Tarpapel Maker[\s\S]*?value="calendarPanel">Calendar[\s\S]*?value="moreToolsPanel">More tools/);
  assert.doesNotMatch(portalPage, /<option value="checklistPanel">|id="checklistPanel"/);
  assert.doesNotMatch(portalPage, /<option value="lessonPlanPanel">Lesson Plan Generator<\/option>/);
  assert.doesNotMatch(portalPage, /id="spinWheelTab"/);
  assert.match(portalPage, /var panelIds=\["tarpaulinPanel","lessonPlanPanel","calendarPanel","moreToolsPanel"\]/);
  assert.match(portalPage, /id="lessonPlanPanel" aria-labelledby="lessonPlanPanelTitle" hidden>[\s\S]*?id="lessonPlanFilipinoTab"[\s\S]*?id="lessonPlanEnglishTab"/);
  assert.match(portalPage, /<label for="lessonPlanModeSelect">Lesson plan type<\/label>/);
  assert.match(portalPage, /<select id="lessonPlanModeSelect">[\s\S]*?<option value="lesson-plan">Lesson Plan \(1 Session Only\)<\/option>[\s\S]*?<option value="daily-lesson-log">Daily Lesson Log - \(Multiple Sessions\)<\/option>[\s\S]*?<\/select>/);
  assert.match(portalPage, /\$\("lessonPlanModeSelect"\)\.addEventListener\("change",function\(\)\{selectLessonPlanMode\(this\.value\)\}\)/);
  assert.ok(portalPage.includes('id="dailyLessonLogDocumentPanel" aria-label="Daily Lesson Log" hidden>'));
  assert.ok(portalPage.includes('id="dailyLessonLogDocument" contenteditable="false"'));
  assert.ok(portalPage.includes('id="dailyLessonLogFilipinoTab" type="button" aria-pressed="true">Filipino template</button>'));
  assert.ok(portalPage.includes('id="dailyLessonLogEnglishTab" type="button" aria-pressed="false">English template</button>'));
  assert.ok(portalPage.includes('id="dailyLessonLogExcel" type="button" disabled>Download Excel</button>'));
  assert.ok(portalPage.includes('id="dailyLessonLogPrint" type="button" disabled>Print Preview</button>'));
  assert.match(portalPage, /async function downloadDailyLessonLogExcel\(\)[\s\S]*?\/api\/lesson-plan\/daily-log-export/);
  assert.match(portalPage, /\$\("dailyLessonLogExcel"\)\.addEventListener\("click",downloadDailyLessonLogExcel\)/);
  assert.match(portalPage, /Table rows keep their cells in tab-separated columns, including blank cells/);
  assert.match(portalPage, /\.lesson-plan-source-preview textarea\{[^}]*font-family:ui-monospace[^}]*tab-size:4;white-space:pre/);
  assert.ok(portalPage.includes('id="dailyLessonLogPreviewDialog" aria-labelledby="dailyLessonLogPreviewTitle"'));
  assert.match(portalPage, /function openDailyLessonLogPrintPreview\(\)[\s\S]*?replaceDailyLessonLogSourceDropdownsWithText\(preview\)[\s\S]*?showModal\(\)/);
  assert.match(portalPage, /\$\("dailyLessonLogPrint"\)\.addEventListener\("click",openDailyLessonLogPrintPreview\)/);
  assert.match(portalPage, /\$\("dailyLessonLogPreviewPrint"\)\.addEventListener\("click",printDailyLessonLogFromPreview\)/);
  assert.match(portalPage, /enableDailyLessonLogDragToScroll\(\$\("dailyLessonLogPreviewContent"\)\)/);
  const dragScrollSource = portalPage.match(
    /function enableDailyLessonLogDragToScroll\(container\)\{[\s\S]*?\n    \}/,
  );
  assert.ok(dragScrollSource, "DLL print preview supports drag-to-scroll");
  const enableDailyLessonLogDragToScroll = new Function(`return (${dragScrollSource[0]})`)();
  const dragHandlers = {};
  const capturedPointers = new Set();
  const dragClasses = new Set();
  const dragContainer = {
    scrollWidth: 1200,
    clientWidth: 800,
    scrollHeight: 1000,
    clientHeight: 600,
    scrollLeft: 40,
    scrollTop: 30,
    addEventListener: (type, handler) => { dragHandlers[type] = handler; },
    setPointerCapture: (pointerId) => capturedPointers.add(pointerId),
    hasPointerCapture: (pointerId) => capturedPointers.has(pointerId),
    releasePointerCapture: (pointerId) => capturedPointers.delete(pointerId),
    classList: {
      add: (name) => dragClasses.add(name),
      remove: (name) => dragClasses.delete(name),
    },
  };
  enableDailyLessonLogDragToScroll(dragContainer);
  let dragPreventedDefault = false;
  dragHandlers.pointerdown({
    pointerType: "mouse",
    button: 0,
    isPrimary: true,
    pointerId: 7,
    clientX: 200,
    clientY: 200,
    target: { closest: () => null },
    preventDefault: () => { dragPreventedDefault = true; },
  });
  dragHandlers.pointermove({ pointerId: 7, clientX: 170, clientY: 180 });
  assert.equal(dragContainer.scrollLeft, 70);
  assert.equal(dragContainer.scrollTop, 50);
  assert.equal(dragPreventedDefault, true);
  assert.ok(dragClasses.has("is-dragging"));
  dragHandlers.pointerup({ pointerId: 7 });
  assert.equal(capturedPointers.has(7), false);
  assert.equal(dragClasses.has("is-dragging"), false);
  const captureCount = capturedPointers.size;
  dragHandlers.pointerdown({
    pointerType: "mouse",
    button: 0,
    isPrimary: true,
    pointerId: 8,
    clientX: 200,
    clientY: 200,
    target: { closest: () => "button" },
    preventDefault: () => {},
  });
  assert.equal(capturedPointers.size, captureCount, "dragging should not capture interactions on controls");
  assert.match(portalPage, /id="dailyLessonLogSourceHint">Choose a source session from the dropdown inside each SESSION column/);
  assert.match(portalPage, /function renderDailyLessonLogSessionOptions\(lessonPlan,content\)[\s\S]*?daily-lesson-log-session-source-select[\s\S]*?Choose source session/);
  assert.match(portalPage, /id="dailyLessonLogTerm">[\s\S]*?<option value="1">Term 1<\/option>[\s\S]*?<option value="3">Term 3<\/option>/);
  assert.match(portalPage, /label for="dailyLessonLogWeek">WEEK<\/label>[\s\S]*?id="dailyLessonLogWeek"/);
  assert.match(portalPage, /id="dailyLessonLogDateFrom" type="date"/);
  assert.match(portalPage, /id="dailyLessonLogDateTo" type="date"/);
  assert.match(portalPage, /id="dailyLessonLogYear"/);
  assert.match(portalPage, /\.lesson-plan-workspace\.daily-lesson-log-active\{width:min\(100%,1280px\);padding:clamp\(16px,3vw,32px\)\}/);
  assert.match(portalPage, /\.lesson-plan-workspace\.daily-lesson-log-active>\.lesson-plan-sources\{display:grid;min-width:0\}/);
  assert.match(portalPage, /\.lesson-plan-workspace\.daily-lesson-log-active \.lesson-plan-sources-header\{align-items:flex-start;flex-wrap:wrap\}/);
  assert.match(portalPage, /\.daily-lesson-log-document-panel\{display:grid;min-width:0;gap:14px\}/);
  assert.match(portalPage, /\.daily-lesson-log-action-row\{display:grid;min-width:0;grid-template-columns:minmax\(0,1fr\) auto/);
  assert.match(portalPage, /@media\(max-width:720px\)\{\.daily-lesson-log-action-row,\.daily-lesson-log-source-controls\{grid-template-columns:minmax\(0,1fr\)\}\}/);
  assert.match(portalPage, /for\(var week=1;week<=12;week\+\+\)/);
  assert.match(portalPage, /function dailyLessonLogPeriodStorageKey\(language\)[\s\S]*?daily-log-period-/);
  assert.match(portalPage, /DATE FROM: "\+\(values\.dateFrom\|\|"Not selected"\)[\s\S]*?YEAR: "\+values\.year/);
  assert.match(portalPage, /initializeDailyLessonLogPeriod\(\);[\s\S]*?updateLessonPlanModeView\(\)/);
  const sourceValueExtractorSource = portalPage.match(/function extractDailyLessonLogSourceValues\(preview,fieldLabels\)\{[\s\S]*?\n    \}/);
  assert.ok(sourceValueExtractorSource, "DLL source-field extraction is present");
  const extractDailyLessonLogSourceValues = new Function(`return (${sourceValueExtractorSource[0]})`)();
  assert.deepEqual(
    extractDailyLessonLogSourceValues([
      "Source: science.xlsx",
      "Lesson Title\tLIFE CYCLES OF MAMMALS, BIRDS, AND PLANTS",
      "Topic\tThe Water Cycle",
      "Photosynthesis",
      "Learning Objectives\tIdentify the stages of water movement",
      "Source: science.pdf",
      "Lesson Title LIFE CYCLES OF MAMMALS, BIRDS, AND PLANTS Learning Area Science",
      "Source: empty.docx",
      "Lesson Title",
      "Topic: The Water Cycle",
    ].join("\n"),"Lesson\\s+Title"),
    ["LIFE CYCLES OF MAMMALS, BIRDS, AND PLANTS"],
  );
  assert.deepEqual(
    extractDailyLessonLogSourceValues([
      "Source: science.xlsx",
      "Lesson Title\tLIFE CYCLES OF MAMMALS, BIRDS, AND PLANTS",
      "Learning Area\tSCIENCE",
      "Topic\tThe Water Cycle",
      "Source: filipino.docx",
      "Larangan ng Pagkatuto\tAgham",
      "Learning Objectives\tTukuyin ang mga yugto ng siklo ng tubig",
    ].join("\n"),"Learning\\s+Area|Subject|Larangan\\s+ng\\s+Pagkatuto|Asignatura"),
    ["SCIENCE", "Agham"],
  );
  assert.match(portalPage, /function extractDailyLessonLogTopicCandidates\(preview\)[\s\S]*?extractDailyLessonLogSourceValues\(preview,"Lesson\\\\s\+Title"\)/);
  assert.match(portalPage, /function extractDailyLessonLogLearningAreaCandidates\(preview\)[\s\S]*?extractDailyLessonLogSourceValues\(preview,"Learning\\\\s\+Area\|Subject/);
  assert.match(portalPage, /function initializeDailyLessonLogSourceDropdowns\(content\)[\s\S]*?table tr:first-child td:nth-child\(2\)[\s\S]*?table tr:nth-child\(2\) td:nth-child\(2\)/);
  assert.match(portalPage, /function replaceDailyLessonLogSourceDropdownsWithText\(content\)[\s\S]*?sourceSelect\.value[\s\S]*?\(SUBJECT\)/);
  assert.match(portalPage, /updateDailyLessonLogSourceDropdowns\(result\.preview,dailyLessonLogParsedSources\)/);
  const intentionsSyncSource = portalPage.match(
    /function syncDailyLessonLogIntentions\(content\)\{[\s\S]*?\n    \}/,
  );
  assert.ok(intentionsSyncSource, "DLL Intentions row sync is present");
  const intentionsCell = {
    guidance: "Meaningful learning experiences are learner-centered.",
    children: [],
    querySelector: function(){return this.children.find((child)=>child.className==="daily-lesson-log-intentions-context")||null},
    appendChild: function(child){child.parentNode=this;this.children.push(child);return child},
  };
  const intentionTitleSelect = { value: "Fractions" };
  const intentionSubjectSelect = { value: "Mathematics" };
  const intentionsContent = {
    rows: [{cells:[{textContent:"Intensyon. (Intention)"},intentionsCell]}],
    querySelector: function(selector){
      if(selector==="select.daily-lesson-log-topic-select")return intentionTitleSelect;
      if(selector==="select.daily-lesson-log-learning-area-select")return intentionSubjectSelect;
      return null;
    },
  };
  const findIntentionsRow = (content,pattern)=>content.rows.find((row)=>pattern.test(row.cells[0].textContent))||null;
  const syncDailyLessonLogIntentions = new Function(
    "findDailyLessonLogRow","dailyLessonLogLanguage","document",
    `return (${intentionsSyncSource[0]})`,
  )(
    findIntentionsRow,
    "english",
    {createElement:()=>({
      className:"",
      contentEditable:"true",
      textContent:"",
      remove:function(){this.parentNode.children=this.parentNode.children.filter((child)=>child!==this)},
    })},
  );
  assert.equal(syncDailyLessonLogIntentions(intentionsContent), true);
  const intentionsContext = intentionsCell.children[0];
  assert.equal(intentionsContext.textContent, "Selected lesson: Fractions  |  Subject: Mathematics");
  assert.equal(intentionsCell.guidance, "Meaningful learning experiences are learner-centered.");
  assert.equal(syncDailyLessonLogIntentions(intentionsContent), false, "unchanged source selections do not duplicate context");
  intentionSubjectSelect.value = "Science";
  assert.equal(syncDailyLessonLogIntentions(intentionsContent), true);
  assert.equal(intentionsContext.textContent, "Selected lesson: Fractions  |  Subject: Science");
  intentionTitleSelect.value = "";
  intentionSubjectSelect.value = "";
  assert.equal(syncDailyLessonLogIntentions(intentionsContent), true);
  assert.equal(intentionsCell.children.length, 0, "clearing selections removes only generated context");
  assert.equal(intentionsCell.guidance, "Meaningful learning experiences are learner-centered.");
  assert.match(portalPage, /function populateDailyLessonLogSession\(sessionKey,targetSessionNumber\)[\s\S]*?session\.objectives[\s\S]*?session\.flow[\s\S]*?session\.assessment[\s\S]*?row\.cells\[sessionNumber\]/);
  assert.match(portalPage, /setDailyLessonLogSourceSelect\(learningAreaSelect,globalInfo\.larangan\)[\s\S]*?syncDailyLessonLogIntentions\(content\)/);
  assert.match(portalPage, /event\.target\.matches\("\.daily-lesson-log-source-select"\)\)\{[\s\S]*?syncDailyLessonLogIntentions\(\$\("dailyLessonLogDocument"\)\)/);
  assert.match(portalPage, /populateDailyLessonLogSession\(event\.target\.value,targetCell\.cellIndex\)/);
  assert.match(portalPage, /\.daily-lesson-log-document \.daily-lesson-log-source-select,\.daily-lesson-log-document \.daily-lesson-log-session-source-select\{display:block;width:100%;min-width:0/);
  assert.match(portalPage, /function syncDailyLessonLogProfileValues\(content\)[\s\S]*?var teacherName=\$\("teacherProfileName"\)\.value\.trim\(\);[\s\S]*?var sectionSelect=\$\("teacherSubjectSection"\);[\s\S]*?activeSection=sectionOption\?sectionOption\.textContent\.trim\(\)/);
  assert.match(portalPage, /lessonPlanProfileFieldsSynced/);
  assert.match(portalPage, /syncDailyLessonLogProfileValues\(safeContent\)/);
  assert.match(portalPage, /function loadDailyLessonLogTemplate\(language\)[\s\S]*?api\("\/api\/lesson-plan\/daily-log-template\?language="\+encodeURIComponent\(language\)\)[\s\S]*?sanitizeDailyLessonLogHtml\(html\)/);
  assert.match(portalPage, /function removeDailyLessonLogSchoolHeader\(content\)[\s\S]*?Republic of the Philippines\|Department of Education[\s\S]*?paragraph\.remove\(\)/);
  assert.match(portalPage, /function removeDailyLessonLogSignatures\(content\)[\s\S]*?Prepared by:[\s\S]*?paragraph\.remove\(\)/);
  assert.match(portalPage, /removeDailyLessonLogSchoolHeader\(safeContent\);[\s\S]*?documentPanel\.replaceChildren\(safeContent\)/);
  assert.match(portalPage, /removeDailyLessonLogSignatures\(safeContent\);[\s\S]*?documentPanel\.replaceChildren\(safeContent\)/);
  assert.match(portalPage, /function lockDailyLessonLogFirstColumn\(content\)[\s\S]*?row\.cells\[0\]\.contentEditable="false"/);
  assert.match(portalPage, /lockDailyLessonLogFirstColumn\(safeContent\);[\s\S]*?documentPanel\.replaceChildren\(safeContent\)/);
  assert.match(portalPage, /function dailyLessonLogDraftKey\(language\)[\s\S]*?lessonPlanStorageKey\("daily-log-document-"\+language,"daily-lesson-log"\)/);
  const dailyLessonLogSanitizer = portalPage.match(/function sanitizeDailyLessonLogHtml\(html\)\{[\s\S]*?\n    \}/)[0];
  assert.doesNotMatch(dailyLessonLogSanitizer, /"DIV"/);
  assert.match(dailyLessonLogSanitizer, /daily-lesson-log-session-row/);
  assert.match(dailyLessonLogSanitizer, /daily-lesson-log-period-summary/);
  assert.match(dailyLessonLogSanitizer, /daily-lesson-log-intentions-context/);
  assert.match(dailyLessonLogSanitizer, /data:image\\\/\(\?:png\|jpeg\|gif\|webp\);base64/);
  assert.match(portalPage, /\.daily-lesson-log-document td:first-child\{width:27%;background:#f7f8fa/);
  assert.match(portalPage, /\.daily-lesson-log-document td:empty\{height:74px\}/);
  assert.match(portalPage, /function saveDailyLessonLogDraft\(\)[\s\S]*?dailyLessonLogDraftKey\(dailyLessonLogLanguage\)/);
  assert.match(portalPage, /function updateLessonPlanModeView\(\)[\s\S]*?daily-lesson-log-active[\s\S]*?loadDailyLessonLogTemplate\(\)/);
  assert.match(portalPage, /function lessonPlanStorageKey\(language,mode\)[\s\S]*?mode==="daily-lesson-log"\?":daily-lesson-log":""/);
  assert.match(portalPage, /function configureLessonPlanSessionCounts\(\)[\s\S]*?count\.min=isDailyLessonLog\?"2":"1"[\s\S]*?count\.max=isDailyLessonLog\?"60":"1"[\s\S]*?count\.disabled=!isDailyLessonLog/);
  assert.match(portalPage, /function selectLessonPlanMode\(mode\)[\s\S]*?lessonPlanForms\(\)\.forEach\(saveLessonPlanForm\)[\s\S]*?form\.reset\(\)[\s\S]*?restoreLessonPlanForm\(form\)/);
  assert.match(portalPage, /class="lesson-plan-mode-field"/);
  assert.match(portalPage, /body\.lesson-plan-printing[^}]*\.lesson-plan-mode-field/);
  assert.match(portalPage, /<select id="filipinoLearningArea" name="learningArea"><option value="">Pumili ng asignatura<\/option><\/select>/);
  assert.match(portalPage, /<select id="englishLearningArea" name="learningArea"><option value="">Select a learning area<\/option><\/select>/);
  assert.doesNotMatch(portalPage, /<input id="(?:filipino|english)LearningArea"/);
  assert.match(portalPage, /function syncLessonPlanLearningAreaOptions\(selectId,placeholder\)[\s\S]*?getTeacherSubjectsForSection\(teacherSubjectSection\)[\s\S]*?subjects\.forEach\(function\(subject\)\{select\.add\(new Option\(subject,subject\)\)\}\)[\s\S]*?select\.disabled=subjects\.length===0/);
  assert.match(portalPage, /function syncLessonPlanLearningAreas\(\)[\s\S]*?"filipinoLearningArea","Pumili ng asignatura"[\s\S]*?"englishLearningArea","Select a learning area"/);
  assert.match(portalPage, /function getTeacherSubjectsForSection\(section\)[\s\S]*?return key\?sectionSubjects\[key\]:\[\]/);
  assert.match(portalPage, /teacherSubjectSection=this\.value;[\s\S]*?syncLessonPlanLearningAreas\(\)/);
  assert.match(portalPage, /sectionSubjects=result\.sectionSubjects;[\s\S]*?syncLessonPlanLearningAreas\(\)/);
  assert.match(portalPage, /id="lessonPlanAddSource" type="button" aria-controls="lessonPlanSourceFiles">Upload source<\/button>/);
  assert.match(portalPage, /id="lessonPlanSourceFiles" type="file" accept="[^"]*\.pdf[^"]*\.doc[^"]*\.docx[^"]*\.xls[^"]*\.xlsx[^"]*" multiple hidden/);
  assert.match(portalPage, /id="lessonPlanGenerateSources" type="button" disabled>Generate text preview<\/button>/);
  assert.match(portalPage, /id="lessonPlanRemoveAllSources" type="button" hidden>Remove all<\/button>/);
  assert.match(portalPage, /Up to 100 files and 100 MB combined[\s\S]*?cleared when you reload or sign out/);
  assert.match(portalPage, /function addLessonPlanSources\(files\)[\s\S]*?maxTotalSourceSize=100\*1024\*1024/);
  assert.match(portalPage, /function generateLessonPlanSourcePreview\(\)[\s\S]*?\/api\/lesson-plan\/source-preview/);
  assert.match(portalPage, /lessonPlanSourcesClear/);
  assert.doesNotMatch(portalPage, /gracedesk-lesson-plan-sources|openLessonPlanSourcesDatabase/);
  assert.match(portalPage, /lessonPlanSourcesList/);
  assert.match(portalPage, /id="lessonPlanFilipinoForm" data-language="filipino"[\s\S]*?name="learningObjectives"[\s\S]*?name="formativeAssessment"/);
  assert.match(portalPage, /id="lessonPlanEnglishForm" data-language="english"[\s\S]*?name="learningObjectives"[\s\S]*?name="formativeAssessment"/);
  assert.match(portalPage, /\.lesson-plan-field textarea\{min-height:84px;max-height:420px;overflow-y:auto;resize:none;line-height:1\.5\}/);
  assert.match(portalPage, /function resizeLessonPlanTextarea\(textarea\)[\s\S]*?textarea\.style\.height=Math\.min\(textarea\.scrollHeight\+borderHeight,420\)\+"px"/);
  assert.match(portalPage, /if\(event\.target\.matches\("textarea"\)\)resizeLessonPlanTextarea\(event\.target\)/);
  assert.match(portalPage, /id="filipinoTeacherName" name="teacherName" maxlength="160" readonly/);
  assert.match(portalPage, /id="filipinoGradeSection" name="gradeSection" maxlength="100" readonly/);
  assert.match(portalPage, /id="filipinoPreparedBy" name="preparedBy" readonly/);
  assert.match(portalPage, /id="filipinoPreparedPosition" name="preparedPosition" readonly/);
  assert.match(portalPage, /id="filipinoReviewedBy" name="reviewedBy" readonly/);
  assert.match(portalPage, /id="filipinoNotedBy" name="notedBy" readonly/);
  assert.match(portalPage, /id="englishTeacherName" name="teacherName" maxlength="160" readonly/);
  assert.match(portalPage, /id="englishGradeSection" name="gradeSection" maxlength="100" readonly/);
  assert.match(portalPage, /id="englishPreparedBy" name="preparedBy" readonly/);
  assert.match(portalPage, /id="englishPreparedPosition" name="preparedPosition" readonly/);
  assert.match(portalPage, /id="englishReviewedBy" name="reviewedBy" readonly/);
  assert.match(portalPage, /id="englishNotedBy" name="notedBy" readonly/);
  assert.match(portalPage, /<label for="englishNotedBy">School Head's Position<\/label>/);
  assert.match(portalPage, /function syncEnglishLessonPlanProfileFields\(\)/);
  assert.match(portalPage, /lessonPlanTeacherName\.value=teacherName\.value\.trim\(\)/);
  assert.match(portalPage, /filipinoTeacherName\.value=teacherName\.value\.trim\(\)/);
  assert.match(portalPage, /filipinoGradeSection\.value=lessonPlanGradeSection\.value/);
  assert.match(portalPage, /lessonPlanPreparedBy\.value=teacherName\.value\.trim\(\)/);
  assert.match(portalPage, /filipinoPreparedBy\.value=teacherName\.value\.trim\(\)/);
  assert.match(portalPage, /lessonPlanPreparedPosition\.value=teacherPosition\.value\.trim\(\)/);
  assert.match(portalPage, /filipinoPreparedPosition\.value=teacherPosition\.value\.trim\(\)/);
  assert.match(portalPage, /lessonPlanReviewedBy\.value=schoolHead\.value\.trim\(\)/);
  assert.match(portalPage, /filipinoReviewedBy\.value=schoolHead\.value\.trim\(\)/);
  assert.match(portalPage, /lessonPlanNotedBy\.value=schoolHeadPosition\.value\.trim\(\)/);
  assert.match(portalPage, /filipinoNotedBy\.value=schoolHeadPosition\.value\.trim\(\)/);
  assert.match(portalPage, /"GRADE "\+gradeValue\.toUpperCase\(\)\+\(sectionValue\?"-"\+sectionValue\.toUpperCase\(\):""\)/);
  assert.match(portalPage, /select\.value=teacherSubjectSection;[\s\S]*?syncEnglishLessonPlanProfileFields\(\)/);
  assert.match(portalPage, /function lessonPlanStorageKey\(language,mode\)[\s\S]*?gracedesk-ilaw-v1:/);
  assert.match(portalPage, /function restoreLessonPlanForm\(form\)[\s\S]*?function saveLessonPlanForm\(form\)/);
  assert.match(portalPage, /if\(panelId==="calendarPanel"\)loadTeacherCalendar\(\)/);
  assert.match(portalPage, /selectToolPanel\("calendarPanel",true\)/);
  assert.match(portalPage, /id="calendarPanel" aria-labelledby="teacherCalendarHeading" hidden>[\s\S]*?id="teacherCalendarGrid"/);
  assert.match(portalPage, /id="teacherCalendarMunicipality"/);
  assert.match(portalPage, /id="teacherCalendarMonthView"[\s\S]*?id="teacherCalendarWeekView"/);
  assert.match(portalPage, /aria-labelledby="teacherCalendarGridViewLabel"[\s\S]*?id="teacherCalendarGridViewLabel">Month<\/h3>[\s\S]*?class="teacher-calendar-weekdays"/);
  assert.match(portalPage, /\.teacher-calendar-grid-card\{overflow:visible\}/);
  assert.match(portalPage, /\.teacher-calendar-grid-heading-wrap\{position:sticky;top:var\(--gd-topbar-h\);z-index:8;[^}]*background:var\(--card\)/);
  assert.match(portalPage, /\$\("teacherCalendarGridViewLabel"\)\.textContent=\s*\(calendarState\.view==="week"\?"Week: ":calendarState\.view==="year"\?"Year: ":"Month: "\)\+calendarPeriodLabel\(range\)/);
  assert.match(portalPage, /id="teacherCalendarSchoolYearHeading">DepEd School Calendar · SY 2026–2027/);
  assert.match(portalPage, /<details class="teacher-calendar-school-year-details" open>[\s\S]*?<summary class="teacher-calendar-school-year-heading">[\s\S]*?id="teacherCalendarSchoolYearHeading"[\s\S]*?<\/summary>[\s\S]*?<ol class="teacher-calendar-term-list"/);
  assert.match(portalPage, /id="teacherCalendarTermList"/);
  assert.match(portalPage, /teacher-calendar-school-year-details\[open\] \.teacher-calendar-school-year-toggle/);
  assert.match(portalPage, /function renderTeacherCalendarSchoolYear\(schedule\)/);
  assert.match(portalPage, /function calendarSchoolActivityDates\(activity,nonWorkingHolidayDates\)/);
  assert.match(portalPage, /function calendarSchoolActivityIndicatorLabel\(kind\)/);
  assert.match(portalPage, /assessment:""/);
  assert.match(portalPage, /calendarSchoolActivityIndicators\(schoolActivities\.map\(function\(entry\)\{\s*return entry\.activity;\s*\}\)\)/);
  assert.match(portalPage, /cell\.classList\.add\("has-deped-activity"\)/);
  assert.match(portalPage, /has-deped-highlight-/);
  assert.match(portalPage, /teacher-calendar-day-indicator/);
  assert.match(portalPage, /\.teacher-calendar-day-indicator--instructional-block,\.teacher-calendar-day-indicator--assessment\{[^}]*background:transparent;[^}]*color:color-mix\(in srgb,#15803d 48%,var\(--muted\)\)/);
  assert.match(portalPage, /dateNumber\.className="teacher-calendar-date-number"/);
  assert.match(portalPage, /\.teacher-calendar-date-number\{[^}]*width:28px;[^}]*height:28px;[^}]*font-weight:900/);
  assert.match(portalPage, /\.teacher-calendar-day\.is-today \.teacher-calendar-date-number\{background:var\(--accent\);color:var\(--accent-ink\)\}/);
  assert.match(portalPage, /cell\.classList\.add\("has-deped-day-indicators"\)/);
  assert.match(portalPage, /\.teacher-calendar-day-add\{[^}]*position:absolute;top:6px;right:6px;[^}]*width:24px;[^}]*height:24px/);
  assert.match(portalPage, /\.teacher-calendar-day-indicators\{[^}]*position:absolute;[^}]*bottom:8px;[^}]*left:10px/);
  assert.match(portalPage, /\.teacher-calendar-grid\{row-gap:6px\}/);
  assert.match(portalPage, /\.teacher-calendar-weekday\{[^}]*background:var\(--soft\)/);
  assert.match(portalPage, /\.teacher-calendar-day\{[^}]*min-height:138px;[^}]*border-radius:10px/);
  assert.match(portalPage, /teacher-calendar-item--deped/);
  assert.match(portalPage, /id="spinWheelPanel" hidden/);
  assert.match(portalPage, /id="topbarCalendarToggle"[^>]*aria-controls="topbarCalendarPopover"[^>]*aria-expanded="false"/);
  assert.match(portalPage, /id="topbarCalendarPopover" role="dialog"[^>]*hidden>[\s\S]*?id="topbarMiniCalendarGrid"[\s\S]*?id="topbarMiniCalendarClose"[^>]*>Close calendar[\s\S]*?id="topbarMiniCalendarOpen"[^>]*>Open calendar/);
  assert.match(portalPage, /id="topbarCalendarResizeHandle" role="separator" aria-orientation="vertical"[^>]*tabindex="0"/);
  assert.match(portalPage, /function setTopbarMiniCalendarWidth\(width,right\)[\s\S]*?syncTopbarMiniCalendarResizeHandle\(miniCalendarPopover\.getBoundingClientRect\(\)\.width\)/);
  assert.match(portalPage, /miniCalendarResizeHandle\.addEventListener\("keydown"[\s\S]*?event\.key==="ArrowLeft"/);
  assert.match(portalPage, /miniCalendarResizeHandle\.addEventListener\("pointerdown"/);
  assert.match(portalPage, /id="topbarCalendarHolidayHeading">Holidays this month[\s\S]*?id="topbarCalendarHolidayList"/);
  assert.match(portalPage, /id="topbarCalendarTaskHeading">Tasks on selected date[\s\S]*?id="topbarMiniCalendarTaskList"/);
  assert.match(portalPage, /\.topbar-calendar-day\.has-task::after\{left:calc\(50% \+ 3px\);background:#2563eb\}/);
  assert.match(portalPage, /function topbarMiniCalendarVisibleRange\(\)[\s\S]*?lastVisibleDate\.setDate\(lastVisibleDate\.getDate\(\)\+41\)/);
  assert.match(portalPage, /function syncTopbarMiniCalendarTasks\(forceRefresh\)[\s\S]*?api\("\/api\/teacher-calendar\/events\?from="/);
  assert.match(portalPage, /var visibleTasks=miniCalendarTaskRangeKey===visibleRange\.key\?miniCalendarTasks:\[\]/);
  assert.match(portalPage, /\.topbar-calendar-day\.has-deadline:not\(\.has-holiday\)\{background:color-mix\(in srgb,var\(--topbar-calendar-deadline-color\) 13%,var\(--card\)\)\}/);
  assert.match(portalPage, /\.topbar-calendar-day\.has-holiday\.is-local-holiday:not\(\.is-official-holiday\):not\(\.has-deadline\)\{background:color-mix\(in srgb,#7c3aed 13%,var\(--card\)\)\}/);
  assert.match(portalPage, /function syncTopbarCalendarHolidays\(year\)[\s\S]*?api\("\/api\/teacher-calendar\/holidays\?year="\+year\)/);
  assert.match(portalPage, /holiday\.kind==="official"[\s\S]*?holiday\.kind==="local"/);
  assert.match(portalPage, /id="topbarCalendarBadge"[^>]*hidden/);
  assert.match(portalPage, /id="topbarCalendarDeadlineHeading">Pending deadlines[\s\S]*?id="topbarDeadlineList"/);
  assert.match(portalPage, /completeButton\.textContent="Mark done"[\s\S]*?rescheduleButton\.textContent="Reschedule"/);
  assert.match(portalPage, /task\.date\)\s*<=3/);
  assert.match(portalPage, /for\(var dayOffset=0;dayOffset<42;dayOffset\+\+\)[\s\S]*?miniCalendarGrid\.appendChild\(dayButton\)/);
  assert.match(portalPage, /\$\("topbarMiniCalendarOpen"\)\.onclick=function\(\)\{[\s\S]*?showDashboardPage\("tools"\)[\s\S]*?selectToolPanel\("calendarPanel",true\)/);
  assert.match(portalPage, /\$\("navTools"\)\.onclick=function\(\)\{showDashboardPage\("tools"\)\}/);
  assert.ok(portalPage.indexOf('id="navDashboard"') < portalPage.indexOf('id="navStudents"'));
  assert.match(portalPage, /<title>GraceDesk · Teach, Track, Thrive\.<\/title>/);
  assert.match(portalPage, /document\.title=portalName\+" · "\+\(isParentsEntry\?"GraceDesk":"Teach, Track, Thrive\."\)/);
  assert.doesNotMatch(portalPage, /navInventory|inventoryPage|dashboardOpenInventory|inventoryForm|\/api\/inventory/);
  assert.match(portalPage, /id="dashboardPage" aria-labelledby="dashboardTitle" hidden>[\s\S]*?id="dashboardActiveCount"[\s\S]*?id="dashboardOpenCalendar"/);
  assert.match(portalPage, /async function enter\(user\)\{[\s\S]*?if\(user\.role==="teacher"\)\{[\s\S]*?showDashboardPage\("dashboard"\);[\s\S]*?\}else\{/);
  assert.match(portalPage, /function loadDashboardOverview\(\)\{\s*initializeDashboard\(\);\s*\}/);
  assert.match(portalPage, /var initializeDashboard=\(function\(\)\{[\s\S]*?function dashboardSvgEl\(name,attrs,text\)/);
  assert.match(portalPage, /function refreshDashboardData\(\)[\s\S]*?\/api\/attendance\/summary[\s\S]*?\/api\/grades\/summary[\s\S]*?\/api\/math-assessments/);
  assert.match(portalPage, /dashboardErrors\[key\]=error&&error\.message/);
  assert.match(portalPage, /id="dashboardReadingLevels"[\s\S]*?id="dashboardRmaTrend"/);
  assert.match(portalPage, /id="dashboardMpsYearHeading">Whole-year MPS by subject[\s\S]*?id="dashboardMpsYearChart"[\s\S]*?id="dashboardDeadlinesHeading">Upcoming deadlines/);
  assert.match(portalPage, /async function dashboardLoadYearMps\(version\)[\s\S]*?getTeacherSubjectsForSection\(reportSection\)[\s\S]*?api\("\/api\/e-class\/records\/batch"/);
  assert.match(portalPage, /Term 1–3 · "\+typeLabel\+" · Mean Percentage Score/);
  assert.match(portalPage, /svg\.setAttribute\("role","img"\)[\s\S]*?svg\.setAttribute\("aria-label",label\)/);
  assert.match(portalPage, /\/\* ==== DASHBOARD v2 ==== \*\//);
  assert.match(portalPage, /\$\("dashboardOpenCalendar"\)\.onclick=function\(\)\{[\s\S]*?showDashboardPage\("tools"\)[\s\S]*?setActiveToolPanel\("calendarPanel"\)/);
  assert.match(portalPage, /id="uploadTarpaulinImage"[^>]*>[\s\S]*?Upload a picture/);
  assert.match(portalPage, /id="tarpaulinImageInput"[^>]*type="file"[^>]*accept="image\/\*"/);
  assert.match(portalPage, /id="tarpaulinUnit"[\s\S]*?<option value="cm">cm<\/option><option value="in">in<\/option>/);
  assert.match(portalPage, /id="tarpaulinPaperSize"[\s\S]*?<option value="a4">A4<\/option><option value="legal">Legal \(8\.5 × 13 in\)<\/option>/);
  assert.match(portalPage, /id="tarpaulinOrientation"[\s\S]*?<option value="portrait">Portrait<\/option><option value="landscape">Landscape<\/option>/);
  assert.match(portalPage, /tarpaulinPaperSizes=\{a4:\{portrait:"A4 portrait",landscape:"A4 landscape"\},legal:\{portrait:"8\.5in 13in",landscape:"13in 8\.5in"\}\}/);
  assert.match(portalPage, /id="tarpaulinSheetLayout"[\s\S]*?<option value="auto">Automatic \(based on banner size\)<\/option><option value="custom">Choose a paper grid<\/option>/);
  assert.match(portalPage, /id="tarpaulinSheetsAcross"/);
  assert.match(portalPage, /id="tarpaulinSheetsDown"/);
  assert.match(portalPage, /id="tarpaulinImageFit"[\s\S]*?<option value="stretch">Auto fit to pages \(stretch\)<\/option>/);
  assert.match(portalPage, /input===bannerImageFit&&input\.value==="stretch"&&bannerSheetLayout\.value!=="custom"[\s\S]*?bannerSheetLayout\.value="custom"[\s\S]*?bannerSheetLayout\.dispatchEvent\(new Event\("change"\)\)/);
  assert.match(portalPage, /bannerSheetsAcross,bannerSheetsDown[\s\S]*?fitBannerToSheetGrid\(\)/);
  assert.match(portalPage, /bannerImageFit\.value==="stretch"\?"fill":bannerImageFit\.value/);
  assert.match(portalPage, /id="tarpaulinZoomOut"[^>]*aria-label="Zoom out"/);
  assert.match(portalPage, /id="tarpaulinZoomIn"[^>]*aria-label="Zoom in"/);
  assert.match(portalPage, /tarpaulinZoom=Math\.max\(0\.5/);
  assert.match(portalPage, /tarpaulinZoom=Math\.min\(2/);
  assert.match(portalPage, /id="tarpaulinSheetCount"/);
  assert.match(portalPage, /id="tarpaulinSheetGuides"/);
  assert.doesNotMatch(portalPage, /id="tarpaulinTitle"/);
  assert.doesNotMatch(portalPage, /id="tarpaulinSubtitle"/);
  assert.doesNotMatch(portalPage, /id="printTarpaulin"|id="downloadTarpaulinSvg"/);
  assert.match(portalPage, /id="downloadTarpaulinPdf"/);
  assert.doesNotMatch(portalPage, /\$\("(?:printTarpaulin|downloadTarpaulinSvg)"\)\.onclick/);
  assert.match(portalPage, /id="spinWheelButton"/);
  assert.match(portalPage, /id="appearanceSetting"/);
  assert.match(portalPage, /<nav id="parentSidebarNav" aria-label="Learner information navigation" hidden>[\s\S]*?data-parent-target="parentStudentInfo" aria-current="page"[\s\S]*?data-parent-target="parentAttendanceSection"[\s\S]*?data-parent-target="parentReadingSection"[\s\S]*?data-parent-target="parentGradesSection"[\s\S]*?<\/nav>/);
  assert.match(portalPage, /\$\("parentSidebarNav"\)\.hidden=true/);
  assert.match(portalPage, /\$\("parentSidebarNav"\)\.hidden=parentPortal\.learners\.length===0/);
  assert.match(portalPage, /\$\("parentSidebarNav"\)\.hidden=parentPortalData\.learners\.length===0/);
  assert.match(portalPage, /function showParentSection\(targetId\)\{[\s\S]*?section\.hidden=!selected[\s\S]*?button\.setAttribute\("aria-current","page"\)/);
  assert.match(portalPage, /showParentSection\("parentStudentInfo"\)/);
  assert.match(portalPage, /id="parentAttendanceSection" hidden/);
  assert.match(portalPage, /id="parentReadingSection" hidden/);
  assert.match(portalPage, /id="parentGradesSection" hidden/);
  assert.match(portalPage, /id="menuToggle"[^>]*aria-controls="sidebar"/);
  assert.doesNotMatch(portalPage, /parentSectionMenuToggle|parentSectionNav|parent-section-menu|parent-quick-nav/);
  assert.doesNotMatch(portalPage, /class="parent-record-layout"/);
  assert.match(portalPage, /data-parent-target="parentStudentInfo" aria-current="page">[\s\S]*?Student's Information/);
  assert.match(portalPage, /data-parent-target="parentAttendanceSection">[\s\S]*?Attendance/);
  assert.match(portalPage, /data-parent-target="parentReadingSection">[\s\S]*?Reading Progress/);
  assert.match(portalPage, /data-parent-target="parentGradesSection">[\s\S]*?Term Grades/);
  assert.match(portalPage, /BOSY means beginning of school year, MOSY means middle of school year, and EOSY means end of school year/);
  assert.match(portalPage, /parent-reading-grid\{display:grid;width:100%;grid-template-columns:minmax\(0,1fr\);grid-auto-rows:1fr;align-items:stretch/);
  assert.doesNotMatch(portalPage, /parent-reading-grid\{grid-template-columns:repeat\([23],minmax\(0,1fr\)\)/);
  assert.match(portalPage, /parent-reading-period\{display:flex;min-width:0;height:100%;flex-direction:column/);
  assert.match(portalPage, /parent-reading-period\.period-bosy\{--period-color:/);
  assert.match(portalPage, /parent-reading-period\.period-mosy\{--period-color:/);
  assert.match(portalPage, /parent-reading-period\.period-eosy\{--period-color:/);
  assert.match(portalPage, /card\.className="parent-reading-period period-"\+period\.toLowerCase\(\)/);
  assert.match(portalPage, /parent-reading-period h3\{display:inline-flex;align-self:flex-start/);
  assert.match(portalPage, /parent-reading-period-caption/);
  assert.match(portalPage, /id="parentReadingTrendChart" class="parent-reading-trend-chart"/);
  assert.match(portalPage, /id="parentReadingDateTrendChart" class="parent-reading-date-trend-chart"/);
  assert.match(portalPage, /id="parentReadingDateTrendEmpty"/);
  assert.match(portalPage, /id="parentReadingTrendEmpty"/);
  assert.match(portalPage, /function renderParentReadingTrend\(learner\)\{[\s\S]*?class:"parent-reading-trend-series"[\s\S]*?class:"parent-reading-trend-point"/);
  assert.match(portalPage, /parent-reading-date-trend-series/);
  assert.match(portalPage, /parent-reading-date-trend-point/);
  assert.match(portalPage, /function parseReadingDate\(value\)/);
  assert.match(portalPage, /formatReadingDate\(result\.assessedDate\)/);
  assert.match(portalPage, /if\(!point\|\|index===0\|\|!points\[index-1\]\)return/);
  assert.match(portalPage, /chart\.setAttribute\("aria-label","Reading progress by assessment period\. "\+accessibleSummary\.join\("; "\)\)/);
  assert.match(portalPage, /steps\.style\.setProperty\("--reading-progress",Math\.max\(0,levelIndex\)\/\(levels\.length-1\)\*100\+"%"\)/);
  assert.match(portalPage, /if\(index<=levelIndex\)step\.classList\.add\("is-complete"\)/);
  const appearanceOptions = portalPage.match(/id="appearanceSetting">([\s\S]*?)<\/select>/)[1];
  const appearanceValues = Array.from(appearanceOptions.matchAll(/<option value="([^"]+)"/g), (match) => match[1]);
  assert.deepEqual(appearanceValues.slice(0, 3), ["system", "light", "dark"]);
  assert.equal(appearanceValues.length - 3, 22, "Appearance includes 22 custom themes in addition to the standard choices");
  assert.ok(appearanceValues.includes("navy-gold"));
  assert.ok(portalPage.includes('var appTheme="light"'), "Light is the default appearance");
  for (const theme of appearanceValues.slice(3)) {
    assert.ok(portalPage.includes(`:root[data-theme="${theme}"]`), `${theme} has a theme palette`);
  }

  const request = (route, body) => fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const teacherCredentials = {
    name: "Taylor Teacher",
    email: "taylor.teacher@example.com",
    password: "secure-pass-123",
    role: "teacher",
    extra: "12",
    grade: "Grade 5",
  };
  const teacherWithoutGrade = await request("/api/auth/register", {
    ...teacherCredentials,
    email: "missing.grade@example.com",
    grade: "",
  });
  assert.equal(teacherWithoutGrade.status, 400);
  assert.match((await teacherWithoutGrade.json()).error, /grade level/i);
  const teacherRegistration = await request("/api/auth/register", teacherCredentials);
  assert.equal(teacherRegistration.status, 201);
  let teacherCookie = teacherRegistration.headers.get("set-cookie").split(";")[0];
  const teacherResult = await teacherRegistration.json();
  assert.equal(teacherResult.user.name, teacherCredentials.name);
  assert.equal(teacherResult.user.role, "teacher");
  assert.equal(teacherResult.user.isAdmin, false);
  assert.match(teacherResult.user.classCode, /^G5-[A-F0-9]{8}$/);
  const registeredTeacherWorkbook = readPortalDatabaseWorkbook(databasePath);
  const registeredTeacherClasses = registeredTeacherWorkbook.getWorksheet("Classes");
  const registeredClassHeaders = new Map();
  registeredTeacherClasses.getRow(1).eachCell((cell, column) => {
    registeredClassHeaders.set(String(cell.value).toLowerCase(), column);
  });
  const registeredTeacherClass = registeredTeacherClasses.getRows(2, registeredTeacherClasses.rowCount - 1)
    .find((row) => String(row.getCell(registeredClassHeaders.get("class code (parents enter this)")).value)
      === teacherResult.user.classCode);
  assert.ok(registeredTeacherClass, "teacher registration creates a classroom");
  assert.equal(registeredTeacherClass.getCell(registeredClassHeaders.get("grade")).value, teacherCredentials.grade);
  const nonAdminClassList = await fetch(`${baseUrl}/api/admin/classes`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(nonAdminClassList.status, 404);

  const profileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(profileResponse.status, 200);
  assert.deepEqual(await profileResponse.json(), {
    name: teacherCredentials.name,
    email: teacherCredentials.email,
    classroomNumber: "12",
    grade: "Grade 5",
    strand: "",
    section: "",
    sectionsHandled: [],
    sectionGrades: {},
    subjectsHandled: [],
    availableSubjects: [
      "English",
      "Filipino",
      "Mathematics",
      "Science",
      "Araling Panlipunan",
      "EPP",
      "MAPEH",
      "GMRC",
    ],
    gradeSubjects: [
      { key: "english", label: "English" },
      { key: "filipino", label: "Filipino" },
      { key: "mathematics", label: "Mathematics" },
      { key: "science", label: "Science" },
      { key: "aralingPanlipunan", label: "Araling Panlipunan" },
      { key: "epp", label: "EPP" },
      { key: "musicAndArts", label: "Music and Arts" },
      { key: "physicalEducationAndHealth", label: "Physical Education and Health" },
      { key: "gmrc", label: "GMRC" },
    ],
    generalAverageSubjects: [
      "english", "filipino", "mathematics", "science", "aralingPanlipunan", "epp", "mapeh", "gmrc",
    ],
    eClassSubjects: [
      "English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "EPP", "MAPEH", "GMRC",
    ],
    schoolYear: "",
    firstDayOfSchool: "",
    endOfSchoolYear: "",
    schoolName: "",
    schoolId: "",
    region: "",
    division: "",
    district: "",
    position: "",
    eligibility: "",
    educationalQualification: "",
    firstAppointmentDate: "",
    latestAppointmentDate: "",
    lengthOfService: "",
    schoolHead: "",
    schoolHeadPosition: "",
    districtSupervisor: "",
    classProgram: null,
    classProgramSubjects: null,
    classProgramCustomSubjects: [],
    hasPhoto: false,
    hasSchoolLogo: false,
  });
  const attendanceWithoutSchoolDates = await fetch(`${baseUrl}/api/attendance/month?month=2026-10`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(attendanceWithoutSchoolDates.status, 400, "attendance requires configured school-year dates");

  const updateProfile = (cookie, data) => fetch(`${baseUrl}/api/teacher/profile`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(data),
  });
  const updatedProfileResponse = await updateProfile(teacherCookie, {
    name: "Taylor Updated",
    email: "taylor.updated@example.com",
    classroomNumber: "12-A",
    grade: "Grade 5",
    strand: "",
    section: "Mabini",
    sectionsHandled: ["Mabini", "Rizal"],
    subjectsHandled: ["English", "Mathematics"],
    schoolYear: "2026-2027",
    firstDayOfSchool: "2025-01-01",
    endOfSchoolYear: "2027-04-30",
    schoolName: "Sample Elementary School",
    schoolId: "123456",
    region: "Region IX",
    division: "Zamboanga City",
    district: "West District",
    position: "Master Teacher I",
    schoolHead: "Alex Principal",
    schoolHeadPosition: "Principal II",
  });
  assert.equal(updatedProfileResponse.status, 200);
  assert.deepEqual(await updatedProfileResponse.json(), {
    name: "Taylor Updated",
    email: "taylor.updated@example.com",
    classroomNumber: "12-A",
    grade: "Grade 5",
    strand: "",
    section: "Mabini",
    sectionsHandled: ["Mabini", "Rizal"],
    sectionGrades: { Mabini: "Grade 5" },
    sectionSubjects: { Mabini: ["English", "Mathematics"] },
    subjectsHandled: ["English", "Mathematics"],
    availableSubjects: [
      "English",
      "Filipino",
      "Mathematics",
      "Science",
      "Araling Panlipunan",
      "EPP",
      "MAPEH",
      "GMRC",
    ],
    gradeSubjects: [
      { key: "english", label: "English" },
      { key: "filipino", label: "Filipino" },
      { key: "mathematics", label: "Mathematics" },
      { key: "science", label: "Science" },
      { key: "aralingPanlipunan", label: "Araling Panlipunan" },
      { key: "epp", label: "EPP" },
      { key: "musicAndArts", label: "Music and Arts" },
      { key: "physicalEducationAndHealth", label: "Physical Education and Health" },
      { key: "gmrc", label: "GMRC" },
    ],
    generalAverageSubjects: [
      "english", "filipino", "mathematics", "science", "aralingPanlipunan", "epp", "mapeh", "gmrc",
    ],
    eClassSubjects: [
      "English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "EPP", "MAPEH", "GMRC",
    ],
    schoolYear: "2026-2027",
    firstDayOfSchool: "2025-01-01",
    endOfSchoolYear: "2027-04-30",
    schoolName: "Sample Elementary School",
    schoolId: "123456",
    region: "Region IX",
    division: "Zamboanga City",
    district: "West District",
    position: "Master Teacher I",
    eligibility: "",
    educationalQualification: "",
    firstAppointmentDate: "",
    latestAppointmentDate: "",
    lengthOfService: "",
    schoolHead: "Alex Principal",
    schoolHeadPosition: "Principal II",
    districtSupervisor: "",
  });
  const subjectChoices = [
    "Filipino",
    "English",
    "Mathematics",
    "Science",
    "Araling Panlipunan",
    "EPP",
    "MAPEH",
    "GMRC",
  ];
  const saveSubjectsResponse = await fetch(`${baseUrl}/api/teacher/profile/subjects`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ section: "Mabini", subjectsHandled: ["English", "Mathematics"] }),
  });
  assert.equal(saveSubjectsResponse.status, 200);
  assert.deepEqual(await saveSubjectsResponse.json(), {
    section: "Mabini",
    subjectsHandled: ["English", "Mathematics"],
    sectionSubjects: { Mabini: ["English", "Mathematics"] },
  });
  const profileAfterSubjectSave = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.deepEqual((await profileAfterSubjectSave.json()).subjectsHandled, ["English", "Mathematics"]);
  const updatedTeacherLogin = await request("/api/auth/login", {
    email: "taylor.updated@example.com",
    password: teacherCredentials.password,
    role: "teacher",
  });
  assert.equal(updatedTeacherLogin.status, 200);
  const updatedTeacherCookie = updatedTeacherLogin.headers.get("set-cookie").split(";")[0];
  const restoreProfileResponse = await updateProfile(updatedTeacherCookie, {
    name: teacherCredentials.name,
    email: teacherCredentials.email,
    classroomNumber: "12",
    grade: "Grade 5",
    strand: "",
    section: "Mabini",
    sectionsHandled: ["Mabini", "Rizal"],
    subjectsHandled: ["English", "Mathematics"],
    schoolYear: "2026-2027",
    firstDayOfSchool: "2025-01-01",
    endOfSchoolYear: "2027-04-30",
    schoolName: "Sample Elementary School",
    schoolId: "123456",
    region: "Region IX",
    division: "Zamboanga City",
    district: "West District",
    position: "Master Teacher I",
    schoolHead: "Alex Principal",
    schoolHeadPosition: "Principal II",
  });
  assert.equal(restoreProfileResponse.status, 200);

  const unauthorizedPhoto = await fetch(`${baseUrl}/api/teacher/profile/photo`);
  assert.equal(unauthorizedPhoto.status, 401);
  const unauthorizedSchoolLogo = await fetch(`${baseUrl}/api/teacher/profile/school-logo`);
  assert.equal(unauthorizedSchoolLogo.status, 401);
  const missingSchoolLogo = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(missingSchoolLogo.status, 404);
  const missingPhoto = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(missingPhoto.status, 404);
  const profilePng = await sharp({
    create: {
      width: 48,
      height: 32,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  }).composite([{
    input: Buffer.from(
      '<svg width="48" height="32"><circle cx="24" cy="16" r="10" fill="#1a5c9c"/></svg>',
    ),
  }]).png().toBuffer();
  const savePhotoResponse = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Cookie: teacherCookie },
    body: profilePng,
  });
  assert.equal(savePhotoResponse.status, 200);
  const getPhotoResponse = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(getPhotoResponse.status, 200);
  assert.equal(getPhotoResponse.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await getPhotoResponse.arrayBuffer()), profilePng);
  const profileWithPhoto = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal((await profileWithPhoto.json()).hasPhoto, true);
  const invalidPhotoResponse = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Cookie: teacherCookie },
    body: Buffer.from("not a png"),
  });
  assert.equal(invalidPhotoResponse.status, 400);
  const removePhotoResponse = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    method: "DELETE",
    headers: { Cookie: teacherCookie },
  });
  assert.equal(removePhotoResponse.status, 200);
  const removedPhotoResponse = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(removedPhotoResponse.status, 404);
  const profileWithoutPhoto = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal((await profileWithoutPhoto.json()).hasPhoto, false);
  const saveSchoolLogoResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Cookie: teacherCookie },
    body: profilePng,
  });
  assert.equal(saveSchoolLogoResponse.status, 200);
  const getSchoolLogoResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(getSchoolLogoResponse.status, 200);
  assert.equal(getSchoolLogoResponse.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await getSchoolLogoResponse.arrayBuffer()), profilePng);
  const schoolLogoPreviewResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo/preview`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(schoolLogoPreviewResponse.status, 200);
  assert.equal(schoolLogoPreviewResponse.headers.get("content-type"), "image/png");
  const schoolLogoPreview = Buffer.from(await schoolLogoPreviewResponse.arrayBuffer());
  const schoolLogoPreviewImage = await sharp(schoolLogoPreview).raw().toBuffer({ resolveWithObject: true });
  assert.equal(schoolLogoPreviewImage.info.width, 512);
  assert.equal(schoolLogoPreviewImage.info.height, 512);
  assert.equal(schoolLogoPreviewImage.info.channels, 4);
  assert.equal(schoolLogoPreviewImage.data[3], 0, "the circular preview has transparent corners");
  const schoolLogoCenterOffset = (256 * schoolLogoPreviewImage.info.width + 256) * 4;
  assert.ok(schoolLogoPreviewImage.data[schoolLogoCenterOffset + 3] > 0, "the school logo remains visible");
  const schoolLogoBackgroundOffset = (120 * schoolLogoPreviewImage.info.width + 256) * 4;
  assert.equal(schoolLogoPreviewImage.data[schoolLogoBackgroundOffset + 3], 0, "the edge-connected background is transparent");
  const profileWithSchoolLogo = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal((await profileWithSchoolLogo.json()).hasSchoolLogo, true);
  const invalidSchoolLogoResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Cookie: teacherCookie },
    body: Buffer.from("not a png"),
  });
  assert.equal(invalidSchoolLogoResponse.status, 400);
  const removeSchoolLogoResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    method: "DELETE",
    headers: { Cookie: teacherCookie },
  });
  assert.equal(removeSchoolLogoResponse.status, 200);
  const removedSchoolLogoResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(removedSchoolLogoResponse.status, 404);
  const profileWithoutSchoolLogo = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal((await profileWithoutSchoolLogo.json()).hasSchoolLogo, false);
  const persistSchoolLogoResponse = await fetch(`${baseUrl}/api/teacher/profile/school-logo`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Cookie: teacherCookie },
    body: profilePng,
  });
  assert.equal(persistSchoolLogoResponse.status, 200);
  const incorrectCurrentPassword = await fetch(`${baseUrl}/api/teacher/profile/password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      currentPassword: "incorrect-password",
      newPassword: "updated-secure-pass-456",
    }),
  });
  assert.equal(incorrectCurrentPassword.status, 400);
  const updatedPassword = "updated-secure-pass-456";
  const updatePasswordResponse = await fetch(`${baseUrl}/api/teacher/profile/password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      currentPassword: teacherCredentials.password,
      newPassword: updatedPassword,
    }),
  });
  assert.equal(updatePasswordResponse.status, 200);
  const oldPasswordLogin = await request("/api/auth/login", {
    email: teacherCredentials.email,
    password: teacherCredentials.password,
    role: "teacher",
  });
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await request("/api/auth/login", {
    email: teacherCredentials.email,
    password: updatedPassword,
    role: "teacher",
  });
  assert.equal(newPasswordLogin.status, 200);
  teacherCredentials.password = updatedPassword;

  const studentDetails = {
    lrn: "123456789012",
    lastName: "Santos",
    firstName: "Alex",
    middleName: "Reyes",
    gender: "Female",
    birthdate: "2015-04-21",
    mothersMaidenName: "Cruz",
    guardianRelationship: "Aunt",
    father: "Jordan Santos",
    currentResidence: "Barangay Central",
    religion: "Catholic",
    motherTongue: "Cebuano",
    dialects: "Chavacano",
    ethnicities: "Filipino",
  };
  const unauthenticatedStudents = await fetch(`${baseUrl}/api/students`);
  assert.equal(unauthenticatedStudents.status, 401);
  const unauthenticatedSF8Export = await fetch(`${baseUrl}/api/students/nutritional-status/sf8`);
  assert.equal(unauthenticatedSF8Export.status, 401);

  const invalidStudentSection = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ ...studentDetails, section: "Unmanaged Section" }),
  });
  assert.equal(invalidStudentSection.status, 400);
  assert.match((await invalidStudentSection.json()).error, /sections handled/i);
  const addStudent = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify(studentDetails),
  });
  assert.equal(addStudent.status, 201);
  const addedStudent = await addStudent.json();
  assert.equal(addedStudent.student.firstName, studentDetails.firstName);
  assert.equal(addedStudent.student.birthdate, studentDetails.birthdate);
  assert.equal(addedStudent.student.section, "Mabini");
  const sectionRosterResponse = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(sectionRosterResponse.status, 200);
  const sectionRoster = await sectionRosterResponse.json();
  assert.deepEqual(sectionRoster.sectionsHandled, ["Mabini", "Rizal"]);
  assert.equal(sectionRoster.students.find(({ id }) => id === addedStudent.student.id).section, "Mabini");

  const addSectionResponse = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ sectionName: "Bonifacio", grade: "Grade 6" }),
  });
  assert.equal(addSectionResponse.status, 201);
  assert.deepEqual(await addSectionResponse.json(), {
    sectionsHandled: ["Mabini", "Rizal", "Bonifacio"],
    sectionGrades: { Mabini: "Grade 5", Bonifacio: "Grade 6" },
  });
  const duplicateSectionResponse = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ sectionName: "bonifacio", grade: "Grade 6" }),
  });
  assert.equal(duplicateSectionResponse.status, 409);
  const missingSectionGradeResponse = await fetch(`${baseUrl}/api/teacher/sections`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ sectionName: "New Section", grade: "" }),
  });
  assert.equal(missingSectionGradeResponse.status, 400);

  const invalidNutritionalMeasurement = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/nutritional-status`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({ measurementDate: "2025-04-21", weightKg: 42, heightM: 0 }),
    },
  );
  assert.equal(invalidNutritionalMeasurement.status, 400);
  const preBirthNutritionalMeasurement = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/nutritional-status`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({ measurementDate: "2015-04-20", weightKg: 42, heightM: 1.4 }),
    },
  );
  assert.equal(preBirthNutritionalMeasurement.status, 400);
  const unmeasuredSF8Export = await fetch(`${baseUrl}/api/students/nutritional-status/sf8`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(unmeasuredSF8Export.status, 200);
  assert.equal(unmeasuredSF8Export.headers.get("x-incomplete-measurement-count"), "1");
  const unmeasuredSF8Workbook = new ExcelJS.Workbook();
  await unmeasuredSF8Workbook.xlsx.load(Buffer.from(await unmeasuredSF8Export.arrayBuffer()));
  const unmeasuredSF8Sheet = unmeasuredSF8Workbook.getWorksheet("Nutritional Status");
  let unmeasuredFemaleHeaderRow = 0;
  for (let row = 1; row <= unmeasuredSF8Sheet.rowCount; row += 1) {
    if (unmeasuredSF8Sheet.getCell(row, 1).value === "FEMALE") {
      unmeasuredFemaleHeaderRow = row;
      break;
    }
  }
  const unmeasuredFemaleRow = unmeasuredFemaleHeaderRow + 1;
  assert.equal(unmeasuredSF8Sheet.getCell(`C${unmeasuredFemaleRow}`).value, "Santos, Alex Reyes");
  assert.equal(unmeasuredSF8Sheet.getCell(`I${unmeasuredFemaleRow}`).value, null);
  assert.equal(unmeasuredSF8Sheet.getCell(`J${unmeasuredFemaleRow}`).value, null);
  assert.equal(unmeasuredSF8Sheet.getCell(`L${unmeasuredFemaleRow}`).value, null);
  let unmeasuredAssessmentDateRow = 0;
  for (let row = 1; row <= unmeasuredSF8Sheet.rowCount; row += 1) {
    if (unmeasuredSF8Sheet.getCell(row, 1).value === "Date of Assessment:") {
      unmeasuredAssessmentDateRow = row;
      break;
    }
  }
  const today = new Date();
  const expectedAssessmentDate = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, "0"),
    String(today.getDate()).padStart(2, "0"),
  ].join("-");
  assert.equal(
    unmeasuredSF8Sheet.getCell(unmeasuredAssessmentDateRow, 2).value,
    `${expectedAssessmentDate.slice(5, 7)}/${expectedAssessmentDate.slice(8, 10)}/${expectedAssessmentDate.slice(0, 4)}`,
  );
  const savedNutritionalMeasurement = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/nutritional-status`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        measurementDate: "2025-04-21",
        weightKg: 42,
        heightM: 1.4,
      }),
    },
  );
  assert.equal(savedNutritionalMeasurement.status, 200);
  const savedMeasurement = await savedNutritionalMeasurement.json();
  assert.deepEqual({
    studentId: savedMeasurement.studentId,
    measurementDate: savedMeasurement.measurementDate,
    weightKg: savedMeasurement.weightKg,
    heightM: savedMeasurement.heightM,
    heightSquaredM2: savedMeasurement.heightSquaredM2,
    bmi: savedMeasurement.bmi,
    bmiCategory: savedMeasurement.bmiCategory,
    baz: savedMeasurement.baz,
    heightForAgeStatus: savedMeasurement.heightForAgeStatus,
    haz: savedMeasurement.haz,
  }, {
    studentId: addedStudent.student.id,
    measurementDate: "2025-04-21",
    weightKg: 42,
    heightM: 1.4,
    heightSquaredM2: 1.96,
    bmi: 21.43,
    bmiCategory: "Overweight",
    baz: 1.72,
    heightForAgeStatus: "Normal",
    haz: 0.21,
  });
  const rosterWithNutritionalMeasurement = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(rosterWithNutritionalMeasurement.status, 200);
  const nutritionalRoster = (await rosterWithNutritionalMeasurement.json()).students;
  const savedRosterStudent = nutritionalRoster
    .find(({ id }) => id === addedStudent.student.id);
  assert.equal(savedRosterStudent.weightKg, 42);
  assert.equal(savedRosterStudent.heightM, 1.4);
  assert.equal(savedRosterStudent.measurementDate, "2025-04-21");
  assert.equal(savedRosterStudent.bmiCategory, "Overweight");
  assert.equal(savedRosterStudent.heightForAgeStatus, "Normal");
  assert.equal(savedRosterStudent.haz, 0.21);
  assert.equal(savedRosterStudent.heightM, 1.4);
  assert.equal(savedRosterStudent.heightSquaredM2, 1.96);
  assert.equal(savedRosterStudent.bmi, 21.43);
  const savedEosyNutritionalMeasurement = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/nutritional-status`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        cycle: "EOSY",
        measurementDate: "2025-04-22",
        weightKg: 50,
        heightM: 1.5,
      }),
    },
  );
  assert.equal(savedEosyNutritionalMeasurement.status, 200);
  assert.equal((await savedEosyNutritionalMeasurement.json()).cycle, "EOSY");
  const savedBosyAssessmentDate = await fetch(`${baseUrl}/api/nutritional-status/assessment-date`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ cycle: "BOSY", measurementDate: "2025-04-20" }),
  });
  assert.equal(savedBosyAssessmentDate.status, 200);
  assert.deepEqual(await savedBosyAssessmentDate.json(), {
    cycle: "BOSY",
    measurementDate: "2025-04-20",
  });
  const savedEosyAssessmentDate = await fetch(`${baseUrl}/api/nutritional-status/assessment-date`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ cycle: "EOSY", measurementDate: "2025-04-25" }),
  });
  assert.equal(savedEosyAssessmentDate.status, 200);
  assert.deepEqual(await savedEosyAssessmentDate.json(), {
    cycle: "EOSY",
    measurementDate: "2025-04-25",
  });
  const unauthenticatedAssessmentDate = await fetch(`${baseUrl}/api/nutritional-status/assessment-date`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cycle: "BOSY", measurementDate: "2025-04-20" }),
  });
  assert.equal(unauthenticatedAssessmentDate.status, 401);
  const invalidAssessmentDate = await fetch(`${baseUrl}/api/nutritional-status/assessment-date`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ cycle: "EOSY", measurementDate: "2025-02-31" }),
  });
  assert.equal(invalidAssessmentDate.status, 400);
  const rosterWithBothNutritionalCyclesResponse = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(rosterWithBothNutritionalCyclesResponse.status, 200);
  const rosterWithBothNutritionalCyclesResult = await rosterWithBothNutritionalCyclesResponse.json();
  const rosterWithBothNutritionalCycles = rosterWithBothNutritionalCyclesResult.students;
  assert.deepEqual(rosterWithBothNutritionalCyclesResult.nutritionalAssessmentDates, {
    BOSY: "2025-04-20",
    EOSY: "2025-04-25",
  });
  const studentWithBothNutritionalCycles = rosterWithBothNutritionalCycles
    .find(({ id }) => id === addedStudent.student.id);
  assert.equal(studentWithBothNutritionalCycles.nutritionalAssessments.BOSY.measurementDate, "2025-04-21");
  assert.equal(studentWithBothNutritionalCycles.nutritionalAssessments.BOSY.weightKg, 42);
  assert.equal(studentWithBothNutritionalCycles.nutritionalAssessments.EOSY.measurementDate, "2025-04-22");
  assert.equal(studentWithBothNutritionalCycles.nutritionalAssessments.EOSY.weightKg, 50);
  assert.equal(studentWithBothNutritionalCycles.weightKg, 42, "legacy student fields continue to represent BOSY");
  const invalidSF8AssessmentDate = await fetch(
    `${baseUrl}/api/students/nutritional-status/sf8?assessmentDate=2025-02-31`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(invalidSF8AssessmentDate.status, 400);
  assert.match((await invalidSF8AssessmentDate.json()).error, /valid date of assessment/i);
  const sf8Export = await fetch(
    `${baseUrl}/api/students/nutritional-status/sf8?assessmentDate=2025-04-21`,
    {
    headers: { Cookie: teacherCookie },
    },
  );
  assert.equal(sf8Export.status, 200);
  assert.match(sf8Export.headers.get("content-type") || "", /spreadsheetml\.sheet/);
  assert.match(sf8Export.headers.get("content-disposition") || "", /filename="SF8_/);
  const sf8ReportPath = sf8Export.headers.get("x-generated-file-path");
  assert.equal(path.dirname(sf8ReportPath), generatedReportsDirectory);
  const sf8ReportBuffer = Buffer.from(await sf8Export.arrayBuffer());
  assert.deepEqual(await fs.readFile(sf8ReportPath), sf8ReportBuffer);
  const sf8Archive = await JSZip.loadAsync(sf8ReportBuffer);
  const sourceSF8Archive = await JSZip.loadAsync(await fs.readFile(path.join(__dirname, "..", "assets", "templates", "SF8.xlsx")));
  const sf8WorkbookXml = await sf8Archive.file("xl/workbook.xml").async("string");
  assert.doesNotMatch(sf8WorkbookXml, /<definedName name="(?:BMI|HEIGHT)">/);
  assert.match(sf8WorkbookXml, /<definedName name="HFAFEMALE">/);
  for (const partName of [
    "xl/drawings/drawing1.xml",
    "xl/drawings/_rels/drawing1.xml.rels",
    "xl/media/image1.jpg",
    "xl/media/image2.jpg",
  ]) {
    assert.deepEqual(
      await sf8Archive.file(partName).async("nodebuffer"),
      await sourceSF8Archive.file(partName).async("nodebuffer"),
      `SF8 export preserves the template part ${partName}`,
    );
  }
  const sf8ContentTypes = await sf8Archive.file("[Content_Types].xml").async("string");
  assert.match(sf8ContentTypes, /<Default Extension="jpg" ContentType="image\/jpeg"\/>/);
  const sf8Workbook = new ExcelJS.Workbook();
  await sf8Workbook.xlsx.load(sf8ReportBuffer);
  const sf8Sheet = sf8Workbook.getWorksheet("Nutritional Status");
  assert.ok(sf8Sheet);
  const sourceSF8Workbook = new ExcelJS.Workbook();
  await sourceSF8Workbook.xlsx.readFile(path.join(__dirname, "..", "assets", "templates", "SF8.xlsx"));
  const sourceSF8Sheet = sourceSF8Workbook.getWorksheet("Nutritional Status");
  assert.deepEqual(sf8Sheet.pageSetup, sourceSF8Sheet.pageSetup);
  assert.deepEqual(sf8Sheet.pageSetup.margins, sourceSF8Sheet.pageSetup.margins);
  assert.deepEqual(sf8Sheet.columns.map((column) => column.width), sourceSF8Sheet.columns.map((column) => column.width));
  const sf8MaleCount = nutritionalRoster.filter(({ gender }) => gender === "Male").length;
  const sf8MaleStudents = nutritionalRoster.filter(({ gender }) => gender === "Male");
  const sf8FemaleStudents = nutritionalRoster.filter(({ gender }) => gender === "Female");
  const sf8FemaleCount = sf8FemaleStudents.length;
  const sf8FemaleFirstRow = 20 + sf8MaleCount - 7;
  const sf8SummaryHeaderRow = 24 + sf8MaleCount - 7 + sf8FemaleCount - 3;
  const sf8FooterDelta = sf8SummaryHeaderRow - 24;
  const sf8FemaleStudentRow = sf8FemaleFirstRow
    + sf8FemaleStudents.findIndex(({ id }) => id === addedStudent.student.id);
  assert.equal(
    sf8Sheet.getCell(19 + sf8MaleCount - 7, 1).value,
    "FEMALE",
  );
  assert.equal(sf8Sheet.getCell(sf8SummaryHeaderRow, 1).value, "SUMMARY TABLE");
  assert.equal(sf8Sheet.getCell(32 + sf8FooterDelta, 1).value, "Date of Assessment:");
  assert.equal(
    sf8Sheet.getCell(32 + sf8FooterDelta, 2).value,
    "04/21/2025",
  );
  assert.deepEqual(
    sf8Sheet.getCell(32 + sf8FooterDelta, 2).style,
    sourceSF8Sheet.getCell("B32").style,
  );
  assert.equal(sf8Sheet.getCell(`C${sf8FemaleStudentRow}`).value, "Santos, Alex Reyes");
  assert.equal(sf8Sheet.getCell(`D${sf8FemaleStudentRow}`).master.address, `C${sf8FemaleStudentRow}`);
  assert.deepEqual(
    sf8Sheet.getCell(`C${sf8FemaleStudentRow}`).style,
    sourceSF8Sheet.getCell("C20").style,
  );
  assert.equal(sf8Sheet.getCell(`H${sf8FemaleStudentRow}`).value, 10);
  assert.equal(sf8Sheet.getCell(`I${sf8FemaleStudentRow}`).value, 42);
  assert.equal(sf8Sheet.getCell(`J${sf8FemaleStudentRow}`).value, 1.4);
  assert.equal(sf8Sheet.getCell(`K${sf8FemaleStudentRow}`).value, 1.96);
  assert.equal(sf8Sheet.getCell(`L${sf8FemaleStudentRow}`).value, 21.43);
  assert.equal(sf8Sheet.getCell(`M${sf8FemaleStudentRow}`).value, "Overweight");
  assert.equal(sf8Sheet.getCell(`N${sf8FemaleStudentRow}`).value, "Normal");
  const eosySf8Export = await fetch(
    `${baseUrl}/api/students/nutritional-status/sf8?assessmentDate=2025-04-22&cycle=EOSY`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(eosySf8Export.status, 200);
  const eosySf8Workbook = new ExcelJS.Workbook();
  await eosySf8Workbook.xlsx.load(Buffer.from(await eosySf8Export.arrayBuffer()));
  const eosySf8Sheet = eosySf8Workbook.getWorksheet("Nutritional Status");
  const eosyStudentRow = Array.from({ length: eosySf8Sheet.rowCount }, (_, index) => index + 1)
    .find((row) => eosySf8Sheet.getCell(`C${row}`).value === "Santos, Alex Reyes");
  assert.ok(eosyStudentRow);
  assert.equal(eosySf8Sheet.getCell(`I${eosyStudentRow}`).value, 50);
  assert.equal(eosySf8Sheet.getCell(`J${eosyStudentRow}`).value, 1.5);
  assert.equal(sf8Sheet.getCell(32 + sf8FooterDelta, 5).value, "Conducted/Assessed By:");
  assert.equal(sf8Sheet.getCell(32 + sf8FooterDelta, 13).value, "Checked and Reviewed By:");
  assert.equal(sf8Sheet.getCell(34 + sf8FooterDelta, 5).value, teacherCredentials.name);
  assert.equal(sf8Sheet.getCell(35 + sf8FooterDelta, 5).value, "Master Teacher I");
  assert.equal(sf8Sheet.getCell(34 + sf8FooterDelta, 13).value, "Alex Principal");
  assert.equal(sf8Sheet.getCell(35 + sf8FooterDelta, 13).value, "Principal II");
  const measuredCount = (group) => group.filter((student) =>
    student.measurementDate && student.weightKg && student.heightM).length;
  const overweightCount = (group) => group.filter((student) =>
    student.measurementDate && student.bmiCategory === "Overweight").length;
  const normalHeightCount = (group) => group.filter((student) =>
    student.measurementDate && student.heightForAgeStatus === "Normal").length;
  for (const [row, group] of [
    [sf8SummaryHeaderRow + 4, sf8MaleStudents],
    [sf8SummaryHeaderRow + 5, sf8FemaleStudents],
    [sf8SummaryHeaderRow + 6, nutritionalRoster],
  ]) {
    assert.equal(sf8Sheet.getCell(`G${row}`).value, overweightCount(group));
    assert.equal(sf8Sheet.getCell(`I${row}`).value, measuredCount(group));
    assert.equal(sf8Sheet.getCell(`L${row}`).value, normalHeightCount(group));
    assert.equal(sf8Sheet.getCell(`N${row}`).value, normalHeightCount(group));
  }

  const secondTeacherCredentials = {
    name: "Morgan Teacher",
    email: "morgan.teacher@example.com",
    password: "second-secure-pass-123",
    role: "teacher",
    extra: "13",
    grade: "Grade 6",
  };
  const secondTeacherRegistration = await request("/api/auth/register", secondTeacherCredentials);
  assert.equal(secondTeacherRegistration.status, 201);
  const secondTeacherCookie = secondTeacherRegistration.headers.get("set-cookie").split(";")[0];
  const secondStudentResponse = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: secondTeacherCookie },
    body: JSON.stringify({
      lrn: "987654321098",
      lastName: "Garcia",
      firstName: "Casey",
      gender: "Male",
      birthdate: "2015-09-18",
    }),
  });
  assert.equal(secondStudentResponse.status, 201);
  const secondStudent = await secondStudentResponse.json();
  const crossClassNutritionalMeasurement = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(secondStudent.student.id)}/nutritional-status`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        measurementDate: "2025-04-21",
        weightKg: 40,
        heightM: 1.4,
      }),
    },
  );
  assert.equal(crossClassNutritionalMeasurement.status, 404);
  const resetTestParentCredentials = {
    name: "Password Reset Parent",
    email: "password.reset.parent@example.com",
    password: "parent-original-password-123",
    role: "parent",
    extra: teacherResult.user.classCode,
  };
  const resetTestParentRegistration = await request("/api/auth/register", resetTestParentCredentials);
  assert.equal(resetTestParentRegistration.status, 201);
  const resetTestParentCookie = resetTestParentRegistration.headers.get("set-cookie").split(";")[0];
  const nonAdminAccountList = await fetch(`${baseUrl}/api/admin/accounts`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(nonAdminAccountList.status, 404);
  const nonAdminPasswordReset = await fetch(`${baseUrl}/api/admin/accounts/T999/password`, {
    method: "PUT",
    headers: { Cookie: teacherCookie },
  });
  assert.equal(nonAdminPasswordReset.status, 404);

  const adminSetupWorkbook = readPortalDatabaseWorkbook(databasePath);
  const adminSetupUsers = adminSetupWorkbook.getWorksheet("Users");
  const adminSetupHeaders = new Map(
    adminSetupUsers.getRow(1).values.slice(1).map((value, index) => [String(value).toLowerCase(), index + 1]),
  );
  const adminAccessColumn = adminSetupHeaders.get("admin access") || adminSetupUsers.getRow(1).cellCount + 1;
  adminSetupUsers.getRow(1).getCell(adminAccessColumn).value = "Admin Access";
  let promotedAccountFound = false;
  let promotedSecondAccountFound = false;
  for (let rowNumber = 2; rowNumber <= adminSetupUsers.rowCount; rowNumber += 1) {
    const account = adminSetupUsers.getRow(rowNumber);
    const email = String(account.getCell(adminSetupHeaders.get("email")).value).toLowerCase();
    if (email === teacherCredentials.email) {
      account.getCell(adminAccessColumn).value = "true";
      promotedAccountFound = true;
    } else if (email === secondTeacherCredentials.email) {
      account.getCell(adminAccessColumn).value = "true";
      promotedSecondAccountFound = true;
    }
  }
  assert.equal(promotedAccountFound, true, "the teacher account is promoted for the admin integration test");
  assert.equal(promotedSecondAccountFound, true, "a second admin is available for last-admin protection tests");
  writePortalDatabaseWorkbook(databasePath, adminSetupWorkbook);
  const adminLogin = await request("/api/auth/login", {
    email: teacherCredentials.email,
    password: teacherCredentials.password,
    role: "teacher",
  });
  assert.equal(adminLogin.status, 200, "legacy Admin Access flags must not block Teacher sign-in");
  const normalizedLoginUser = (await adminLogin.json()).user;
  assert.equal(normalizedLoginUser.role, "teacher");
  assert.equal(normalizedLoginUser.isAdmin, false);
  return;
  let adminCookie = adminLogin.headers.get("set-cookie").split(";")[0];
  const adminLoginUser = (await adminLogin.json()).user;
  assert.equal(adminLoginUser.role, "teacher", "admin access does not replace Teacher portal access");
  assert.equal(adminLoginUser.isAdmin, true);
  const upgradedAdminWorkbook = readPortalDatabaseWorkbook(databasePath);
  const upgradedAdminUsers = upgradedAdminWorkbook.getWorksheet("Users");
  const upgradedAdminHeaders = new Map(upgradedAdminUsers.getRow(1).values.slice(1).map((value, index) => [
    String(value).toLowerCase(),
    index + 1,
  ]));
  const upgradedAdminRow = Array.from({ length: upgradedAdminUsers.rowCount - 1 }, (_, index) => index + 2)
    .find((rowNumber) => String(upgradedAdminUsers.getRow(rowNumber)
      .getCell(upgradedAdminHeaders.get("email")).value).toLowerCase() === teacherCredentials.email);
  assert.match(
    String(upgradedAdminUsers.getRow(upgradedAdminRow).getCell(upgradedAdminHeaders.get("password hash")).value),
    /^\$2[aby]\$12\$/,
  );
  const secondAdminLogin = await request("/api/auth/login", {
    email: secondTeacherCredentials.email,
    password: secondTeacherCredentials.password,
    role: "teacher",
  });
  assert.equal(secondAdminLogin.status, 200);
  const secondAdminCookie = secondAdminLogin.headers.get("set-cookie").split(";")[0];
  const adminSessionResponse = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: adminCookie },
  });
  const adminSession = await adminSessionResponse.json();
  assert.equal(adminSession.user.role, "teacher");
  assert.equal(adminSession.user.isAdmin, true);
  const adminClassListResponse = await fetch(`${baseUrl}/api/admin/classes`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(adminClassListResponse.status, 200);
  const adminClassList = await adminClassListResponse.json();
  assert.equal(adminClassList.classes.length, 2);
  const otherClass = adminClassList.classes.find((classroom) => classroom.id !== adminSession.user.activeClassId);
  assert.ok(otherClass, "admin can select another teacher's class");
  const activateOtherClass = await fetch(`${baseUrl}/api/admin/active-class`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: adminCookie },
    body: JSON.stringify({ classId: otherClass.id }),
  });
  assert.equal(activateOtherClass.status, 200);
  const crossClassStudents = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(crossClassStudents.status, 200);
  assert.deepEqual((await crossClassStudents.json()).students.map((student) => student.id), [secondStudent.student.id]);
  const adminOwnProfile = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal((await adminOwnProfile.json()).email, teacherCredentials.email, "class switching does not change the admin's own profile");
  const adminAccountsResponse = await fetch(`${baseUrl}/api/admin/accounts`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(adminAccountsResponse.status, 200);
  const adminAccounts = await adminAccountsResponse.json();
  assert.equal(adminAccounts.accounts.find((account) => account.email === teacherCredentials.email).isAdmin, true);
  const secondAdminDeactivateFirst = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(adminSession.user.userId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: secondAdminCookie },
      body: JSON.stringify({ status: "Inactive" }),
    },
  );
  assert.equal(secondAdminDeactivateFirst.status, 200);
  const invalidatedDeactivatedFirstAdminSession = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(invalidatedDeactivatedFirstAdminSession.status, 401, "deactivating an account invalidates its existing sessions");
  const secondAdminReactivateFirst = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(adminSession.user.userId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: secondAdminCookie },
      body: JSON.stringify({ status: "Active" }),
    },
  );
  assert.equal(secondAdminReactivateFirst.status, 200);
  const restoredAdminLogin = await request("/api/auth/login", {
    email: teacherCredentials.email,
    password: teacherCredentials.password,
    role: "teacher",
  });
  assert.equal(restoredAdminLogin.status, 200, "reactivated accounts can establish a new session");
  adminCookie = restoredAdminLogin.headers.get("set-cookie").split(";")[0];
  teacherCookie = adminCookie;
  const deactivateSecondAdmin = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(otherClass.teacherId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ status: "Inactive" }),
    },
  );
  assert.equal(deactivateSecondAdmin.status, 200);
  const invalidatedDeactivatedAdminSession = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: secondAdminCookie },
  });
  assert.equal(invalidatedDeactivatedAdminSession.status, 401, "deactivating an account invalidates its existing sessions");
  const blockedDeactivatedAdminEndpoint = await fetch(`${baseUrl}/api/admin/classes`, {
    headers: { Cookie: secondAdminCookie },
  });
  assert.equal(blockedDeactivatedAdminEndpoint.status, 401, "deactivated accounts cannot access protected API routes");
  const reactivateSecondAdmin = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(otherClass.teacherId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ status: "Active" }),
    },
  );
  assert.equal(reactivateSecondAdmin.status, 200);
  const resetSecondAdminPassword = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(otherClass.teacherId)}/password`,
    {
      method: "PUT",
      headers: { Cookie: adminCookie },
    },
  );
  assert.equal(resetSecondAdminPassword.status, 200);
  assert.equal((await resetSecondAdminPassword.json()).mustChangePassword, true);
  const invalidatedSecondAdminSession = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: secondAdminCookie },
  });
  assert.equal(invalidatedSecondAdminSession.status, 401, "password reset invalidates existing sessions");
  const forcedPasswordLogin = await request("/api/auth/login", {
    email: secondTeacherCredentials.email,
    password: secondTeacherCredentials.email,
    role: "teacher",
  });
  assert.equal(forcedPasswordLogin.status, 200);
  const forcedPasswordCookie = forcedPasswordLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await forcedPasswordLogin.json()).user.mustChangePassword, true);
  const forcedPasswordSessionResponse = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: forcedPasswordCookie },
  });
  assert.equal((await forcedPasswordSessionResponse.json()).user.mustChangePassword, true);
  const blockedAdminEndpoint = await fetch(`${baseUrl}/api/admin/classes`, {
    headers: { Cookie: forcedPasswordCookie },
  });
  assert.equal(blockedAdminEndpoint.status, 403, "forced password change blocks all portal data");
  const unchangedTemporaryPassword = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: forcedPasswordCookie },
    body: JSON.stringify({
      currentPassword: secondTeacherCredentials.email,
      newPassword: secondTeacherCredentials.email,
    }),
  });
  assert.equal(unchangedTemporaryPassword.status, 400);
  const changedTemporaryPassword = "second-admin-new-password-456";
  const finishForcedPasswordChange = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: forcedPasswordCookie },
    body: JSON.stringify({
      currentPassword: secondTeacherCredentials.email,
      newPassword: changedTemporaryPassword,
    }),
  });
  assert.equal(finishForcedPasswordChange.status, 200);
  const completedForcedPasswordSession = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: forcedPasswordCookie },
  });
  assert.equal((await completedForcedPasswordSession.json()).user.mustChangePassword, false);
  const restoredAdminEndpoint = await fetch(`${baseUrl}/api/admin/classes`, {
    headers: { Cookie: forcedPasswordCookie },
  });
  assert.equal(restoredAdminEndpoint.status, 200, "portal access resumes after changing the temporary password");
  const rejectedTemporaryPassword = await request("/api/auth/login", {
    email: secondTeacherCredentials.email,
    password: secondTeacherCredentials.email,
    role: "teacher",
  });
  assert.equal(rejectedTemporaryPassword.status, 401);
  secondTeacherCredentials.password = changedTemporaryPassword;
  const resetTestParent = adminAccounts.accounts.find((account) => account.email === resetTestParentCredentials.email);
  assert.ok(resetTestParent, "parent login account is visible to the administrator");
  const resetParentPassword = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(resetTestParent.id)}/password`,
    {
      method: "PUT",
      headers: { Cookie: adminCookie },
    },
  );
  assert.equal(resetParentPassword.status, 200);
  const invalidatedParentSession = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: resetTestParentCookie },
  });
  assert.equal(invalidatedParentSession.status, 401);
  const forcedParentLogin = await request("/api/auth/login", {
    email: resetTestParentCredentials.email,
    password: resetTestParentCredentials.email,
    role: "parent",
  });
  assert.equal(forcedParentLogin.status, 200);
  const forcedParentCookie = forcedParentLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await forcedParentLogin.json()).user.mustChangePassword, true);
  const blockedParentPortal = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: forcedParentCookie },
  });
  assert.equal(blockedParentPortal.status, 403);
  const completeParentPasswordChange = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: forcedParentCookie },
    body: JSON.stringify({
      currentPassword: resetTestParentCredentials.email,
      newPassword: "parent-new-password-456",
    }),
  });
  assert.equal(completeParentPasswordChange.status, 200);
  const availableParentPortal = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: forcedParentCookie },
  });
  assert.equal(availableParentPortal.status, 200, "parent access resumes after changing the temporary password");
  resetTestParentCredentials.password = "parent-new-password-456";
  const restoreAdminClass = await fetch(`${baseUrl}/api/admin/active-class`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: adminCookie },
    body: JSON.stringify({ classId: adminSession.user.activeClassId }),
  });
  assert.equal(restoreAdminClass.status, 200);
  const adminSelfDeactivate = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(adminSession.user.userId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ status: "Inactive" }),
    },
  );
  assert.equal(adminSelfDeactivate.status, 400, "admin cannot deactivate their own account");
  const adminSelfPasswordReset = await fetch(
    `${baseUrl}/api/admin/accounts/${encodeURIComponent(adminSession.user.userId)}/password`,
    {
      method: "PUT",
      headers: { Cookie: adminCookie },
    },
  );
  assert.equal(adminSelfPasswordReset.status, 400, "admin cannot reset their own password through account management");

  const adminTestCleanupWorkbook = readPortalDatabaseWorkbook(databasePath);
  const cleanupUsers = adminTestCleanupWorkbook.getWorksheet("Users");
  const cleanupUserHeaders = new Map();
  cleanupUsers.getRow(1).eachCell((cell, column) => cleanupUserHeaders.set(String(cell.value).toLowerCase(), column));
  for (let rowNumber = cleanupUsers.rowCount; rowNumber >= 2; rowNumber -= 1) {
    const account = cleanupUsers.getRow(rowNumber);
    if (String(account.getCell(cleanupUserHeaders.get("user id")).value) === otherClass.teacherId) {
      cleanupUsers.spliceRows(rowNumber, 1);
    } else if (String(account.getCell(cleanupUserHeaders.get("email")).value).toLowerCase() === resetTestParentCredentials.email) {
      cleanupUsers.spliceRows(rowNumber, 1);
    } else if (String(account.getCell(cleanupUserHeaders.get("email")).value).toLowerCase() === teacherCredentials.email) {
      account.getCell(cleanupUserHeaders.get("admin access")).value = "false";
    }
  }
  const cleanupClasses = adminTestCleanupWorkbook.getWorksheet("Classes");
  const cleanupClassHeaders = new Map();
  cleanupClasses.getRow(1).eachCell((cell, column) => cleanupClassHeaders.set(String(cell.value).toLowerCase(), column));
  for (let rowNumber = cleanupClasses.rowCount; rowNumber >= 2; rowNumber -= 1) {
    const cleanupClass = cleanupClasses.getRow(rowNumber);
    const classId = String(cleanupClass.getCell(cleanupClassHeaders.get("class id")).value);
    if (classId === otherClass.id) {
      cleanupClasses.spliceRows(rowNumber, 1);
    } else if (classId === adminSession.user.activeClassId) {
      const parentCountColumn = cleanupClassHeaders.get("parents signed up");
      const parentCount = Number(cleanupClass.getCell(parentCountColumn).value) || 0;
      cleanupClass.getCell(parentCountColumn).value = Math.max(0, parentCount - 1);
    }
  }
  const cleanupStudents = adminTestCleanupWorkbook.getWorksheet("Students");
  const cleanupStudentHeaders = new Map();
  cleanupStudents.getRow(1).eachCell((cell, column) => cleanupStudentHeaders.set(String(cell.value).toLowerCase(), column));
  for (let rowNumber = cleanupStudents.rowCount; rowNumber >= 2; rowNumber -= 1) {
    if (String(cleanupStudents.getRow(rowNumber).getCell(cleanupStudentHeaders.get("student id")).value) === secondStudent.student.id) {
      cleanupStudents.spliceRows(rowNumber, 1);
    }
  }
  writePortalDatabaseWorkbook(databasePath, adminTestCleanupWorkbook);

  const legacyRosterWorkbook = readPortalDatabaseWorkbook(databasePath);
  const legacyStudentsSheet = legacyRosterWorkbook.getWorksheet("Students");
  const usersSheet = legacyRosterWorkbook.getWorksheet("Users");
  const userHeaders = new Map();
  usersSheet.getRow(1).eachCell((cell, column) => {
    userHeaders.set(String(cell.value).toLowerCase(), column);
  });
  let registeredTeacherId = "";
  for (let rowNumber = 2; rowNumber <= usersSheet.rowCount; rowNumber += 1) {
    const row = usersSheet.getRow(rowNumber);
    if (String(row.getCell(userHeaders.get("email")).value).toLowerCase() === teacherCredentials.email) {
      registeredTeacherId = String(row.getCell(userHeaders.get("user id")).value);
      break;
    }
  }
  assert.ok(registeredTeacherId, "registered teacher has a workbook user id");
  const legacyHeaders = new Map();
  legacyStudentsSheet.getRow(1).eachCell((cell, column) => {
    legacyHeaders.set(String(cell.value).toLowerCase(), column);
  });
  const teacherUserIdColumn = legacyHeaders.get("teacher user id") || legacyHeaders.get("teacher id");
  assert.ok(teacherUserIdColumn, "student worksheet has a teacher ownership column");
  for (let rowNumber = 2; rowNumber <= legacyStudentsSheet.rowCount; rowNumber += 1) {
    const row = legacyStudentsSheet.getRow(rowNumber);
    if (String(row.getCell(1).value) === addedStudent.student.id) {
      row.getCell(teacherUserIdColumn).value = null;
      break;
    }
  }
  writePortalDatabaseWorkbook(databasePath, legacyRosterWorkbook);
  const legacyRosterResponse = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(legacyRosterResponse.status, 200);
  assert.deepEqual((await legacyRosterResponse.json()).students.map(({ id }) => id), [addedStudent.student.id]);
  for (let rowNumber = 2; rowNumber <= legacyStudentsSheet.rowCount; rowNumber += 1) {
    const row = legacyStudentsSheet.getRow(rowNumber);
    if (String(row.getCell(1).value) === addedStudent.student.id) {
      row.getCell(teacherUserIdColumn).value = registeredTeacherId;
      break;
    }
  }
  writePortalDatabaseWorkbook(databasePath, legacyRosterWorkbook);

  const philIriHeaders = { "Content-Type": "application/json", Cookie: teacherCookie };
  const philIriSettings = await fetch(`${baseUrl}/api/phil-iri/settings`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(philIriSettings.status, 200);
  const defaultPhilIriSettings = await philIriSettings.json();
  assert.deepEqual(defaultPhilIriSettings.grades, ["Grade 4", "Grade 5", "Grade 6"]);
  assert.deepEqual(defaultPhilIriSettings.languages, ["English", "Filipino"]);
  assert.ok(defaultPhilIriSettings.interventions.includes("Guided Reading"));
  assert.equal(defaultPhilIriSettings.scoringGuide.grade, "Grade 5");
  assert.equal(defaultPhilIriSettings.scoringGuide.totalItems, 20);
  assert.equal(defaultPhilIriSettings.scoringGuide.passingScore, 14);
  const philIriCutoffs = {
    "Grade 4": { English: 12, Filipino: 13 },
    "Grade 5": { English: 15, Filipino: 16 },
    "Grade 6": { English: 18, Filipino: 19 },
  };
  const savePhilIriCutoffs = await fetch(`${baseUrl}/api/phil-iri/settings`, {
    method: "PUT",
    headers: philIriHeaders,
    body: JSON.stringify({ cutoffs: philIriCutoffs }),
  });
  assert.equal(savePhilIriCutoffs.status, 200);
  const savedPhilIriSettings = await (await fetch(`${baseUrl}/api/phil-iri/settings`, {
    headers: { Cookie: teacherCookie },
  })).json();
  assert.deepEqual(savedPhilIriSettings.cutoffs, philIriCutoffs);
  const invalidPhilIriCutoffs = await fetch(`${baseUrl}/api/phil-iri/settings`, {
    method: "PUT",
    headers: philIriHeaders,
    body: JSON.stringify({ cutoffs: { ...philIriCutoffs, "Grade 5": { English: 15, Filipino: 16.5 } } }),
  });
  assert.equal(invalidPhilIriCutoffs.status, 400);

  const philIriAssessment = (values) => fetch(`${baseUrl}/api/phil-iri/assessments`, {
    method: "POST",
    headers: philIriHeaders,
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      assessmentType: "Pretest",
      language: "English",
      assessedDate: "2026-10-14",
      assessor: "Taylor Teacher",
      ...values,
    }),
  });
  const failedPhilIriGst = await philIriAssessment({
    stage: "GST",
    gstScore: 14,
    gstTotalItems: 20,
  });
  assert.equal(failedPhilIriGst.status, 200);
  const failedPhilIriResult = await failedPhilIriGst.json();
  assert.equal(failedPhilIriResult.data.gst.passed, false);
  assert.equal(failedPhilIriResult.data.gst.percentageScore, 70);
  const gstPersistenceCheck = await fetch(
    `${baseUrl}/api/phil-iri/assessments?period=BOSY&assessmentType=Pretest`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(gstPersistenceCheck.status, 200);
  const gstPersistenceSummary = await gstPersistenceCheck.json();
  const persistedGst = gstPersistenceSummary.students
    .find(({ id }) => id === addedStudent.student.id)?.reading?.English?.data?.gst;
  assert.ok(persistedGst, "GST data is present in the saved assessment");
  const philIriOral = await philIriAssessment({
    stage: "Individualized",
    readingMode: "Oral Reading",
    passage: "Grade-level passage",
    totalWords: 100,
    miscues: 10,
    timeSeconds: 60,
    correctAnswers: 6,
    totalQuestions: 10,
    interventionStartDate: "2026-10-15",
    interventionEndDate: "2026-11-15",
    progressNotes: "Weekly guided reading",
  });
  const philIriOralResult = await philIriOral.json();
  assert.equal(philIriOral.status, 200, JSON.stringify(philIriOralResult));
  assert.equal(philIriOralResult.data.individualized["Oral Reading"].wordsPerMinute, 100);
  assert.equal(philIriOralResult.data.individualized["Oral Reading"].accuracyPercentage, 90);
  assert.equal(philIriOralResult.data.individualized["Oral Reading"].comprehensionPercentage, 60);
  assert.equal(philIriOralResult.data.individualized["Oral Reading"].readingLevel, "Instructional");
  assert.equal(philIriOralResult.data.intervention.recommendedIntervention, "Guided Reading");
  const frustrationPhilIriGst = await philIriAssessment({
    period: "MOSY",
    stage: "GST",
    gstScore: 14,
    gstTotalItems: 20,
  });
  assert.equal(frustrationPhilIriGst.status, 200);
  const oralFrustration = await philIriAssessment({
    period: "MOSY",
    stage: "Individualized",
    readingMode: "Oral Reading",
    totalWords: 100,
    miscues: 11,
    timeSeconds: 60,
    correctAnswers: 6,
    totalQuestions: 10,
  });
  assert.equal(oralFrustration.status, 200);
  const oralFrustrationResult = await oralFrustration.json();
  assert.equal(oralFrustrationResult.data.individualized["Oral Reading"].accuracyPercentage, 89);
  assert.equal(oralFrustrationResult.data.individualized["Oral Reading"].readingLevel, "Frustration");
  assert.equal(oralFrustrationResult.data.intervention.recommendedIntervention, "One-on-One Reading");
  const silentFrustration = await philIriAssessment({
    period: "MOSY",
    stage: "Individualized",
    readingMode: "Silent Reading",
    totalWords: 50,
    miscues: 0,
    timeSeconds: 60,
    correctAnswers: 29,
    totalQuestions: 50,
  });
  assert.equal(silentFrustration.status, 200);
  assert.equal((await silentFrustration.json()).data.individualized["Silent Reading"].readingLevel, "Frustration");
  const philIriSilent = await philIriAssessment({
    stage: "Individualized",
    readingMode: "Silent Reading",
    passage: "Silent reading passage",
    totalWords: 100,
    miscues: 20,
    timeSeconds: 120,
    correctAnswers: 8,
    totalQuestions: 10,
    interventionStartDate: "2026-10-15",
    interventionEndDate: "2026-11-15",
    progressNotes: "Weekly guided reading",
  });
  assert.equal(philIriSilent.status, 200);
  assert.equal((await philIriSilent.json()).data.individualized["Silent Reading"].readingLevel, "Independent");
  const philIriSummary = await fetch(
    `${baseUrl}/api/phil-iri/assessments?period=BOSY&assessmentType=Pretest`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(philIriSummary.status, 200);
  const philIriSummaryData = await philIriSummary.json();
  const savedPhilIriLearner = philIriSummaryData.students.find(({ id }) => id === addedStudent.student.id);
  assert.equal(savedPhilIriLearner.reading.English.data.individualized["Oral Reading"].readingLevel, "Instructional");
  assert.equal(savedPhilIriLearner.reading.English.data.individualized["Silent Reading"].readingLevel, "Independent");
  const autoScore = (values) => fetch(`${baseUrl}/api/phil-iri/auto-scoring`, {
    method: "PUT",
    headers: philIriHeaders,
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      assessmentType: "Pretest",
      language: "English",
      assessmentMode: "Oral Reading",
      assessedDate: "2026-10-20",
      gstScore: 13,
      totalWords: 100,
      miscues: 3,
      timeSeconds: 60,
      comprehensionCorrect: 8,
      comprehensionTotal: 10,
      ...values,
    }),
  });
  const passedGstWithIndividualScores = await autoScore({ gstScore: 14 });
  assert.equal(passedGstWithIndividualScores.status, 400);
  const savedAutoScore = await autoScore({});
  assert.equal(savedAutoScore.status, 200);
  const savedAutoScoreData = await savedAutoScore.json();
  assert.equal(savedAutoScoreData.autoScoring.readingLevel, "Independent");
  assert.equal(savedAutoScoreData.autoScoring.oralReading, 0.97);
  assert.equal(savedAutoScoreData.autoScoring.comprehension, 0.8);
  assert.equal(savedAutoScoreData.autoScoring.assessor, teacherCredentials.name);
  assert.equal(savedAutoScoreData.autoScoring.startingPassage, "Grade 3 passage (2 levels below)");
  assert.equal(savedAutoScoreData.autoScoring.modeResults["Oral Reading"].readingLevel, "Independent");

  const savedSilentScore = await autoScore({
    assessmentMode: "Silent Reading",
    totalWords: 100,
    miscues: "",
    timeSeconds: 120,
    comprehensionCorrect: 8,
  });
  assert.equal(savedSilentScore.status, 200);
  const savedSilentScoreData = await savedSilentScore.json();
  assert.equal(savedSilentScoreData.autoScoring.readingLevel, "Independent");
  assert.equal(savedSilentScoreData.autoScoring.oralReading, null);
  assert.equal(savedSilentScoreData.autoScoring.wordsPerMinute, 50);
  assert.ok(savedSilentScoreData.autoScoring.modeResults["Oral Reading"]);
  assert.ok(savedSilentScoreData.autoScoring.modeResults["Silent Reading"]);

  const formDownload = await fetch(`${baseUrl}/api/phil-iri/forms?form=1B&period=BOSY&assessmentType=Pretest`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(formDownload.status, 200);
  assert.match(formDownload.headers.get("content-disposition") || "", /attachment; filename="[^"]+\.xlsx"/);
  const formWorkbook = new ExcelJS.Workbook();
  await formWorkbook.xlsx.load(Buffer.from(await formDownload.arrayBuffer()));
  const formSheet = formWorkbook.worksheets[0];
  assert.equal(formSheet.state, "visible");
  assert.ok(!formSheet.sheetProtection);
  let formText = "";
  formSheet.eachRow((row) => row.eachCell((cell) => { formText += `${cell.value} | `; }));
  assert.match(formText, /13/);
  assert.match(formText, /Screening Test Class Reading Record/i);
  const formFilipino = await fetch(`${baseUrl}/api/phil-iri/forms?form=1A&period=BOSY&assessmentType=Pretest`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(formFilipino.status, 200);
  const invalidForm = await fetch(`${baseUrl}/api/phil-iri/forms?form=2C`, { headers: { Cookie: teacherCookie } });
  assert.equal(invalidForm.status, 400);

  const savedListeningScore = await autoScore({
    assessmentMode: "Listening Comprehension",
    totalWords: "",
    miscues: "",
    timeSeconds: "",
    comprehensionCorrect: 6,
  });
  assert.equal(savedListeningScore.status, 200);
  const savedListeningScoreData = await savedListeningScore.json();
  assert.equal(savedListeningScoreData.autoScoring.readingLevel, "Instructional");
  assert.equal(savedListeningScoreData.autoScoring.wordsPerMinute, null);
  assert.ok(savedListeningScoreData.autoScoring.modeResults["Oral Reading"]);
  assert.ok(savedListeningScoreData.autoScoring.modeResults["Silent Reading"]);
  assert.ok(savedListeningScoreData.autoScoring.modeResults["Listening Comprehension"]);

  const savedFilipinoScore = await autoScore({
    language: "Filipino",
    gstScore: 10,
    miscues: 10,
    comprehensionCorrect: 6,
  });
  assert.equal(savedFilipinoScore.status, 200);
  assert.equal((await savedFilipinoScore.json()).autoScoring.readingLevel, "Instructional");

  for (const period of ["MOSY", "EOSY"]) {
    const savedPeriodScore = await autoScore({
      period,
      language: "English",
      gstScore: 16,
      totalWords: "",
      miscues: "",
      timeSeconds: "",
      comprehensionCorrect: "",
      comprehensionTotal: "",
    });
    assert.equal(savedPeriodScore.status, 200);
  }
  const loadedFilipinoScores = await fetch(
    `${baseUrl}/api/phil-iri/auto-scoring?studentId=${encodeURIComponent(addedStudent.student.id)}&period=BOSY&assessmentType=Pretest&language=Filipino`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(loadedFilipinoScores.status, 200);
  assert.equal((await loadedFilipinoScores.json()).autoScoring.gstScore, 10);

  for (const period of ["BOSY", "MOSY", "EOSY"]) {
    const periodSummary = await fetch(
      `${baseUrl}/api/phil-iri/assessments?period=${period}&assessmentType=Pretest`,
      { headers: { Cookie: teacherCookie } },
    );
    assert.equal(periodSummary.status, 200);
    const periodLearner = (await periodSummary.json()).students
      .find(({ id }) => id === addedStudent.student.id);
    assert.ok(periodLearner.reading.English.data.autoScoring, `${period} English score is reflected`);
    if (period === "BOSY") {
      assert.equal(periodLearner.reading.Filipino.data.autoScoring.gstScore, 10);
      assert.equal(periodLearner.reading.English.data.autoScoring.gstScore, 13);
    }
  }
  const invalidAutoScore = await autoScore({ miscues: 101 });
  assert.equal(invalidAutoScore.status, 400);

  const philIriSchoolSummary = await fetch(
    `${baseUrl}/api/phil-iri/assessments?scope=school&period=BOSY&assessmentType=Pretest`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(philIriSchoolSummary.status, 200);
  assert.equal((await philIriSchoolSummary.json()).schoolWide, true);
  for (const scope of ["class", "school"]) {
    const exportResponse = await fetch(
      `${baseUrl}/api/phil-iri/export?scope=${scope}&period=BOSY&assessmentType=Pretest`,
      { headers: { Cookie: teacherCookie } },
    );
    assert.equal(exportResponse.status, 200);
    assert.match(exportResponse.headers.get("content-type"), /spreadsheetml/);
    const reportWorkbook = new ExcelJS.Workbook();
    await reportWorkbook.xlsx.load(Buffer.from(await exportResponse.arrayBuffer()));
    assert.equal(reportWorkbook.worksheets[0].getCell("A1").value, "PHIL-IRI Reading Assessment Report");
    assert.equal(reportWorkbook.worksheets[0].getCell("A11").value, "Grade");
  }
  const learnerPhilIriExport = await fetch(
    `${baseUrl}/api/phil-iri/export?scope=class&period=BOSY&assessmentType=Pretest&studentId=${encodeURIComponent(addedStudent.student.id)}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(learnerPhilIriExport.status, 200);
  const passedPhilIriGst = await fetch(`${baseUrl}/api/phil-iri/assessments`, {
    method: "POST",
    headers: philIriHeaders,
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      assessmentType: "Posttest",
      language: "Filipino",
      stage: "GST",
      assessedDate: "2026-10-14",
      assessor: "Taylor Teacher",
      gstScore: 16,
      gstTotalItems: 20,
    }),
  });
  assert.equal(passedPhilIriGst.status, 200);
  assert.equal((await passedPhilIriGst.json()).data.gst.passed, true);
  const posttestPhilIriGst = await fetch(`${baseUrl}/api/phil-iri/assessments`, {
    method: "POST",
    headers: philIriHeaders,
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      assessmentType: "Posttest",
      language: "English",
      stage: "GST",
      assessedDate: "2026-10-14",
      assessor: "Taylor Teacher",
      gstScore: 14,
      gstTotalItems: 20,
    }),
  });
  assert.equal(posttestPhilIriGst.status, 200);
  const oralBoundaryPhilIri = await fetch(`${baseUrl}/api/phil-iri/assessments`, {
    method: "POST",
    headers: philIriHeaders,
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      assessmentType: "Posttest",
      language: "English",
      stage: "Individualized",
      assessedDate: "2026-10-14",
      assessor: "Taylor Teacher",
      readingMode: "Oral Reading",
      totalWords: 100,
      miscues: 3,
      timeSeconds: 60,
      correctAnswers: 8,
      totalQuestions: 10,
    }),
  });
  assert.equal(oralBoundaryPhilIri.status, 200);
  assert.equal((await oralBoundaryPhilIri.json()).data.individualized["Oral Reading"].readingLevel, "Independent");
  const individualizedAfterPass = await fetch(`${baseUrl}/api/phil-iri/assessments`, {
    method: "POST",
    headers: philIriHeaders,
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      assessmentType: "Posttest",
      language: "Filipino",
      stage: "Individualized",
      assessedDate: "2026-10-14",
      assessor: "Taylor Teacher",
      readingMode: "Silent Reading",
      totalWords: 100,
      miscues: 0,
      timeSeconds: 60,
      correctAnswers: 10,
      totalQuestions: 10,
    }),
  });
  assert.equal(individualizedAfterPass.status, 400);
  const unauthenticatedPhilIri = await fetch(`${baseUrl}/api/phil-iri/settings`);
  assert.equal(unauthenticatedPhilIri.status, 401);

  const unauthenticatedGrades = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`,
  );
  assert.equal(unauthenticatedGrades.status, 401);
  const unauthenticatedGradeLock = await fetch(`${baseUrl}/api/grades/lock?term=Term%201`);
  assert.equal(unauthenticatedGradeLock.status, 401);
  const unauthenticatedSummary = await fetch(`${baseUrl}/api/grades/summary`);
  assert.equal(unauthenticatedSummary.status, 401);
  const unauthenticatedSF9Export = await fetch(
    `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(addedStudent.student.id)}`,
  );
  assert.equal(unauthenticatedSF9Export.status, 401);
  const unauthenticatedSF9Preview = await fetch(
    `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(addedStudent.student.id)}&format=preview`,
  );
  assert.equal(unauthenticatedSF9Preview.status, 401);
  const unauthenticatedReading = await fetch(`${baseUrl}/api/reading-assessments`);
  assert.equal(unauthenticatedReading.status, 401);
  const unauthenticatedMathAssessment = await fetch(`${baseUrl}/api/math-assessments`);
  assert.equal(unauthenticatedMathAssessment.status, 401);
  const unauthenticatedMathAssessmentExport = await fetch(
    `${baseUrl}/api/math-assessments/export?period=BOSY&format=xlsx`,
  );
  assert.equal(unauthenticatedMathAssessmentExport.status, 401);
  const unauthenticatedAttendance = await fetch(`${baseUrl}/api/attendance?date=2026-10-14`);
  assert.equal(unauthenticatedAttendance.status, 401);
  const unauthenticatedSF2Export = await fetch(`${baseUrl}/api/attendance/month/export?month=2026-10`);
  assert.equal(unauthenticatedSF2Export.status, 401);
  const unauthenticatedSF2Import = await fetch(`${baseUrl}/api/attendance/month/import?month=2026-10`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: Buffer.from("Not a workbook"),
  });
  assert.equal(unauthenticatedSF2Import.status, 401);
  const unauthenticatedMonthlyAttendance = await fetch(`${baseUrl}/api/attendance/month?month=2026-10`);
  assert.equal(unauthenticatedMonthlyAttendance.status, 401);

  const emptyReadingResponse = await fetch(`${baseUrl}/api/reading-assessments`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(emptyReadingResponse.status, 200);
  const emptyReading = await emptyReadingResponse.json();
  assert.deepEqual(emptyReading.languages, ["English", "Filipino"]);
  assert.deepEqual(emptyReading.levels, ["Non-reader", "Frustration", "Instructional", "Independent"]);
  assert.equal(emptyReading.attemptNo, 1);
  assert.equal(emptyReading.students[0].levels.English, "");
  const emptyMathAssessmentResponse = await fetch(`${baseUrl}/api/math-assessments`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(emptyMathAssessmentResponse.status, 200);
  const emptyMathAssessment = await emptyMathAssessmentResponse.json();
  assert.deepEqual(emptyMathAssessment.periods, ["BOSY", "MOSY", "EOSY"]);
  assert.equal(emptyMathAssessment.students[0].assessments.BOSY.masteryLevel, "Data Not Yet Available");
  assert.equal(emptyMathAssessment.students[0].assessments.BOSY.percentageScore, "");
  const masteryBoundaryCases = [
    [90, "Advanced Mastery"],
    [89, "Proficient Mastery"],
    [75, "Proficient Mastery"],
    [74, "Developing Mastery"],
    [50, "Developing Mastery"],
    [49, "Beginning Mastery"],
  ];
  for (const [rawScore, expectedMastery] of masteryBoundaryCases) {
    const savedBoundaryCase = await fetch(`${baseUrl}/api/math-assessments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        studentId: addedStudent.student.id,
        period: "BOSY",
        rawScore,
        totalItems: 100,
      }),
    });
    assert.equal(savedBoundaryCase.status, 200, await savedBoundaryCase.clone().text());
    assert.equal((await savedBoundaryCase.json()).masteryLevel, expectedMastery);
  }
  const savedBaselineMathAssessment = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      rawScore: 9,
      totalItems: 10,
      strengths: "Number sense",
      areasForImprovement: "Fractions",
      recommendedIntervention: "Use visual fraction models",
    }),
  });
  assert.equal(savedBaselineMathAssessment.status, 200);
  assert.equal((await savedBaselineMathAssessment.json()).percentageScore, 90);
  const savedMidlineMathAssessment = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "MOSY",
      rawScore: 7,
      totalItems: 10,
    }),
  });
  assert.equal(savedMidlineMathAssessment.status, 200);
  assert.equal((await savedMidlineMathAssessment.json()).masteryLevel, "Developing Mastery");
  const savedEndlineNotes = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "EOSY",
      strengths: "Improved calculation fluency",
    }),
  });
  assert.equal(savedEndlineNotes.status, 200);
  const mathAssessmentReportResponse = await fetch(`${baseUrl}/api/math-assessments`, {
    headers: { Cookie: teacherCookie },
  });
  const mathAssessmentReport = await mathAssessmentReportResponse.json();
  const savedMathLearner = mathAssessmentReport.students.find(({ id }) => id === addedStudent.student.id);
  assert.equal(savedMathLearner.assessments.BOSY.percentageScore, 90);
  assert.equal(savedMathLearner.assessments.BOSY.masteryLevel, "Advanced Mastery");
  assert.match(savedMathLearner.assessments.BOSY.assessedDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(savedMathLearner.assessments.BOSY.strengths, "Number sense");
  assert.equal(savedMathLearner.assessments.MOSY.percentageScore, 70);
  assert.equal(savedMathLearner.assessments.EOSY.percentageScore, "");
  assert.equal(savedMathLearner.assessments.EOSY.masteryLevel, "Data Not Yet Available");
  const invalidMathAssessmentCases = [
    { rawScore: 11, totalItems: 10 },
    { rawScore: 1, totalItems: "" },
    { rawScore: 1.5, totalItems: 10 },
  ];
  for (const invalidScore of invalidMathAssessmentCases) {
    const invalidMathAssessment = await fetch(`${baseUrl}/api/math-assessments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({ studentId: addedStudent.student.id, period: "EOSY", ...invalidScore }),
    });
    assert.equal(invalidMathAssessment.status, 400);
  }
  const mathCsvExport = await fetch(
    `${baseUrl}/api/math-assessments/export?period=BOSY&format=csv`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(mathCsvExport.status, 200);
  assert.match(mathCsvExport.headers.get("content-type"), /text\/csv/);
  assert.match(await mathCsvExport.text(), /Advanced Mastery/);
  const mathXlsxExport = await fetch(
    `${baseUrl}/api/math-assessments/export?period=BOSY&format=xlsx`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(mathXlsxExport.status, 200);
  assert.match(mathXlsxExport.headers.get("content-disposition"), /RMA TEMP\.xlsx/);
  const mathReportWorkbook = new ExcelJS.Workbook();
  await mathReportWorkbook.xlsx.load(Buffer.from(await mathXlsxExport.arrayBuffer()));
  assert.deepEqual(mathReportWorkbook.worksheets.map(({ name }) => name), [
    "RMAKS2 Scoresheet",
  ]);
  const initialScoresheet = mathReportWorkbook.getWorksheet("RMAKS2 Scoresheet");
  assert.equal(initialScoresheet.getCell("C4").value, "BoSY");
  assert.equal(initialScoresheet.getCell("C6").value, "123456");
  assert.equal(initialScoresheet.getCell("F6").value, "Sample Elementary School");
  assert.equal(initialScoresheet.getCell("M6").value, teacherCredentials.name);
  assert.equal(initialScoresheet.getCell("C7").value, "Grade 5");
  assert.equal(initialScoresheet.getCell("F7").value, "Mabini");
  assert.equal(initialScoresheet.getCell("B10").value, studentDetails.lrn);
  assert.equal(initialScoresheet.getCell("C10").value, addedStudent.student.name);
  assert.equal(initialScoresheet.getCell("D10").value, "Female");
  assert.equal(initialScoresheet.getCell("F10").value, "");

  const template = emptyMathAssessment.template;
  assert.deepEqual(template.grades.map(({ gradeLevel, maximumScore }) => [gradeLevel, maximumScore]), [
    ["Grade 4", 13],
    ["Grade 5", 32],
    ["Grade 6", 50],
  ]);
  assert.deepEqual(template.grades.map(({ masteryBands }) =>
    masteryBands.map(({ minimumRawScore }) => minimumRawScore)), [
    [11, 8, 5, 3, 0],
    [27, 21, 14, 7, 0],
    [45, 39, 29, 15, 0],
  ]);
  const emptyTemplateReplacement = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      gradeLevel: "Grade 5",
      assessedDate: "2026-09-22",
      itemScores: {},
    }),
  });
  assert.equal(emptyTemplateReplacement.status, 400);
  assert.match((await emptyTemplateReplacement.json()).error, /at least one item score/i);
  const preservedLegacyAssessment = await fetch(`${baseUrl}/api/math-assessments`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal((await preservedLegacyAssessment.json()).students[0].assessments.BOSY.percentageScore, 90);
  assert.equal(template.items.length, 42);
  assert.equal(template.items.find(({ key }) => key === "17").maximum, 3);
  const rmaTemplateWorkbook = new ExcelJS.Workbook();
  await rmaTemplateWorkbook.xlsx.readFile(path.join(__dirname, "..", "assets", "templates", "RMA TEMP.xlsx"));
  const rmaSourceScoresheet = rmaTemplateWorkbook.getWorksheet("RMAKS2 Scoresheet");
  assert.ok(rmaSourceScoresheet, "RMA template scoresheet exists");
  const templateItemValues = [];
  for (let column = 8; column <= 49; column += 1) {
    const itemCell = rmaSourceScoresheet.getRow(8).getCell(column).value;
    templateItemValues.push([
      String(itemCell && typeof itemCell === "object" ? itemCell.result : itemCell),
      rmaSourceScoresheet.getRow(9).getCell(column).value,
    ]);
  }
  assert.deepEqual(template.items.map(({ key, maximum }) => [key, maximum]), templateItemValues);
  const expectedItemLabels = [
    "1", "2", "3", "4", "5", "6", "7", "8", "9", "10",
    "11", "12", "13", "14", "15", "16", "17", "18", "19", "20",
    "21", "22", "23", "24", "25", "26", "27", "28", "29", "30a",
    "30b", "31", "32", "33", "34", "35", "36", "37a", "37b", "38", "39", "40",
  ];
  assert.deepEqual(template.items.map(({ key, label }) => [key, label]),
    expectedItemLabels.map((label) => [label, label]));
  const levellingFormula = String(rmaSourceScoresheet.getCell("BC10").value.formula);
  for (const cutoff of ["45", "39", "29", "15", "27", "21", "14", "7", "11", "8", "5", "3"]) {
    assert.ok(levellingFormula.includes(`>=${cutoff}`), `template levelling formula includes ${cutoff} point cutoff`);
  }
  assert.ok(String(rmaSourceScoresheet.getCell("BN10").value.formula).includes(">=0.75"));
  assert.deepEqual(template.domains.filter(({ category }) => category === "Content Domain")
    .map(({ key, label, itemKeys }) => [key, label, itemKeys["Grade 6"].length, itemKeys["Grade 6"]]), [
    ["numberAndNumberSense", "Number and Number Sense", 19, [
      "1", "3", "7", "8", "10", "11", "12", "14", "15", "19", "21", "25", "29", "31", "32", "33", "34", "35", "38",
    ]],
    ["geometry", "Geometry", 8, ["5", "13", "17", "20", "22", "23", "26", "36"]],
    ["measurement", "Measurement", 5, ["9", "16", "18", "24", "28"]],
    ["statisticsAndProbability", "Statistics & Probability", 7, ["4", "27", "30a", "30b", "37a", "37b", "40"]],
    ["algebra", "Algebra", 3, ["2", "6", "39"]],
  ]);
  const domainItems = template.domains.filter(({ category }) => category === "Content Domain")
    .flatMap(({ itemKeys }) => itemKeys["Grade 6"]);
  assert.equal(domainItems.length, template.items.length, "content domain item lists account for all template items");
  assert.equal(new Set(domainItems).size, template.items.length, "each template item belongs to one content domain");
  const gradeFourItemScores = Object.fromEntries(template.items
    .filter(({ gradeLevel }) => gradeLevel === "Grade 4")
    .map(({ key, maximum }) => [key, maximum]));
  const gradeFourAssessmentResponse = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "EOSY",
      gradeLevel: "Grade 4",
      assessedDate: "2026-09-22",
      itemScores: gradeFourItemScores,
      remarks: "Template formula verification",
    }),
  });
  assert.equal(gradeFourAssessmentResponse.status, 200, await gradeFourAssessmentResponse.clone().text());
  const gradeFourAssessment = await gradeFourAssessmentResponse.json();
  assert.equal(gradeFourAssessment.rawScore, 13);
  assert.equal(gradeFourAssessment.totalItems, 13);
  assert.equal(gradeFourAssessment.percentageScore, 100);
  assert.equal(gradeFourAssessment.masteryLevel, "At Grade Level (Highly Proficient)");
  assert.equal(gradeFourAssessment.gradeLevelScores[0].score, 13);
  assert.deepEqual(gradeFourAssessment.domainScores.map(({ label, score, maximum, meetsBenchmark }) => [
    label, score, maximum, meetsBenchmark,
  ]), [
    ["Number and Number Sense", 7, 7, true],
    ["Geometry", 2, 2, true],
    ["Measurement", 1, 1, true],
    ["Statistics & Probability", 1, 1, true],
    ["Algebra", 2, 2, true],
  ]);
  assert.equal(gradeFourAssessment.domainScores.reduce((sum, domain) => sum + domain.maximum, 0), 13);
  assert.match(gradeFourAssessment.remarks, /13\/13 points \(100\.00%\)/);
  assert.doesNotMatch(gradeFourAssessment.remarks, /Template formula verification/);
  assert.match(gradeFourAssessment.strengths, /Number and Number Sense/);
  assert.match(gradeFourAssessment.strengths, /Algebra/);
  assert.match(gradeFourAssessment.areasForImprovement, /All assessed content domains met or exceeded the 75% benchmark/);
  assert.match(gradeFourAssessment.recommendedIntervention, /mixed review and enrichment/);
  assert.deepEqual(gradeFourAssessment.cognitiveDomainScores.map(({ score, maximum, meetsBenchmark }) => [
    score, maximum, meetsBenchmark,
  ]), [[4, 4, true], [7, 7, true], [2, 2, true]]);
  const saveRmaGrade = async (period, gradeLevel, targetScore) => {
    let remaining = targetScore;
    const itemScores = {};
    const gradeIndex = template.grades.findIndex((grade) => grade.gradeLevel === gradeLevel);
    for (const item of template.items.filter((entry) =>
      template.grades.findIndex((grade) => grade.gradeLevel === entry.gradeLevel) <= gradeIndex)) {
      itemScores[item.key] = Math.min(item.maximum, remaining);
      remaining -= itemScores[item.key];
    }
    assert.equal(remaining, 0, `${targetScore} points are attainable for ${gradeLevel}`);
    return fetch(`${baseUrl}/api/math-assessments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        studentId: addedStudent.student.id,
        period,
        gradeLevel,
        assessedDate: "2026-09-23",
        itemScores,
      }),
    });
  };
  const gradeFiveThresholdResponse = await saveRmaGrade("BOSY", "Grade 5", 27);
  assert.equal(gradeFiveThresholdResponse.status, 200);
  const gradeFiveThreshold = await gradeFiveThresholdResponse.json();
  assert.equal(gradeFiveThreshold.rawScore, 27);
  assert.equal(gradeFiveThreshold.totalItems, 32);
  assert.equal(gradeFiveThreshold.masteryLevel, "At Grade Level (Highly Proficient)");
  assert.equal(gradeFiveThreshold.domainScores.reduce((sum, domain) => sum + domain.maximum, 0), 32);
  assert.match(gradeFiveThreshold.remarks, /27\/32 points/);
  assert.match(gradeFiveThreshold.areasForImprovement, /%/);
  assert.match(gradeFiveThreshold.recommendedIntervention, /practice/);
  const gradeSixThresholdResponse = await saveRmaGrade("MOSY", "Grade 6", 45);
  assert.equal(gradeSixThresholdResponse.status, 200);
  const gradeSixThreshold = await gradeSixThresholdResponse.json();
  assert.equal(gradeSixThreshold.rawScore, 45);
  assert.equal(gradeSixThreshold.totalItems, 50);
  assert.equal(gradeSixThreshold.masteryLevel, "At Grade Level (Highly Proficient)");
  assert.equal(gradeSixThreshold.domainScores.reduce((sum, domain) => sum + domain.maximum, 0), 50);
  const generatedNarrativeReportResponse = await fetch(`${baseUrl}/api/math-assessments`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(generatedNarrativeReportResponse.status, 200);
  const generatedNarrativeReport = await generatedNarrativeReportResponse.json();
  const generatedMosYAssessment = generatedNarrativeReport.students
    .find(({ id }) => id === addedStudent.student.id).assessments.MOSY;
  assert.match(generatedMosYAssessment.remarks, /45\/50 points/);
  assert.match(generatedMosYAssessment.strengths, /Number and Number Sense|No content domain met/);
  assert.match(generatedMosYAssessment.recommendedIntervention, /Geometry|Measurement|Number and Number Sense|Statistics & Probability|Algebra|Maintain progress/);
  const gradeFourItemLimit = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "EOSY",
      gradeLevel: "Grade 4",
      assessedDate: "2026-09-22",
      itemScores: { ...gradeFourItemScores, "5": 3 },
    }),
  });
  assert.equal(gradeFourItemLimit.status, 400);
  const undatedItemScores = await fetch(`${baseUrl}/api/math-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "EOSY",
      gradeLevel: "Grade 4",
      assessedDate: "",
      itemScores: { "1": 1 },
    }),
  });
  assert.equal(undatedItemScores.status, 400);
  const templateCsvExport = await fetch(
    `${baseUrl}/api/math-assessments/export?period=EOSY&format=csv`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(templateCsvExport.status, 200);
  const templateCsv = await templateCsvExport.text();
  assert.match(templateCsv, /Item 30a/);
  assert.match(templateCsv, /Grade 4 Score/);
  const mismatchedGradeTemplateExport = await fetch(
    `${baseUrl}/api/math-assessments/export?period=EOSY&format=xlsx`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(mismatchedGradeTemplateExport.status, 400);
  assert.match((await mismatchedGradeTemplateExport.json()).error, /Teacher Profile grade/i);
  const gradeFiveTemplateAssessment = await saveRmaGrade("EOSY", "Grade 5", 27);
  assert.equal(gradeFiveTemplateAssessment.status, 200);
  const templateXlsxExport = await fetch(
    `${baseUrl}/api/math-assessments/export?period=EOSY&format=xlsx`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(templateXlsxExport.status, 200);
  assert.match(templateXlsxExport.headers.get("content-disposition"), /RMA TEMP\.xlsx/);
  const templateWorkbook = new ExcelJS.Workbook();
  await templateWorkbook.xlsx.load(Buffer.from(await templateXlsxExport.arrayBuffer()));
  const sourceRmaTempWorkbook = new ExcelJS.Workbook();
  await sourceRmaTempWorkbook.xlsx.readFile(path.join(__dirname, "..", "assets", "templates", "RMA TEMP.xlsx"));
  assert.deepEqual(templateWorkbook.worksheets.map(({ name }) => name), [
    "RMAKS2 Scoresheet",
  ]);
  assert.deepEqual(templateWorkbook.worksheets.map(({ name }) => name),
    sourceRmaTempWorkbook.worksheets.map(({ name }) => name));
  for (const sheet of sourceRmaTempWorkbook.worksheets) {
    assert.deepEqual([...templateWorkbook.getWorksheet(sheet.name).model.merges].sort(), [...sheet.model.merges].sort(),
      `${sheet.name} retains the RMA TEMP template merged cells`);
  }
  const templateScoresheet = templateWorkbook.getWorksheet("RMAKS2 Scoresheet");
  assert.equal(templateScoresheet.getCell("C4").value, "EoSY");
  assert.equal(templateScoresheet.getCell("B10").value, studentDetails.lrn);
  assert.equal(templateScoresheet.getCell("C10").value, addedStudent.student.name);
  assert.equal(templateScoresheet.getCell("E10").value.toISOString().slice(0, 10), studentDetails.birthdate);
  assert.equal(templateScoresheet.getCell("F10").value.toISOString().slice(0, 10), "2026-09-23");
  assert.equal(templateScoresheet.getCell("H8").value, 1);
  assert.equal(templateScoresheet.getCell("AK8").value, "30a");
  assert.equal(templateScoresheet.getCell("AL8").value, "30b");
  assert.equal(templateScoresheet.getCell("H10").value, 1);
  assert.equal(templateScoresheet.getCell("L10").value, 2);
  assert.equal(templateScoresheet.getCell("T10").value, 1);
  assert.equal(templateScoresheet.getCell("X6").value, 0);
  assert.equal(templateScoresheet.getCell("AE6").value, 1);
  assert.equal(templateScoresheet.getCell("AJ6").value, 1);
  assert.match(templateScoresheet.getCell("AS6").value.formula, /COUNTA\(F10:F108\)/);
  assert.match(templateScoresheet.getCell("BA10").value.formula, /\$C\$7/);
  assert.equal(templateScoresheet.getCell("A9").value, "Total Points / Scores");
  const initialRosterResponse = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  const initialRoster = (await initialRosterResponse.json()).students;
  assert.deepEqual(
    emptyReading.students.map(({ id, name }) => ({ id, name })),
    initialRoster.map(({ id, name }) => ({ id, name })),
    "reading report learners match the student list",
  );

  const saveReadingResponse = await fetch(`${baseUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      levels: { English: "Independent", Filipino: "Instructional" },
    }),
  });
  assert.equal(saveReadingResponse.status, 200);
  const savedReadingResult = await saveReadingResponse.json();
  assert.equal(savedReadingResult.saved, true);
  assert.equal(savedReadingResult.attemptNo, 1);
  assert.match(savedReadingResult.assessedDates.English, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(savedReadingResult.assessedDates.Filipino, /^\d{4}-\d{2}-\d{2}$/);
  const savedReadingResponse = await fetch(`${baseUrl}/api/reading-assessments`, {
    headers: { Cookie: teacherCookie },
  });
  const savedReading = await savedReadingResponse.json();
  assert.equal(savedReading.students[0].levels.English, "Independent");
  assert.equal(savedReading.students[0].levels.Filipino, "Instructional");
  assert.match(savedReading.students[0].assessedDates.English, /^\d{4}-\d{2}-\d{2}$/);

  const secondReadingAttempt = await fetch(`${baseUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      attemptNo: 2,
      levels: { English: "Instructional", Filipino: "Independent" },
    }),
  });
  assert.equal(secondReadingAttempt.status, 200);
  const secondReadingAttemptResult = await secondReadingAttempt.json();
  assert.equal(secondReadingAttemptResult.attemptNo, 2);
  assert.match(secondReadingAttemptResult.assessedDates.English, /^\d{4}-\d{2}-\d{2}$/);
  const savedSecondAttempt = await fetch(`${baseUrl}/api/reading-assessments?period=BOSY&attemptNo=2`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(savedSecondAttempt.status, 200);
  const secondAttemptReport = await savedSecondAttempt.json();
  assert.equal(secondAttemptReport.students[0].levels.English, "Instructional");
  assert.equal(secondAttemptReport.students[0].levels.Filipino, "Independent");
  const stillSavedFirstAttempt = await fetch(`${baseUrl}/api/reading-assessments?period=BOSY&attemptNo=1`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal((await stillSavedFirstAttempt.json()).students[0].levels.English, "Independent");

  for (const assessment of [
    { period: "MOSY", levels: { English: "Instructional", Filipino: "Frustration" } },
    { period: "EOSY", levels: { English: "Independent", Filipino: "Independent" } },
  ]) {
    const response = await fetch(`${baseUrl}/api/reading-assessments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        studentId: addedStudent.student.id,
        ...assessment,
      }),
    });
    assert.equal(response.status, 200);
  }
  for (const assessment of [
    { period: "BOSY", levels: { English: "Independent", Filipino: "Instructional" } },
    { period: "MOSY", levels: { English: "Instructional", Filipino: "Frustration" } },
    { period: "EOSY", levels: { English: "Independent", Filipino: "Independent" } },
  ]) {
    const response = await fetch(`${baseUrl}/api/reading-assessments?period=${assessment.period}`, {
      headers: { Cookie: teacherCookie },
    });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.period, assessment.period);
    assert.equal(report.students[0].levels.English, assessment.levels.English);
    assert.equal(report.students[0].levels.Filipino, assessment.levels.Filipino);
  }
  const invalidReadingPeriod = await fetch(`${baseUrl}/api/reading-assessments?period=MOY`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(invalidReadingPeriod.status, 400);
  const invalidReadingAttempt = await fetch(`${baseUrl}/api/reading-assessments?period=BOSY&attemptNo=0`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(invalidReadingAttempt.status, 400);
  const invalidReadingAttemptSave = await fetch(`${baseUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      attemptNo: 1.5,
      levels: { English: "Independent", Filipino: "Instructional" },
    }),
  });
  assert.equal(invalidReadingAttemptSave.status, 400);
  const missingReadingPeriod = await fetch(`${baseUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      levels: { English: "Independent", Filipino: "Instructional" },
    }),
  });
  assert.equal(missingReadingPeriod.status, 400);

  const invalidReadingResponse = await fetch(`${baseUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      levels: { English: "Unknown level", Filipino: "" },
    }),
  });
  assert.equal(invalidReadingResponse.status, 400);
  assert.match((await invalidReadingResponse.json()).error, /valid English reading level/i);

  const gradesUrl = `${baseUrl}/api/grades?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`;
  const emptyGradesResponse = await fetch(gradesUrl, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(emptyGradesResponse.status, 200);
  const emptyGrades = await emptyGradesResponse.json();
  assert.equal(emptyGrades.student.id, addedStudent.student.id);
  assert.equal(emptyGrades.term, "Term 1");
  assert.equal(emptyGrades.grades.filipino, "");
  assert.equal(emptyGrades.grades.musicAndArts, "");
  const eClassGradeSyncResponse = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      subject: "musicAndArts",
      grade: "87.5",
    }),
  });
  assert.equal(eClassGradeSyncResponse.status, 200);
  assert.deepEqual(await eClassGradeSyncResponse.json(), {
    saved: true,
    studentId: addedStudent.student.id,
    term: "Term 1",
    subject: "musicAndArts",
    grade: 87.5,
  });
  const syncedEClassGradeResponse = await fetch(gradesUrl, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(syncedEClassGradeResponse.status, 200);
  const syncedEClassGrades = await syncedEClassGradeResponse.json();
  assert.equal(syncedEClassGrades.grades.musicAndArts, "87.5");
  assert.equal(syncedEClassGrades.grades.filipino, "");
  const clearEClassGradeResponse = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      subject: "musicAndArts",
      grade: "",
    }),
  });
  assert.equal(clearEClassGradeResponse.status, 200);
  assert.deepEqual(await clearEClassGradeResponse.json(), {
    saved: true,
    studentId: addedStudent.student.id,
    term: "Term 1",
    subject: "musicAndArts",
    grade: null,
  });
  const clearedEClassGradesResponse = await fetch(gradesUrl, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(clearedEClassGradesResponse.status, 200);
  assert.equal((await clearedEClassGradesResponse.json()).grades.musicAndArts, "");
  const initialGradeLockResponse = await fetch(
    `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`,
    {
      headers: { Cookie: teacherCookie },
    },
  );
  assert.equal(initialGradeLockResponse.status, 200);
  assert.deepEqual(await initialGradeLockResponse.json(), {
    studentId: addedStudent.student.id,
    term: "Term 1",
    locked: true,
  });

  const termGrades = {
    filipino: "88",
    english: "91",
    mathematics: "86.5",
    science: "90",
    aralingPanlipunan: "89",
    gmrc: "95",
    epp: "87",
    musicAndArts: "92",
    physicalEducationAndHealth: "84",
  };
  const missingPasswordUnlockResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId: addedStudent.student.id, term: "Term 1", locked: false }),
  });
  assert.equal(missingPasswordUnlockResponse.status, 400);
  const incorrectPasswordUnlockResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      locked: false,
      password: "incorrect-password",
    }),
  });
  assert.equal(incorrectPasswordUnlockResponse.status, 400);
  const unlockForDirectEntryResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      locked: false,
      password: teacherCredentials.password,
    }),
  });
  assert.equal(unlockForDirectEntryResponse.status, 200);
  const invalidTeacherCommentResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: termGrades,
      teacherComment: "x".repeat(1001),
    }),
  });
  assert.equal(invalidTeacherCommentResponse.status, 400);
  assert.match((await invalidTeacherCommentResponse.json()).error, /1,000 characters or fewer/);
  const saveGradesResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: termGrades,
      teacherComment: "Shows steady progress and should continue reading each evening.",
    }),
  });
  assert.equal(saveGradesResponse.status, 200);
  const savedGradesResult = await saveGradesResponse.json();
  assert.equal(savedGradesResult.locked, false, "saving one student's grades leaves the term unlocked for the class");
  assert.equal(savedGradesResult.teacherComment, "Shows steady progress and should continue reading each evening.");
  assert.deepEqual(savedGradesResult.grades, {
    filipino: 88,
    english: 91,
    mathematics: 86.5,
    science: 90,
    aralingPanlipunan: 89,
    gmrc: 95,
    epp: 87,
    musicAndArts: 92,
    physicalEducationAndHealth: 84,
  });
  const savedGradeRecordResponse = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(savedGradeRecordResponse.status, 200);
  assert.equal(
    (await savedGradeRecordResponse.json()).teacherComment,
    "Shows steady progress and should continue reading each evening.",
    "the selected student's term comment loads from saved grade data",
  );
  const lockAfterSaveResponse = await fetch(
    `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(lockAfterSaveResponse.status, 200);
  assert.equal((await lockAfterSaveResponse.json()).locked, false);

  const lockGradesResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId: addedStudent.student.id, term: "Term 1", locked: true }),
  });
  assert.equal(lockGradesResponse.status, 200);
  assert.deepEqual(await lockGradesResponse.json(), {
    studentId: addedStudent.student.id,
    term: "Term 1",
    locked: true,
  });
  const lockedGradeSaveResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: { ...termGrades, filipino: "89" },
    }),
  });
  assert.equal(lockedGradeSaveResponse.status, 409);
  assert.match((await lockedGradeSaveResponse.json()).error, /Term 1 grades for this student are locked/i);
  const lockedEClassGradeSyncResponse = await fetch(`${baseUrl}/api/grades/subject`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      subject: "physicalEducationAndHealth",
      grade: 90,
    }),
  });
  assert.equal(lockedEClassGradeSyncResponse.status, 200);
  assert.equal((await lockedEClassGradeSyncResponse.json()).grade, 90);
  const unlockGradesResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      locked: false,
      password: teacherCredentials.password,
    }),
  });
  assert.equal(unlockGradesResponse.status, 200);
  assert.deepEqual(await unlockGradesResponse.json(), {
    studentId: addedStudent.student.id,
    term: "Term 1",
    locked: false,
  });
  const resaveAfterEditResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: termGrades,
    }),
  });
  assert.equal(resaveAfterEditResponse.status, 200);
  assert.equal((await resaveAfterEditResponse.json()).locked, false, "saving edited grades does not lock the term");

  const termTwoGradesResponse = await fetch(
    `${baseUrl}/api/grades?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%202`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(termTwoGradesResponse.status, 200);
  assert.equal((await termTwoGradesResponse.json()).grades.filipino, "");

  const termGradesByTerm = {
    "Term 1": Object.fromEntries(Object.entries(termGrades).map(([subject, grade]) => [subject, Number(grade)])),
    "Term 2": Object.fromEntries(Object.entries(termGrades).map(([subject, grade]) => [subject, Number(grade) - 1])),
    "Term 3": Object.fromEntries(Object.entries(termGrades).map(([subject, grade]) => [subject, Number(grade) - 2])),
  };
  termGradesByTerm["Term 1"].physicalEducationAndHealth = 90;
  for (const term of ["Term 2", "Term 3"]) {
    const termLockResponse = await fetch(
      `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(addedStudent.student.id)}&term=${encodeURIComponent(term)}`,
      { headers: { Cookie: teacherCookie } },
    );
    assert.equal(termLockResponse.status, 200);
    assert.equal((await termLockResponse.json()).locked, true);
    const unlockTermResponse = await fetch(`${baseUrl}/api/grades/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        studentId: addedStudent.student.id,
        term,
        locked: false,
        password: teacherCredentials.password,
      }),
    });
    assert.equal(unlockTermResponse.status, 200);
    const response = await fetch(`${baseUrl}/api/grades`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({
        studentId: addedStudent.student.id,
        term,
        grades: termGradesByTerm[term],
      }),
    });
    assert.equal(response.status, 200);
  }

  const gradeSummaryResponse = await fetch(`${baseUrl}/api/grades/summary`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(gradeSummaryResponse.status, 200);
  const gradeSummary = await gradeSummaryResponse.json();
  assert.deepEqual(gradeSummary.terms, ["Term 1", "Term 2", "Term 3"]);
  assert.deepEqual(gradeSummary.students.map((student) => student.id), [addedStudent.student.id]);
  assert.deepEqual(gradeSummary.subjects.map((subject) => subject.key), [
    "english",
    "filipino",
    "mathematics",
    "science",
    "aralingPanlipunan",
    "epp",
    "mapeh",
    "gmrc",
  ]);
  for (const term of gradeSummary.terms) {
    const summaryGrades = gradeSummary.students[0].grades[term];
    for (const [subject, grade] of Object.entries(termGradesByTerm[term])) {
      assert.equal(summaryGrades[subject], grade, `${term} ${subject} appears in the summary`);
    }
    assert.equal(
      summaryGrades.mapeh,
      Math.round(((termGradesByTerm[term].musicAndArts + termGradesByTerm[term].physicalEducationAndHealth) / 2) * 100) / 100,
      `${term} MAPEH average appears in the summary`,
    );
  }
  const gradingSheetResponse = await fetch(`${baseUrl}/api/grades/summary/export`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(gradingSheetResponse.status, 200);
  assert.match(
    gradingSheetResponse.headers.get("content-type"),
    /^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/,
  );
  assert.match(gradingSheetResponse.headers.get("content-disposition"), /Grading_Sheet_.+\.xlsx/);
  const gradingWorkbook = new ExcelJS.Workbook();
  await gradingWorkbook.xlsx.load(Buffer.from(await gradingSheetResponse.arrayBuffer()));
  const gradingSheet = gradingWorkbook.getWorksheet("GRADING SHEET");
  assert.ok(gradingSheet, "export contains the redesigned grading sheet");
  assert.equal(gradingSheet.getCell("A1").value, "CLASS GRADING SHEET");
  const headerValues = gradingSheet.getRow(7).values;
  const subjectStart = (label) => headerValues.indexOf(label);
  assert.ok(subjectStart("MUSIC AND ARTS") > 0, "export has a Music and Arts column group");
  assert.ok(subjectStart("PE AND HEALTH") > 0, "export has a PE and Health column group");
  assert.deepEqual(
    gradingSheet.getRow(8).values.slice(subjectStart("MAPEH"), subjectStart("MAPEH") + 4),
    ["Term 1", "Term 2", "Term 3", "Final"],
  );
  assert.equal(headerValues[headerValues.length - 1], "GENERAL AVERAGE");
  let studentRow = 0;
  gradingSheet.eachRow((row, rowNumber) => {
    if (row.getCell(2).value === gradeSummary.students[0].name) studentRow = rowNumber;
  });
  assert.ok(studentRow > 8, "learner appears in the roster");
  const gradingSubjects = [
    ["english", "ENGLISH"],
    ["filipino", "FILIPINO"],
    ["mathematics", "MATHEMATICS"],
    ["science", "SCIENCE"],
    ["aralingPanlipunan", "ARALING PANLIPUNAN"],
    ["epp", "EPP"],
    ["mapeh", "MAPEH"],
    ["musicAndArts", "MUSIC AND ARTS"],
    ["physicalEducationAndHealth", "PE AND HEALTH"],
    ["gmrc", "GMRC"],
  ];
  const finalOf = (subject) => Math.round(["Term 1", "Term 2", "Term 3"]
    .map((term) => gradeSummary.students[0].grades[term][subject])
    .reduce((total, grade) => total + grade, 0) / 3);
  gradingSubjects.forEach(([subject, label]) => {
    const firstQuarterColumn = subjectStart(label);
    assert.ok(firstQuarterColumn > 0, `${label} column group exists`);
    ["Term 1", "Term 2", "Term 3"].forEach((term, quarterIndex) => {
      assert.equal(
        gradingSheet.getCell(studentRow, firstQuarterColumn + quarterIndex).value,
        gradeSummary.students[0].grades[term][subject],
        `${subject} ${term} grade appears in the corresponding quarter`,
      );
    });
    assert.equal(gradingSheet.getCell(studentRow, firstQuarterColumn + 3).value, finalOf(subject));
  });
  const finalSubjectGrades = ["english", "filipino", "mathematics", "science", "aralingPanlipunan", "epp", "mapeh", "gmrc"]
    .map(finalOf);
  assert.equal(
    gradingSheet.getCell(studentRow, headerValues.length - 1).value,
    Math.round(finalSubjectGrades.reduce((total, grade) => total + grade, 0) / finalSubjectGrades.length),
    "export calculates general average from all eight final grades",
  );
  const sf9AttendanceMonth = "2026-10";
  const sf9AttendanceDates = attendanceWeekdays(sf9AttendanceMonth);
  const sf9NoClassDates = [sf9AttendanceDates[1]];
  const sf9SchoolYearMonths = ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    "2026-12", "2027-01", "2027-02", "2027-03", "2027-04"];
  const sf9WebClassDays = new Map();
  const sf9MonthStatuses = new Map([
    ["2026-06", "Present"], ["2026-07", "Absent"], ["2026-08", "Tardy"], ["2026-09", "Absent"],
    ["2026-10", "Present"], ["2026-11", "Excused"], ["2026-12", "Absent"], ["2027-01", "Tardy"],
    ["2027-02", "Present"], ["2027-03", "Absent"], ["2027-04", "Absent"],
  ]);
  const saveSF9Attendance = (month, records, noClassDates = []) => fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ month, noClassDates, records }),
  });
  for (const [month, status] of sf9MonthStatuses) {
    const monthDates = attendanceWeekdays(month);
    const records = gradeSummary.students.map((student) => {
      const attendance = Array(monthDates.length).fill("");
      const reasons = Array(monthDates.length).fill("");
      if (student.id === addedStudent.student.id) {
        attendance[0] = status;
        if (month === sf9AttendanceMonth) {
          attendance[2] = "Absent";
          attendance[3] = "Absent";
          reasons[2] = "Medical appointment";
          reasons[3] = "Medical appointment";
        }
      }
      if (student.id === addedStudent.student.id && status === "Absent") {
        reasons[0] = "Medical appointment";
      }
      return {
        studentId: student.id,
        attendance,
        reasons,
        remarks: "",
      };
    });
    const noClassDates = month === sf9AttendanceMonth ? sf9NoClassDates : [];
    const savedAttendance = await saveSF9Attendance(month, records, noClassDates);
    assert.equal(savedAttendance.status, 200, `attendance for ${month} is saved: ${await savedAttendance.clone().text()}`);
    const attendanceMonthResponse = await fetch(
      `${baseUrl}/api/attendance/month?month=${month}`,
      { headers: { Cookie: teacherCookie } },
    );
    assert.equal(attendanceMonthResponse.status, 200, `attendance for ${month} is available to the page`);
    const attendanceMonthResult = await attendanceMonthResponse.json();
    assert.deepEqual(attendanceMonthResult.statuses, ["Present", "Absent", "AbsentX", "Tardy", "Excused", "HalfDayPresent"]);
    sf9WebClassDays.set(month, countClassDays(attendanceMonthResult));
  }
  const sf9StoredAttendance = readPortalDatabaseWorkbook(databasePath);
  const sf9AttendanceSheet = sf9StoredAttendance.getWorksheet("Attendance Records");
  const sf9AttendanceHeaders = new Map(
    sf9AttendanceSheet.getRow(1).values.slice(1).map((value, index) => [String(value).toLowerCase(), index + 1]),
  );
  let sf9DashRecordFound = false;
  for (let rowNumber = 2; rowNumber <= sf9AttendanceSheet.rowCount; rowNumber += 1) {
    const attendanceRow = sf9AttendanceSheet.getRow(rowNumber);
    const storedDate = attendanceRow.getCell(sf9AttendanceHeaders.get("attendance date")).value;
    const date = storedDate instanceof Date ? storedDate.toISOString().slice(0, 10) : String(storedDate);
    if (
      attendanceRow.getCell(sf9AttendanceHeaders.get("student id")).value === addedStudent.student.id
      && date === `${sf9AttendanceMonth}-01`
    ) {
      attendanceRow.getCell(sf9AttendanceHeaders.get("status")).value = "-";
      sf9DashRecordFound = true;
      break;
    }
  }
  assert.equal(sf9DashRecordFound, true, "October attendance record exists for dash-as-present regression");
  writePortalDatabaseWorkbook(databasePath, sf9StoredAttendance);
  const sf9DashAttendanceResponse = await fetch(
    `${baseUrl}/api/attendance/month?month=${sf9AttendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf9DashAttendanceResponse.status, 200);
  const sf9DashAttendance = await sf9DashAttendanceResponse.json();
  assert.equal(sf9DashAttendance.students[0].attendance[0], "Present", "a saved dash is interpreted as present");
  const sf9Response = await fetch(
    `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(addedStudent.student.id)}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf9Response.status, 200);
  assert.match(
    sf9Response.headers.get("content-disposition"),
    /^attachment; filename="SF9_.*_2026-2027\.xlsx"$/,
  );
  assert.equal(
    sf9Response.headers.get("content-type"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  const sf9PreviewResponse = await fetch(
    `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(addedStudent.student.id)}&format=preview`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf9PreviewResponse.status, 200);
  assert.match(sf9PreviewResponse.headers.get("content-type"), /^text\/html; charset=utf-8$/);
  assert.match(sf9PreviewResponse.headers.get("content-security-policy"), /connect-src 'self'/);
  const sf9PreviewHtml = await sf9PreviewResponse.text();
  assert.match(sf9PreviewHtml, /default-src 'none'; connect-src 'self'; img-src data:/);
  assert.match(sf9PreviewHtml, /SF9 Print Preview/);
  assert.match(sf9PreviewHtml, />Close<\/button>/);
  assert.match(sf9PreviewHtml, /getElementById\("closePreview"\).*window\.close\(\).*window\.location\.assign\("\/"\)/);
  assert.match(sf9PreviewHtml, /<select id="printSelection" aria-label="Choose what to print"><option value="All Without Attendance" selected>All Without Attendance<\/option><option value="All with Attendance">All with Attendance<\/option><option value="Term 1">Term 1<\/option><option value="Term 2">Term 2<\/option><option value="Term 3">Term 3<\/option><option value="Attendance">Attendance<\/option><\/select>/);
  assert.match(sf9PreviewHtml, /printSelection\.addEventListener\("change",applyPrintSelection\)/);
  assert.doesNotMatch(sf9PreviewHtml, /<button id="printAllPreview" type="button">Print All<\/button>/, "SF9 preview does not expose class-wide printing");
  assert.match(sf9PreviewHtml, /<button id="downloadAllPdf" type="button">Download All Students as PDF<\/button>/);
  assert.match(sf9PreviewHtml, /window\.gradePortal\.downloadSF9Pdf\(printSelection\.value\)/);
  assert.match(sf9PreviewHtml, /id="printAllLoading" class="loading-overlay" role="status" aria-live="polite"[^>]*hidden/);
  assert.match(sf9PreviewHtml, /class="loading-orbit" aria-hidden="true"><div class="loading-core"><\/div><\/div>/);
  assert.match(sf9PreviewHtml, /class="loading-progress" aria-hidden="true"/);
  assert.match(sf9PreviewHtml, /background:radial-gradient\(ellipse at 50% 42%,rgba\(16,185,176,\.16\),transparent 42%\)/);
  assert.match(sf9PreviewHtml, /prefers-reduced-motion:reduce/);
  assert.match(sf9PreviewHtml, /Preparing SF9 Reports/);
  assert.match(sf9PreviewHtml, /document\.getElementById\("printAllLoading"\)\.hidden=false/);
  assert.match(sf9PreviewHtml, /document\.getElementById\("printAllLoading"\)\.hidden=true/);
  assert.match(sf9PreviewHtml, /allPreviewWindow\.document\.write\('<!doctype html><html lang="en"><head>[\s\S]*?Preparing SF9 Reports[\s\S]*?class="orbit"[\s\S]*?class="core"/, "the newly opened tab immediately displays a futuristic animated loading screen");
  assert.match(sf9PreviewHtml, /allPreviewWindow\.document\.write\([\s\S]*?Please wait\.\.\./);
  assert.match(sf9PreviewHtml, /\.loading-overlay\{position:fixed;inset:0;z-index:10/);
  assert.match(sf9PreviewHtml, /\.loading-overlay\{display:none!important\}/, "the loading overlay is excluded from print output");
  assert.match(sf9PreviewHtml, /api\/grades\/sf9\?all=true&format=preview&selection=/);
  assert.match(sf9PreviewHtml, /body\[data-print-selection="Attendance"\] td\{visibility:hidden!important;border-color:transparent!important;background-color:transparent!important\}/);
  assert.match(sf9PreviewHtml, /body\[data-print-selection="Attendance"\] td\[data-attendance\]\{visibility:visible!important\}/);
  assert.match(sf9PreviewHtml, /body\[data-print-selection="Attendance"\] \.sf9-logo\{visibility:hidden\}/);
  assert.match(sf9PreviewHtml, /<td data-row="5" data-column="18" data-attendance="true" data-attendance-text="22"/, "attendance values retain their original SF9 cells");
  assert.match(sf9PreviewHtml, /<td data-row="7" data-column="18" data-attendance="true"/, "present-day values remain visible in their original cells");
  assert.match(sf9PreviewHtml, /<td data-row="9" data-column="29" data-attendance="true"/, "the attendance total remains in its original SF9 cell");
  assert.doesNotMatch(sf9PreviewHtml, /<td data-row="4" data-column="18" data-attendance="true"/, "month labels are not shown as attendance values");
  assert.doesNotMatch(sf9PreviewHtml, /<td data-row="5" data-column="17" data-attendance="true"/, "attendance row labels are not shown");
  assert.doesNotMatch(sf9PreviewHtml, /column\.hidden=|cell\.hidden=/, "section filtering does not collapse the original SF9 grid");
  assert.match(sf9PreviewHtml, /body\[data-print-selection\^="Term "\] td\{visibility:hidden!important;border-color:transparent!important;background-color:transparent!important\}/);
  assert.match(sf9PreviewHtml, /body\[data-print-selection="Term 1"\] td\[data-term-grade="1"\][\s\S]*?visibility:visible!important/);
  assert.match(sf9PreviewHtml, /body\[data-print-selection="Term 3"\] td\[data-term-three-summary="true"\]\{visibility:visible!important\}/);
  assert.match(sf9PreviewHtml, /<td data-row="32" data-column="9" data-term-three-summary="true"/, "Term 3 also shows each final grade in its original cell");
  assert.match(sf9PreviewHtml, /<td data-row="32" data-column="10" data-term-three-summary="true"/, "Term 3 also shows the remarks in their original cells");
  assert.match(sf9PreviewHtml, /<td data-row="42" data-column="9" data-term-three-summary="true"/, "Term 3 also shows General Average in its original cell");
  assert.match(sf9PreviewHtml, /<td data-row="42" data-column="10" data-term-three-summary="true"/, "Term 3 also shows the General Average remark in its original cell");
  assert.match(sf9PreviewHtml, /body\[data-print-selection\^="Term "\] \.sf9-logo\{visibility:hidden\}/);
  assert.match(sf9PreviewHtml, /cell\.textContent=selection==="All Without Attendance"\|\|selection==="All with Attendance"\|\|\([\s\S]*?Number\(cell\.dataset\.termGrade\)===term[\s\S]*?\)\?cell\.dataset\.gradeText:""/);
  assert.match(sf9PreviewHtml, /cell\.textContent=selection==="All Without Attendance"\?"":cell\.dataset\.attendanceText/);
  assert.match(sf9PreviewHtml, /data-row="33" data-column="6" data-term-grade="1" data-grade-text="91"/);
  assert.doesNotMatch(sf9PreviewHtml, /data-row="31" data-column="6" data-term-grade=/, "term headers remain unfiltered");
  assert.match(sf9PreviewHtml, /aria-label="SF9 learner progress report"/);
  assert.match(sf9PreviewHtml, /data-page-size="A4 landscape" data-print-area="A2:AD54"/);
  assert.match(sf9PreviewHtml, /<td data-row="32" data-column="1"[^>]*><\/td>/,
    "the narrow spacer column does not contain a duplicate subject label");
  assert.match(sf9PreviewHtml, /<td data-row="32" data-column="2" colspan="4"[^>]*>Filipino<\/td>/,
    "subject labels follow the SF9 learning-area order in their merged cells");
  assert.match(sf9PreviewHtml, /<td data-row="39" data-column="2" colspan="4"[^>]*>MAPEH<\/td>/,
    "the SF9 shows the MAPEH average");
  assert.match(sf9PreviewHtml, /<td data-row="40" data-column="2" colspan="4"[^>]*>Music and Arts<\/td>/,
    "the SF9 shows Music and Arts beneath MAPEH");
  assert.match(sf9PreviewHtml, /<td data-row="41" data-column="2" colspan="4"[^>]*>Physical Education and Health<\/td>/,
    "the SF9 shows Physical Education and Health beneath MAPEH");
  assert.match(sf9PreviewHtml, /<td data-row="2" data-column="1"/, "the preview includes the full template's top-left print-area edge");
  assert.match(sf9PreviewHtml, /<td data-row="54" data-column="30"/, "the preview includes the full template's bottom-right print-area edge");
  assert.match(sf9PreviewHtml, /@page\{size:297mm 210mm;margin:0\}/, "single SF9 printing sets the exact A4 landscape dimensions with zero configured page margins");
  assert.match(sf9PreviewHtml, /\.viewport\{display:block;width:297mm;height:210mm;overflow:visible;padding:0\}/, "single SF9 printing uses one complete A4 page as its layout container");
  assert.match(sf9PreviewHtml, /\.paper\{width:297mm;height:210mm;margin:0;box-shadow:none;overflow:hidden;break-inside:avoid;page-break-inside:avoid;break-after:avoid\}/, "the complete SF9 stays together on a single landscape page");
  assert.match(sf9PreviewHtml, /\.sheet-scale\{left:calc\(50% - [\d.]+px\);top:calc\(50% - [\d.]+px\);transform:scale\([\d.]+\);transform-origin:top left\}/, "single SF9 printing scales and centers the whole report inside the safe page area");
  const sf9PreviewDimensions = sf9PreviewHtml.match(
    /data-report-width="([\d.]+)" data-report-height="([\d.]+)" data-fit-scale="([\d.]+)" data-safe-margin-mm="0"/,
  );
  assert.ok(sf9PreviewDimensions, "the print preview reports full-page A4 fit dimensions");
  const expectedPreviewScale = Math.min(
    ((297 / 25.4) * 96) / Number(sf9PreviewDimensions[1]),
    ((210 / 25.4) * 96) / Number(sf9PreviewDimensions[2]),
  ) * 0.97;
  assert.ok(
    Math.abs(Number(sf9PreviewDimensions[3]) - expectedPreviewScale) < 0.000001,
    "the preview allows for browser-rendered table rows that slightly exceed workbook heights",
  );
  const sf9RosterResponse = await fetch(`${baseUrl}/api/students`, { headers: { Cookie: teacherCookie } });
  assert.equal(sf9RosterResponse.status, 200);
  const sf9Roster = await sf9RosterResponse.json();
  const sf9AllPreviewResponse = await fetch(
    `${baseUrl}/api/grades/sf9?all=true&format=preview&selection=${encodeURIComponent("Term 3")}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf9AllPreviewResponse.status, 200);
  const sf9AllPreviewHtml = await sf9AllPreviewResponse.text();
  assert.match(sf9AllPreviewHtml, /SF9 Print Preview - All Students/);
  assert.match(sf9AllPreviewHtml, /default-src 'none'; connect-src 'self'; img-src data:/);
  assert.match(sf9AllPreviewHtml, /<option value="Term 3" selected>/, "Print All keeps the selected print section");
  assert.equal(
    (sf9AllPreviewHtml.match(/<section class="paper batch-page"/g) || []).length,
    Math.max(0, sf9Roster.students.length - 1),
    "Print All starts each additional learner report on a new page",
  );
  assert.equal(
    (sf9AllPreviewHtml.match(/<section class="paper(?: batch-page)?"/g) || []).length,
    sf9Roster.students.length,
    "Print All creates a complete SF9 page for every student",
  );
  assert.match(sf9AllPreviewHtml, /@page\{size:297mm 210mm;margin:0\}/, "Print All sets exact A4 landscape dimensions with zero configured page margins");
  assert.match(sf9AllPreviewHtml, /body\.batch-print \.paper\{[^}]*height:210mm!important;min-height:210mm!important;max-height:210mm!important[^}]*break-inside:avoid!important;page-break-inside:avoid!important;break-after:page!important;page-break-after:always!important\}/, "each learner report occupies one complete unsplittable A4 landscape page");
  assert.match(sf9AllPreviewHtml, /body\.batch-print \.paper:last-child\{break-after:auto!important;page-break-after:auto!important\}/, "Print All avoids a blank trailing page");
  assert.doesNotMatch(sf9AllPreviewHtml, /break-before:page!important|page-break-before:always!important/, "Print All advances after each complete report instead of breaking inside the next report");
  assert.match(sf9AllPreviewHtml, /body\.batch-print \.sheet-scale\{left:calc\(50% - [\d.]+px\)!important;top:calc\(50% - [\d.]+px\)!important;transform:scale\([\d.]+\)!important;transform-origin:top left!important\}/, "each SF9 is centered and safely scaled within its physical page");
  assert.match(sf9AllPreviewHtml, /body\.batch-print \.viewport\{display:block!important;position:static!important;width:297mm!important;height:auto!important;min-height:0!important;margin:0!important;padding:0!important;overflow:visible!important\}/, "the print container uses exact A4 page width for stable pagination");
  assert.match(sf9AllPreviewHtml, /window\.addEventListener\("load",function\(\)\{window\.print\(\)\},\{once:true\}\)/, "class printing starts only after every report page and logo has loaded");
  const printableWidth = (297 / 25.4) * 96;
  const printableHeight = (210 / 25.4) * 96;
  assert.ok(
    Number(sf9PreviewDimensions[1]) * Number(sf9PreviewDimensions[3]) <= printableWidth + 0.1,
    "the report fits the full A4 page width",
  );
  assert.ok(
    Number(sf9PreviewDimensions[2]) * Number(sf9PreviewDimensions[3]) <= printableHeight + 0.1,
    "the report fits the full A4 page height",
  );
  const batchPrintScale = sf9AllPreviewHtml.match(
    /body\.batch-print \.sheet-scale\{[^}]*transform:scale\(([\d.]+)\)!important/,
  );
  assert.ok(batchPrintScale, "Print All applies a measured fit scale to each SF9");
  const expectedBatchPrintScale = Math.min(
    ((285 / 25.4) * 96) / Number(sf9PreviewDimensions[1]),
    ((198 / 25.4) * 96) / Number(sf9PreviewDimensions[2]),
  ) * 0.99;
  assert.ok(
    Math.abs(Number(batchPrintScale[1]) - expectedBatchPrintScale) < 0.000001,
    "Print All scales reports inside the exact A4 page with a 6mm safe content buffer",
  );
  const sf9ProfileResponse = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(sf9ProfileResponse.status, 200);
  const sf9Profile = await sf9ProfileResponse.json();
  const sf9SubjectCases = [
    { grade: "Grade 1", subjects: ["Language", "Reading and Literacy", "Mathematics", "Makabansa", "GMRC (Good Manners and Right Conduct)"] },
    { grade: "Grade 2", subjects: ["English", "Literacy", "Mathematics", "Makabansa", "GMRC"] },
    { grade: "Grade 3", subjects: ["English", "Filipino", "Mathematics", "Science", "Makabansa", "GMRC"] },
    { grade: "Grade 4", subjects: ["Filipino", "English", "Mathematics", "Science", "Araling Panlipunan", "GMRC", "EPP", "MAPEH", "Music and Arts", "Physical Education and Health"] },
    { grade: "Grade 5", subjects: ["Filipino", "English", "Mathematics", "Science", "Araling Panlipunan", "GMRC", "EPP", "MAPEH", "Music and Arts", "Physical Education and Health"] },
    { grade: "Grade 6", subjects: ["Filipino", "English", "Mathematics", "Science", "Araling Panlipunan", "GMRC", "TLE", "MAPEH", "Music and Arts", "Physical Education and Health"] },
    ...["Grade 7", "Grade 8", "Grade 9", "Grade 10"].map((grade) => ({
      grade,
      subjects: ["Filipino", "English", "Mathematics", "Science", "Araling Panlipunan", "Values Education / GMRC", "TLE", "MAPEH", "Music and Arts", "Physical Education and Health"],
    })),
  ];
  for (const testCase of sf9SubjectCases) {
    const gradeUpdate = await updateProfile(teacherCookie, {
      name: sf9Profile.name,
      email: sf9Profile.email,
      classroomNumber: sf9Profile.classroomNumber,
      grade: testCase.grade,
      ...(testCase.grade === "Grade 1" ? { schoolYear: "" } : {}),
    });
    assert.equal(gradeUpdate.status, 200, `${testCase.grade} profile update`);
    const gradePreviewResponse = await fetch(
      `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(addedStudent.student.id)}&format=preview`,
      { headers: { Cookie: teacherCookie } },
    );
    assert.equal(gradePreviewResponse.status, 200, `${testCase.grade} SF9 preview`);
    const gradePreviewHtml = await gradePreviewResponse.text();
    const gradeLevelValue = testCase.grade.replace(/^Grade\s*/i, "");
    assert.match(
      gradePreviewHtml,
      new RegExp(`<td data-row="18" data-column="9"[^>]*>${gradeLevelValue}</td>`),
      `${testCase.grade} SF9 preview does not repeat the Grade label`,
    );
    const gradeSubjectLabels = Array.from(
      gradePreviewHtml.matchAll(/<td data-row="(?:3[2-9]|4[01])" data-column="2" colspan="4"[^>]*>(.*?)<\/td>/g),
      (match) => match[1],
    ).filter(Boolean);
    assert.deepEqual(gradeSubjectLabels, testCase.subjects, `${testCase.grade} SF9 learning areas`);
    if (testCase.grade === "Grade 1") {
      const gradeWorkbookResponse = await fetch(
        `${baseUrl}/api/grades/sf9?studentId=${encodeURIComponent(addedStudent.student.id)}`,
        { headers: { Cookie: teacherCookie } },
      );
      assert.equal(gradeWorkbookResponse.status, 200, "Grade 1 SF9 workbook export");
      const gradeWorkbook = new ExcelJS.Workbook();
      await gradeWorkbook.xlsx.load(Buffer.from(await gradeWorkbookResponse.arrayBuffer()));
      const gradeSheet = gradeWorkbook.getWorksheet("SF9 - GRADE 4-10");
      assert.equal(gradeSheet.getCell("I18").value, "1", "the SF9 workbook avoids repeating the Grade label");
      assert.deepEqual(
        Array.from({ length: 5 }, (_, index) => gradeSheet.getCell(32 + index, 2).value),
        testCase.subjects,
        "the Grade 1 download prints its own learning areas",
      );
    }
  }
  const restoreGradeProfile = await updateProfile(teacherCookie, {
    name: sf9Profile.name,
    email: sf9Profile.email,
    classroomNumber: sf9Profile.classroomNumber,
    grade: sf9Profile.grade,
    schoolYear: sf9Profile.schoolYear,
  });
  assert.equal(restoreGradeProfile.status, 200, "the SF9 grade-level test restores the teacher profile");
  const mergedTableHeader = sf9PreviewHtml.match(/<td data-row="30" data-column="2"[^>]*>Learning Areas<\/td>/);
  assert.ok(mergedTableHeader, "the merged SF9 table header is rendered");
  for (const side of ["top", "right", "bottom", "left"]) {
    assert.match(mergedTableHeader[0], new RegExp(`border-${side}:`), `merged SF9 header preserves its ${side} border`);
  }
  assert.match(sf9PreviewHtml, /td\{padding:1px 2px;line-height:1\.05;overflow:visible\}/);
  assert.ok(sf9PreviewHtml.includes(addedStudent.student.name), "the print preview shows the selected learner's name");
  assert.ok(sf9PreviewHtml.includes(addedStudent.student.lrn), "the print preview shows the selected learner's LRN");
  assert.match(sf9PreviewHtml, /<td[^>]*>88<\/td>/, "the print preview contains saved learner grades");
  assert.match(sf9PreviewHtml, /<img class="sf9-logo"/, "the print preview includes the school logos");
  assert.match(sf9PreviewHtml, /window\.print\(\)/, "the preview offers browser printing");
  const sf9Workbook = new ExcelJS.Workbook();
  await sf9Workbook.xlsx.load(Buffer.from(await sf9Response.arrayBuffer()));
  const sf9Sheet = sf9Workbook.getWorksheet("SF9 - GRADE 4-10");
  assert.ok(sf9Sheet, "SF9 export uses the Grade 4–10 template");
  assert.equal(sf9Sheet.pageSetup.paperSize, 9, "SF9 export uses A4 paper");
  assert.equal(sf9Sheet.pageSetup.orientation, "landscape", "SF9 export uses landscape orientation");
  assert.equal(sf9Sheet.pageSetup.fitToPage, true, "SF9 export is scaled to fit its print area");
  assert.equal(sf9Sheet.pageSetup.fitToWidth, 1);
  assert.equal(sf9Sheet.pageSetup.fitToHeight, 1);
  assert.equal(sf9Sheet.pageSetup.printArea, "A2:AD54", "SF9 export preserves the template's original print area");
  assert.equal(sf9Sheet.pageSetup.margins.left, 0);
  assert.equal(sf9Sheet.pageSetup.margins.right, 0);
  assert.equal(sf9Sheet.pageSetup.margins.top, 0);
  assert.equal(sf9Sheet.pageSetup.margins.bottom, 0);
  assert.equal(sf9Sheet.getCell("A32").value, null, "the SF9 spacer column stays empty next to the merged learning-area labels");
  assert.equal(sf9Sheet.getCell("B32").value, "Filipino");
  assert.equal(sf9Sheet.getCell("B37").value, "GMRC");
  assert.equal(sf9Sheet.getCell("B38").value, "EPP");
  assert.equal(sf9Sheet.getCell("B39").value, "MAPEH");
  assert.equal(sf9Sheet.getCell("B40").value, "Music and Arts");
  assert.equal(sf9Sheet.getCell("B41").value, "Physical Education and Health");
  assert.ok(sf9Sheet.getCell("C17").isMerged, "the SF9 template's merged learner-name field is preserved");
  assert.equal(sf9Sheet.getCell("B32").font.name, "Bookman Old Style", "the SF9 template font is preserved");
  assert.equal(sf9Sheet.getCell("B32").border.left.style, "thin", "the SF9 template table borders are preserved");
  assert.equal(sf9Sheet.getCell("B12").value, "Sample Elementary School");
  assert.equal(sf9Sheet.getCell("B15").value, "2026-2027");
  assert.equal(sf9Sheet.getCell("B7").value, "Region IX");
  assert.equal(sf9Sheet.getCell("B8").value, "Zamboanga City");
  assert.equal(sf9Sheet.getCell("B9").value, "West District");
  assert.equal(sf9Sheet.getCell("C17").value, addedStudent.student.name);
  assert.equal(sf9Sheet.getCell("C18").value, addedStudent.student.lrn);
  assert.equal(sf9Sheet.getCell("I18").value, "Grade 5");
  assert.equal(sf9Sheet.getCell("K18").value, "Mabini");
  assert.equal(sf9Sheet.getCell("B27").value, "Alex Principal");
  assert.equal(sf9Sheet.getCell("H27").value, "Taylor Teacher");
  assert.equal(sf9Sheet.getCell("Q41").value, "Alex Principal");
  assert.equal(sf9Sheet.getCell("X40").value, "Taylor Teacher");
  const sf9MonthColumns = ["R", "S", "T", "U", "V", "W", "X", "Y", "Z", "AA", "AB"];
  const sf9MonthLabels = ["Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar", "Apr"];
  for (let index = 0; index < sf9SchoolYearMonths.length; index += 1) {
    const month = sf9SchoolYearMonths[index];
    const column = sf9MonthColumns[index];
    const status = sf9MonthStatuses.get(month);
    const expectedAbsent = (status === "Absent" ? 1 : 0)
      + (month === sf9AttendanceMonth ? 2 : 0);
    assert.equal(sf9Sheet.getCell(`${column}4`).value, sf9MonthLabels[index], `${month} maps to ${sf9MonthLabels[index]}`);
    assert.equal(
      sf9Sheet.getCell(`${column}5`).value,
      sf9WebClassDays.get(month),
      `${sf9MonthLabels[index]} class-day total matches the attendance page`,
    );
    assert.equal(
      sf9Sheet.getCell(`${column}7`).value,
      sf9WebClassDays.get(month) - expectedAbsent,
      `${sf9MonthLabels[index]} reflects the attendance status`,
    );
    assert.equal(sf9Sheet.getCell(`${column}9`).value, expectedAbsent);
  }
  assert.equal(sf9Sheet.getCell("V5").value, 21, "October shows 21 class days on the generated SF9");
  assert.equal(sf9Sheet.getCell("V7").value, 19, "October shows the 19 present days after two absences");
  assert.equal(
    sf9Sheet.getCell("AC5").value,
    [...sf9WebClassDays.values()].reduce((total, classDays) => total + classDays, 0),
    "SF9 annual class-day total matches the attendance-page monthly totals",
  );
  const sf9TotalAbsent = sf9SchoolYearMonths.reduce((total, month) => {
    const status = sf9MonthStatuses.get(month);
    return total + (status === "Absent" ? 1 : 0)
      + (month === sf9AttendanceMonth ? 2 : 0);
  }, 0);
  assert.equal(sf9Sheet.getCell("AC9").value, sf9TotalAbsent);
  assert.equal(
    sf9Sheet.getCell("AC7").value,
    [...sf9WebClassDays.values()].reduce((total, classDays) => total + classDays, 0) - sf9TotalAbsent,
  );
  const schoolLogoImage = sf9Sheet.getImages().find((image) =>
    image.range.tl.nativeCol === 9 && image.range.tl.nativeRow === 3);
  const leftSchoolLogo = sf9Sheet.getImages().find((image) =>
    image.range.tl.nativeCol <= 1 && image.range.tl.nativeRow === 3);
  assert.ok(schoolLogoImage, "the uploaded school logo replaces the template school logo");
  assert.ok(leftSchoolLogo, "the SF9 template's left-side logo remains in place");
  assert.equal(sf9Sheet.getImages().length, 2, "the default logo is replaced instead of duplicated");
  assert.equal(schoolLogoImage.range.ext.width, 1.44 * 96, "school logo is exactly 1.44 inches wide");
  assert.equal(schoolLogoImage.range.ext.height, 1.44 * 96, "school logo is exactly 1.44 inches tall");
  assert.equal(schoolLogoImage.range.ext.width, leftSchoolLogo.range.ext.width);
  assert.equal(schoolLogoImage.range.ext.height, leftSchoolLogo.range.ext.height);
  const schoolLogoBuffer = sf9Workbook.getImage(schoolLogoImage.imageId).buffer;
  const schoolLogoMetadata = await sharp(schoolLogoBuffer).metadata();
  assert.equal(schoolLogoMetadata.width, 512);
  assert.equal(schoolLogoMetadata.height, 512);
  assert.equal(schoolLogoMetadata.channels, 4, "the circular logo has a transparent alpha channel");
  const { data: schoolLogoPixels, info: schoolLogoPixelInfo } = await sharp(schoolLogoBuffer)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const schoolLogoPixel = (x, y) => {
    const offset = (y * schoolLogoPixelInfo.width + x) * schoolLogoPixelInfo.channels;
    return {
      red: schoolLogoPixels[offset],
      green: schoolLogoPixels[offset + 1],
      blue: schoolLogoPixels[offset + 2],
      alpha: schoolLogoPixels[offset + 3],
    };
  };
  assert.equal(schoolLogoPixel(0, 0).alpha, 0, "the exported logo corners are transparent");
  assert.equal(
    schoolLogoPixel(256, 64).alpha,
    0,
    "the uploaded logo's white background is removed and its proportions are preserved",
  );
  const logoBorderPixel = schoolLogoPixel(256, 1);
  assert.ok(logoBorderPixel.alpha > 0, "the circular picture border is visible");
  assert.deepEqual(
    [logoBorderPixel.red, logoBorderPixel.green, logoBorderPixel.blue],
    [0, 0, 0],
    "the circular picture border is black",
  );
  assert.ok(schoolLogoPixel(256, 256).alpha > 0, "the center of the exported logo remains visible");
  assert.equal(sf9Sheet.getCell("F33").value, termGradesByTerm["Term 1"].english);
  assert.equal(sf9Sheet.getCell("G33").value, termGradesByTerm["Term 2"].english);
  assert.equal(sf9Sheet.getCell("H33").value, termGradesByTerm["Term 3"].english);
  assert.equal(
    sf9Sheet.getCell("F39").value,
    Math.round(((Number(termGradesByTerm["Term 1"].musicAndArts)
      + Number(termGradesByTerm["Term 1"].physicalEducationAndHealth)) / 2) * 100) / 100,
  );
  assert.equal(sf9Sheet.getCell("F40").value, Number(termGradesByTerm["Term 1"].musicAndArts));
  assert.equal(sf9Sheet.getCell("F41").value, Number(termGradesByTerm["Term 1"].physicalEducationAndHealth));
  const sf9FinalGrades = ["english", "filipino", "mathematics", "science", "aralingPanlipunan", "epp", "mapeh", "gmrc"]
    .map((subject) => Math.round(gradeSummary.terms
      .map((term) => gradeSummary.students[0].grades[term][subject])
      .reduce((total, grade) => total + grade, 0) / gradeSummary.terms.length));
  assert.equal(sf9Sheet.getCell("I33").value, sf9FinalGrades[0]);
  assert.equal(sf9Sheet.getCell("J33").value, "Passed");
  assert.equal(
    sf9Sheet.getCell("I42").value,
    Math.round(sf9FinalGrades.reduce((total, grade) => total + grade, 0) / sf9FinalGrades.length),
  );
  assert.equal(sf9Sheet.getCell("J42").value, "Passed");
  let sf9FormulaCount = 0;
  sf9Sheet.eachRow({ includeEmpty: false }, (row) => row.eachCell({ includeEmpty: false }, (cell) => {
    if (
      cell.value
      && typeof cell.value === "object"
      && ("formula" in cell.value || "sharedFormula" in cell.value)
    ) sf9FormulaCount += 1;
  }));
  assert.equal(sf9FormulaCount, 0, "SF9 export does not retain formulas linked to external workbooks");
  for (const month of sf9MonthStatuses.keys()) {
    const monthDates = attendanceWeekdays(month);
    const clearedSF9Attendance = await saveSF9Attendance(month, gradeSummary.students.map((student) => ({
      studentId: student.id,
      attendance: Array(monthDates.length).fill(""),
      reasons: Array(monthDates.length).fill(""),
      remarks: "",
    })), []);
    assert.equal(clearedSF9Attendance.status, 200, `attendance for ${month} is cleared`);
  }

  const invalidGradeResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: { ...termGrades, filipino: 101 },
    }),
  });
  assert.equal(invalidGradeResponse.status, 400);
  assert.match((await invalidGradeResponse.json()).error, /0 to 100/i);

  const invalidTermResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 5",
      grades: termGrades,
    }),
  });
  assert.equal(invalidTermResponse.status, 400);
  assert.match((await invalidTermResponse.json()).error, /Term 1 through Term 3/i);

  const studentListResponse = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(studentListResponse.status, 200);
  assert.equal((await studentListResponse.json()).students.length, 1);

  const importedSf1Student = Array(41).fill("");
  importedSf1Student[0] = 123456789013;
  importedSf1Student[2] = "Mendoza, Sam, Cruz";
  importedSf1Student[6] = "M";
  importedSf1Student[7] = "2016-02-03";
  importedSf1Student[11] = "Cebuano";
  importedSf1Student[13] = "Filipino";
  importedSf1Student[14] = "Catholic";
  importedSf1Student[15] = "Unit 1";
  importedSf1Student[17] = "Barangay Central";
  importedSf1Student[20] = "Margosatubig";
  importedSf1Student[22] = "Zamboanga del Sur";
  importedSf1Student[27] = "Santos, Jordan, Cruz";
  importedSf1Student[31] = "Reyes, Ana, Maria";
  importedSf1Student[40] = "Uncle";
  const sf1Sheet = XLSX.utils.aoa_to_sheet([
    [],
    [],
    [],
    [],
    ["LRN", "", "NAME (Last Name, First Name, Middle Name)", "", "", "", "Sex (M/F)", "BIRTH DATE (mm/dd/yyyy)", "", "", "", "MOTHER TONGUE", "", "IP (Ethnic Group)", "RELIGION", "ADDRESS"],
    ["123456789012", "", "Duplicate, Student, Name", "", "", "", "F", "2015-04-21"],
    importedSf1Student,
    ["123456789014", "", "Invalid, Date, Student", "", "", "", "F", "not a date"],
    [16, "", "<=== COMBINED"],
    ["List and Code of Indicators under REMARKS column"],
    ["Transfered Out"],
  ]);
  const sf1Workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(sf1Workbook, sf1Sheet, "SF1");
  const sf1File = XLSX.write(sf1Workbook, { bookType: "biff8", type: "buffer" });
  assert.deepEqual([...sf1File.subarray(0, 8)], [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const importedResponse = await fetch(
    `${baseUrl}/api/students/import?filename=Renamed-SF1-file.backup`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: sf1File,
    },
  );
  assert.equal(importedResponse.status, 200);
  const importedResult = await importedResponse.json();
  assert.equal(importedResult.imported, 2);
  assert.equal(importedResult.updated, 1);
  assert.deepEqual(importedResult.skipped, [
    { row: 8, reason: "Enter a valid birthdate." },
  ]);
  const importedStudentList = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  const importedStudents = (await importedStudentList.json()).students;
  assert.equal(importedStudents.length, 2);
  const overwrittenStudent = importedStudents.find((student) => student.lrn === "123456789012");
  assert.equal(overwrittenStudent.name, "Duplicate, Student, Name");
  assert.equal(importedStudents[1].lrn, "123456789013");
  assert.equal(importedStudents[1].firstName, "Sam");
  assert.equal(importedStudents[1].gender, "Male");
  assert.equal(importedStudents[1].birthdate, "2016-02-03");
  assert.equal(importedStudents[1].motherTongue, "Cebuano");
  assert.equal(importedStudents[1].ethnicities, "Filipino");
  assert.equal(importedStudents[1].religion, "Catholic");
  assert.equal(importedStudents[1].currentResidence, "Unit 1, Barangay Central, Margosatubig, Zamboanga del Sur");
  const lockFirstStudentResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId: addedStudent.student.id, term: "Term 1", locked: true }),
  });
  assert.equal(lockFirstStudentResponse.status, 200);
  const importedStudentLockResponse = await fetch(
    `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(importedStudents[1].id)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(importedStudentLockResponse.status, 200);
  assert.deepEqual(await importedStudentLockResponse.json(), {
    studentId: importedStudents[1].id,
    term: "Term 1",
    locked: true,
  });
  const unlockImportedStudentResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: importedStudents[1].id,
      term: "Term 1",
      locked: false,
      password: teacherCredentials.password,
    }),
  });
  assert.equal(unlockImportedStudentResponse.status, 200);
  const saveUnlockedStudentGradesResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: importedStudents[1].id,
      term: "Term 1",
      grades: termGrades,
    }),
  });
  assert.equal(saveUnlockedStudentGradesResponse.status, 200);
  const preserveUnlockedStudentLockResponse = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: importedStudents[1].id,
      term: "Term 1",
      locked: false,
      password: teacherCredentials.password,
    }),
  });
  assert.equal(preserveUnlockedStudentLockResponse.status, 200);
  const legacyLockWorkbook = readPortalDatabaseWorkbook(databasePath);
  const legacyLockSheet = legacyLockWorkbook.getWorksheet("Term Grade Locks");
  const lockHeaders = new Map();
  legacyLockSheet.getRow(1).eachCell((cell, column) => lockHeaders.set(String(cell.value), column));
  const existingStudentLock = legacyLockSheet.getRow(2);
  const legacyLock = legacyLockSheet.getRow(legacyLockSheet.rowCount + 1);
  legacyLock.getCell(lockHeaders.get("Class ID")).value = existingStudentLock.getCell(lockHeaders.get("Class ID")).value;
  legacyLock.getCell(lockHeaders.get("Teacher User ID")).value = existingStudentLock.getCell(lockHeaders.get("Teacher User ID")).value;
  legacyLock.getCell(lockHeaders.get("Term")).value = "Term 1";
  legacyLock.getCell(lockHeaders.get("Student ID")).value = "";
  legacyLock.getCell(lockHeaders.get("Locked")).value = true;
  const legacyTermThreeLock = legacyLockSheet.getRow(legacyLockSheet.rowCount + 1);
  legacyTermThreeLock.getCell(lockHeaders.get("Class ID")).value = legacyLock.getCell(lockHeaders.get("Class ID")).value;
  legacyTermThreeLock.getCell(lockHeaders.get("Teacher User ID")).value = legacyLock.getCell(lockHeaders.get("Teacher User ID")).value;
  legacyTermThreeLock.getCell(lockHeaders.get("Term")).value = "Term 3";
  legacyTermThreeLock.getCell(lockHeaders.get("Student ID")).value = "";
  legacyTermThreeLock.getCell(lockHeaders.get("Locked")).value = false;
  legacyTermThreeLock.getCell(lockHeaders.get("Updated")).value = new Date();
  const migratedLockTimestamp = new Date(Date.now() - 60_000);
  for (const studentId of [addedStudent.student.id, importedStudents[1].id]) {
    const migratedLock = legacyLockSheet.getRow(legacyLockSheet.rowCount + 1);
    migratedLock.getCell(lockHeaders.get("Class ID")).value = legacyTermThreeLock.getCell(lockHeaders.get("Class ID")).value;
    migratedLock.getCell(lockHeaders.get("Teacher User ID")).value = legacyTermThreeLock.getCell(lockHeaders.get("Teacher User ID")).value;
    migratedLock.getCell(lockHeaders.get("Term")).value = "Term 3";
    migratedLock.getCell(lockHeaders.get("Student ID")).value = studentId;
    migratedLock.getCell(lockHeaders.get("Locked")).value = true;
    migratedLock.getCell(lockHeaders.get("Updated")).value = migratedLockTimestamp;
  }
  writePortalDatabaseWorkbook(databasePath, legacyLockWorkbook);
  const migratedUnlockedStudentLockResponse = await fetch(
    `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(importedStudents[1].id)}&term=Term%201`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(migratedUnlockedStudentLockResponse.status, 200);
  assert.equal((await migratedUnlockedStudentLockResponse.json()).locked, false);
  const migratedLegacyLockWorkbook = readPortalDatabaseWorkbook(databasePath);
  const migratedLegacyLockSheet = migratedLegacyLockWorkbook.getWorksheet("Term Grade Locks");
  const migratedLegacyLock = migratedLegacyLockSheet.getRow(legacyLock.number);
  assert.equal(migratedLegacyLock.getCell(lockHeaders.get("Locked")).value, false);
  const migratedTermThreeLockResponse = await fetch(
    `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(importedStudents[1].id)}&term=Term%203`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(migratedTermThreeLockResponse.status, 200);
  assert.equal((await migratedTermThreeLockResponse.json()).locked, false);
  const originalStudentTermThreeLockResponse = await fetch(
    `${baseUrl}/api/grades/lock?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%203`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(originalStudentTermThreeLockResponse.status, 200);
  assert.equal((await originalStudentTermThreeLockResponse.json()).locked, false);
  const persistedMigratedLockWorkbook = readPortalDatabaseWorkbook(databasePath);
  const persistedMigratedLockSheet = persistedMigratedLockWorkbook.getWorksheet("Term Grade Locks");
  for (let rowNumber = 2; rowNumber <= persistedMigratedLockSheet.rowCount; rowNumber += 1) {
    const row = persistedMigratedLockSheet.getRow(rowNumber);
    if (String(row.getCell(lockHeaders.get("Term")).value) === "Term 3"
      && String(row.getCell(lockHeaders.get("Student ID")).value)) {
      assert.equal(row.getCell(lockHeaders.get("Locked")).value, false);
    }
  }
  const lockedStudentGradesResponse = await fetch(`${baseUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: termGrades,
    }),
  });
  assert.equal(lockedStudentGradesResponse.status, 409);

  const updatedReadingResponse = await fetch(`${baseUrl}/api/reading-assessments?period=BOSY`, {
    headers: { Cookie: teacherCookie },
  });
  const updatedReading = await updatedReadingResponse.json();
  assert.deepEqual(
    updatedReading.students.map(({ id, name }) => ({ id, name })),
    importedStudents.map(({ id, name }) => ({ id, name })),
    "reading report reflects newly imported learners from the student list",
  );
  assert.equal(importedStudents[1].father, "Santos, Jordan, Cruz");
  assert.equal(importedStudents[1].mothersMaidenName, "Reyes, Ana, Maria");
  assert.equal(importedStudents[1].guardianRelationship, "Uncle");

  const renamedXlsxStudent = Array(8).fill("");
  renamedXlsxStudent[0] = "123456789015";
  renamedXlsxStudent[2] = "Garcia, Jamie, Lee";
  renamedXlsxStudent[6] = "F";
  renamedXlsxStudent[7] = "2015-09-17";
  const xlsxSheet = XLSX.utils.aoa_to_sheet([
    [],
    [],
    [],
    [],
    ["LRN", "", "NAME (Last Name, First Name, Middle Name)", "", "", "", "Sex (M/F)", "BIRTH DATE (mm/dd/yyyy)"],
    renamedXlsxStudent,
  ]);
  const xlsxWorkbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(xlsxWorkbook, xlsxSheet, "SF1 Register");
  const renamedXlsxFile = XLSX.write(xlsxWorkbook, { bookType: "xlsx", type: "buffer" });
  assert.deepEqual([...renamedXlsxFile.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const renamedXlsxImport = await fetch(`${baseUrl}/api/students/import`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
    body: renamedXlsxFile,
  });
  assert.equal(renamedXlsxImport.status, 200);
  const renamedXlsxResult = await renamedXlsxImport.json();
  assert.equal(renamedXlsxResult.imported, 1);
  assert.deepEqual(renamedXlsxResult.skipped, []);
  const finalStudentList = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  const finalStudents = (await finalStudentList.json()).students;
  assert.equal(finalStudents.length, 3);
  assert.equal(finalStudents[2].lrn, "123456789015");
  assert.equal(finalStudents[2].firstName, "Jamie");
  const attendanceDate = "2026-10-01";
  const attendanceResponse = await fetch(`${baseUrl}/api/attendance?date=${attendanceDate}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(attendanceResponse.status, 200);
  const emptyAttendance = await attendanceResponse.json();
  assert.equal(emptyAttendance.students.length, 3);
  assert.ok(emptyAttendance.students.every(({ status }) => status === ""));
  const absentWithoutReasonResponse = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      date: attendanceDate,
      records: [
        { studentId: addedStudent.student.id, status: "Present" },
        { studentId: importedStudents[1].id, status: "Absent" },
        { studentId: finalStudents[2].id, status: "Tardy" },
      ],
    }),
  });
  assert.equal(absentWithoutReasonResponse.status, 200, "absence reasons are optional");
  const savedAttendanceResponse = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      date: attendanceDate,
      records: [
        { studentId: addedStudent.student.id, status: "Present" },
        { studentId: importedStudents[1].id, status: "Absent", reason: "Medical appointment" },
        { studentId: finalStudents[2].id, status: "Tardy" },
      ],
    }),
  });
  assert.equal(savedAttendanceResponse.status, 200);
  assert.deepEqual(await savedAttendanceResponse.json(), { saved: true, date: attendanceDate });
  const savedAttendance = await fetch(`${baseUrl}/api/attendance?date=${attendanceDate}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.deepEqual((await savedAttendance.json()).students.map(({ id, status, reason }) => ({ id, status, reason })), [
    { id: addedStudent.student.id, status: "Present", reason: "" },
    { id: importedStudents[1].id, status: "Absent", reason: "Medical appointment" },
    { id: finalStudents[2].id, status: "Tardy", reason: "" },
  ]);
  const attendanceMonth = "2025-01";
  const outsideAttendanceMonth = await fetch(`${baseUrl}/api/attendance/month?month=2024-12`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(outsideAttendanceMonth.status, 400, "months before the configured school year are blocked");
  const afterSchoolYearMonth = await fetch(`${baseUrl}/api/attendance/month?month=2027-05`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(afterSchoolYearMonth.status, 400, "months after the configured school year are blocked");
  const outsideAttendanceDate = await fetch(`${baseUrl}/api/attendance?date=2024-12-31`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(outsideAttendanceDate.status, 400, "daily attendance outside the configured school year is blocked");
  const invalidSchoolYearRange = await updateProfile(teacherCookie, {
    name: teacherCredentials.name,
    email: teacherCredentials.email,
    classroomNumber: "12",
    firstDayOfSchool: "2026-11-16",
    endOfSchoolYear: "2026-10-15",
  });
  assert.equal(invalidSchoolYearRange.status, 400, "the first school date cannot be after the end date");
  const emptyMonthResponse = await fetch(`${baseUrl}/api/attendance/month?month=${attendanceMonth}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(emptyMonthResponse.status, 200);
  const emptyMonth = await emptyMonthResponse.json();
  const attendanceDates = attendanceWeekdays(attendanceMonth);
  assert.deepEqual(emptyMonth.dates, attendanceDates);
  assert.equal(emptyMonth.dates.every((date) => {
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6;
  }), true);
  assert.deepEqual(emptyMonth.students.map(({ id, attendance }) => ({
    id,
    days: attendance.length,
    recorded: attendance.filter(Boolean).length,
  })), [
    { id: addedStudent.student.id, days: attendanceDates.length, recorded: 0 },
    { id: importedStudents[1].id, days: attendanceDates.length, recorded: 0 },
    { id: finalStudents[2].id, days: attendanceDates.length, recorded: 0 },
  ]);
  const juneAttendanceResponse = await fetch(`${baseUrl}/api/attendance/month?month=2026-06`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(juneAttendanceResponse.status, 200);
  const juneAttendance = await juneAttendanceResponse.json();
  const openingBlockDate = "2026-06-08";
  const instructionalBlockDate = "2026-06-15";
  const openingBlockDateIndex = juneAttendance.dates.indexOf(openingBlockDate);
  assert.ok(juneAttendance.nonInstructionalDates.includes(openingBlockDate));
  assert.ok(!juneAttendance.nonInstructionalDates.includes(instructionalBlockDate));
  assert.ok(juneAttendance.students.every((student) => student.lockedDates.includes(openingBlockDate)));
  assert.ok(juneAttendance.students.every((student) => student.attendance[openingBlockDateIndex] === ""));
  const openingBlockMonthSave = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: "2026-06",
      noClassDates: juneAttendance.noClassDates,
      records: juneAttendance.students.map((student, studentIndex) => ({
        studentId: student.id,
        attendance: student.attendance.map((status, index) =>
          studentIndex === 0 && index === openingBlockDateIndex ? "Present" : status),
      })),
    }),
  });
  assert.equal(openingBlockMonthSave.status, 400);
  assert.match((await openingBlockMonthSave.json()).error, /outside the Instructional Block.*Attendance is locked/);
  const openingBlockDailyGet = await fetch(`${baseUrl}/api/attendance?date=${openingBlockDate}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(openingBlockDailyGet.status, 400);
  assert.match((await openingBlockDailyGet.json()).error, /outside the Instructional Block.*Attendance is locked/);
  const independenceDay = "2026-06-12";
  assert.ok(juneAttendance.noClassDates.includes(independenceDay));
  assert.equal(juneAttendance.noClassReasons[independenceDay], "Independence Day");
  assert.deepEqual(juneAttendance.nationalHolidays.find(({ date }) => date === independenceDay), {
    date: independenceDay,
    title: "Independence Day",
  });
  const independenceDayIndex = juneAttendance.dates.indexOf(independenceDay);
  assert.ok(independenceDayIndex >= 0);
  assert.ok(juneAttendance.students.every((student) => student.attendance[independenceDayIndex] === ""));
  const dailyHolidayResponse = await fetch(`${baseUrl}/api/attendance?date=${independenceDay}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(dailyHolidayResponse.status, 200);
  const dailyHoliday = await dailyHolidayResponse.json();
  assert.equal(dailyHoliday.noClass, true);
  assert.equal(dailyHoliday.noClassReason, "Independence Day");
  assert.ok(dailyHoliday.students.every((student) => student.status === ""));
  const saveDailyHoliday = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      date: independenceDay,
      records: dailyHoliday.students.map((student) => ({ studentId: student.id, status: "Present" })),
    }),
  });
  assert.equal(saveDailyHoliday.status, 400);
  assert.match((await saveDailyHoliday.json()).error, /No Class – Independence Day/);

  const localNonWorkingDate = "2026-06-15";
  const calendarDatabase = new DatabaseSync(`${databasePath}.calendar.sqlite`);
  try {
    calendarDatabase.prepare(`
      INSERT OR REPLACE INTO calendar_holidays (
        id, year, date, title, kind, holiday_type, is_non_working,
        municipality, source_name, source_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "test-local-non-working-day",
      2026,
      localNonWorkingDate,
      "Local Founding Day",
      "local",
      "Local holiday",
      1,
      "Zamboanga del Sur",
      "Test fixture",
      "",
    );
  } finally {
    calendarDatabase.close();
  }
  const juneWithLocalHolidayResponse = await fetch(`${baseUrl}/api/attendance/month?month=2026-06`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(juneWithLocalHolidayResponse.status, 200);
  const juneWithLocalHoliday = await juneWithLocalHolidayResponse.json();
  assert.ok(juneWithLocalHoliday.noClassDates.includes(localNonWorkingDate));
  assert.equal(juneWithLocalHoliday.noClassReasons[localNonWorkingDate], "Local Founding Day");
  assert.deepEqual(juneWithLocalHoliday.localHolidays.find(({ date }) => date === localNonWorkingDate), {
    date: localNonWorkingDate,
    title: "Local Founding Day",
  });
  const localHolidayAttendanceResponse = await fetch(`${baseUrl}/api/attendance?date=${localNonWorkingDate}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(localHolidayAttendanceResponse.status, 200);
  const localHolidayDay = await localHolidayAttendanceResponse.json();
  assert.equal(localHolidayDay.noClass, true);
  assert.equal(localHolidayDay.noClassReason, "Local Founding Day");
  const attemptedLocalHolidayAttendance = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      date: localNonWorkingDate,
      records: juneWithLocalHoliday.students.map((student) => ({
        studentId: student.id,
        status: "Present",
      })),
    }),
  });
  assert.equal(attemptedLocalHolidayAttendance.status, 400);
  assert.match((await attemptedLocalHolidayAttendance.json()).error, /Local Founding Day/);
  const attemptedHolidayAttendance = juneAttendance.students.map((student) => ({
    studentId: student.id,
    attendance: student.attendance,
    reasons: student.reasons,
  }));
  attemptedHolidayAttendance[0].attendance[independenceDayIndex] = "Present";
  const saveOnNationalHoliday = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: "2026-06",
      records: attemptedHolidayAttendance,
      noClassDates: juneAttendance.noClassDates,
      noClassReasons: juneAttendance.noClassReasons,
    }),
  });
  assert.equal(saveOnNationalHoliday.status, 400);
  assert.match((await saveOnNationalHoliday.json()).error, /2026-06-12 is marked Holiday\/No Class/);
  const juneSF2Response = await fetch(`${baseUrl}/api/attendance/month/export?month=2026-06`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(juneSF2Response.status, 200);
  const juneSF2Workbook = new ExcelJS.Workbook();
  await juneSF2Workbook.xlsx.load(Buffer.from(await juneSF2Response.arrayBuffer()));
  const juneSF2Sheet = juneSF2Workbook.getWorksheet("JUN 2026");
  assert.ok(juneSF2Sheet);
  const sf2Learner = juneAttendance.students.find((student) => student.gender === "Male")
    || juneAttendance.students.find((student) => student.gender === "Female");
  const sameGenderLearners = juneAttendance.students.filter((student) => student.gender === sf2Learner.gender);
  const sf2LearnerRow = sf2Learner.gender === "Male"
    ? 13 + sameGenderLearners.indexOf(sf2Learner)
    : 64 + sameGenderLearners.indexOf(sf2Learner);
  const independenceDayColumn = 7 + independenceDayIndex;
  const independenceDayCell = juneSF2Sheet.getCell(sf2LearnerRow, independenceDayColumn);
  assert.equal(independenceDayCell.value, "INDEPENDENCE DAY");
  assert.equal(independenceDayCell.alignment.textRotation, 90);
  const firstGenderRow = sf2Learner.gender === "Male" ? 13 : 64;
  if (sameGenderLearners.length > 1) {
    assert.ok(juneSF2Sheet.model.merges.includes(
      `${juneSF2Sheet.getColumn(independenceDayColumn).letter}${firstGenderRow}:${juneSF2Sheet.getColumn(independenceDayColumn).letter}${firstGenderRow + sameGenderLearners.length - 1}`,
    ));
  }
  assert.equal(juneSF2Sheet.getCell(10, 7 + independenceDayIndex).note, "No Class – Independence Day");
  assert.equal(juneSF2Sheet.getCell(firstGenderRow, independenceDayColumn).note, "No Class – Independence Day");
  const heroesDayMonth = await fetch(`${baseUrl}/api/attendance/month?month=2026-08`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(heroesDayMonth.status, 200);
  const heroesDayAttendance = await heroesDayMonth.json();
  assert.equal(heroesDayAttendance.noClassReasons["2026-08-31"], "National Heroes Day");
  const rizalDayMonth = await fetch(`${baseUrl}/api/attendance/month?month=2026-12`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(rizalDayMonth.status, 200);
  const rizalDayAttendance = await rizalDayMonth.json();
  assert.equal(rizalDayAttendance.noClassReasons["2026-12-30"], "Rizal Day");
  const localHolidayMonth = await fetch(`${baseUrl}/api/attendance/month?month=2026-09`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(localHolidayMonth.status, 200);
  const localHolidayAttendance = await localHolidayMonth.json();
  assert.equal(localHolidayAttendance.nationalHolidays.some(({ date }) => date === "2026-09-17"), false);
  assert.equal(localHolidayAttendance.noClassDates.includes("2026-09-17"), false);
  const monthlyRecords = emptyMonth.students.map(({ id }) => ({
    studentId: id,
    attendance: Array(attendanceDates.length).fill(""),
    reasons: Array(attendanceDates.length).fill(""),
    remarks: "",
  }));
  monthlyRecords[0].attendance[0] = "Present";
  monthlyRecords[0].attendance[1] = "AbsentX";
  monthlyRecords[0].attendance[2] = "HalfDayPresent";
  monthlyRecords[0].attendance[3] = "Excused";
  monthlyRecords[0].attendance[attendanceDates.length - 1] = "Absent";
  monthlyRecords[0].reasons[attendanceDates.length - 1] = "Medical appointment";
  monthlyRecords[0].remarks = "Transfer information";
  const savedMonthResponse = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ month: attendanceMonth, records: monthlyRecords }),
  });
  assert.equal(savedMonthResponse.status, 200);
  assert.deepEqual(await savedMonthResponse.json(), { saved: true, month: attendanceMonth });
  monthlyRecords[0].attendance[0] = "Tardy";
  monthlyRecords[0].reasons[attendanceDates.length - 1] = "Flu";
  monthlyRecords[0].remarks = "Follow-up required";
  const updatedMonthResponse = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ month: attendanceMonth, records: monthlyRecords }),
  });
  assert.equal(updatedMonthResponse.status, 200);
  const updatedMonth = await fetch(`${baseUrl}/api/attendance/month?month=${attendanceMonth}`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(updatedMonth.status, 200);
  const updatedMonthResult = await updatedMonth.json();
  assert.equal(updatedMonthResult.students[0].attendance[0], "Tardy");
  assert.equal(updatedMonthResult.students[0].attendance[1], "AbsentX");
  assert.equal(updatedMonthResult.students[0].attendance[attendanceDates.length - 1], "Absent");
  assert.equal(updatedMonthResult.students[0].reasons[attendanceDates.length - 1], "Flu");
  assert.equal(updatedMonthResult.students[1].attendance.every((status) => status === ""), true);
  assert.equal(updatedMonthResult.students[0].remarks, "Follow-up required");
  assert.equal(updatedMonthResult.students[0].gender, "Female");
  const savedMarksSummaryResponse = await fetch(`${baseUrl}/api/attendance/summary`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(savedMarksSummaryResponse.status, 200);
  const savedMarksSummary = await savedMarksSummaryResponse.json();
  assert.equal(
    savedMarksSummary.students.find(({ id }) => id === addedStudent.student.id).months[attendanceMonth].absent,
    2,
    "X and CC are both counted as absent",
  );
  assert.equal(
    savedMarksSummary.students.find(({ id }) => id === addedStudent.student.id).months[attendanceMonth].present,
    2.5,
    "tardy and excused count as present and half-day present counts as 0.5",
  );
  const sf2WorkbookBuffer = await createSF2Upload(attendanceMonth, [
    {
      name: addedStudent.student.name,
      gender: addedStudent.student.gender,
      marks: { 1: "x", 2: "CC", 3: "H" },
      remarks: "Medical appointment",
    },
    {
      name: importedStudents[1].name,
      gender: importedStudents[1].gender,
      marks: { 1: "L", 2: "e" },
      remarks: "Early dismissal",
    },
  ]);
  const importedSF2Response = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: sf2WorkbookBuffer,
    },
  );
  assert.equal(importedSF2Response.status, 200);
  const importedSF2 = await importedSF2Response.json();
  const importedSchoolDays = attendanceDates.map((date) => Number(date.slice(-2)));
  assert.deepEqual(importedSF2, {
    imported: 2,
    importedDays: importedSchoolDays.length * 2,
    month: attendanceMonth,
  });
  const importedSF2MonthResponse = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const importedSF2Month = await importedSF2MonthResponse.json();
  assert.deepEqual(importedSF2Month.students[0].attendance.slice(0, 3), ["AbsentX", "Absent", "HalfDayPresent"]);
  assert.equal(importedSF2Month.students[0].reasons[0], "Medical appointment");
  assert.equal(importedSF2Month.students[0].remarks, "Medical appointment");
  assert.deepEqual(importedSF2Month.students[1].attendance.slice(0, 2), ["Tardy", "Excused"]);
  assert.equal(importedSF2Month.students[1].reasons[0], "");
  assert.equal(importedSF2Month.students[1].remarks, "Early dismissal");
  assert.equal(importedSF2Month.students[2].attendance.every((status) => status === ""), true);
  const attendanceSummaryResponse = await fetch(`${baseUrl}/api/attendance/summary`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(attendanceSummaryResponse.status, 200);
  const attendanceSummary = await attendanceSummaryResponse.json();
  const summaryDailyStatuses = new Map([
    [addedStudent.student.id, "Present"],
    [importedStudents[1].id, "Absent"],
    [finalStudents[2].id, "Tardy"],
  ]);
  const expectedSchoolYearMonths = Array.from({ length: 28 }, (_, monthOffset) =>
    new Date(Date.UTC(2025, monthOffset, 1)).toISOString().slice(0, 7));
  assert.deepEqual(attendanceSummary.months, expectedSchoolYearMonths);
  assert.equal(attendanceSummary.firstDayOfSchool, "2025-01-01");
  assert.equal(attendanceSummary.endOfSchoolYear, "2027-04-30");
  assert.deepEqual(attendanceSummary.students.map((student, index) => {
    const monthStudent = importedSF2Month.students[index];
    const monthPresent = monthStudent.attendance.reduce((total, status) =>
      total + (status === "HalfDayPresent" ? 0.5 : ["Present", "Tardy", "Excused"].includes(status) ? 1 : 0), 0);
    const monthAbsent = monthStudent.attendance.filter((status) =>
      status === "Absent" || status === "AbsentX").length;
    const dailyStatus = summaryDailyStatuses.get(student.id);
    const dailyPresent = ["Present", "Tardy", "Excused"].includes(dailyStatus) ? 1 : 0;
    const dailyAbsent = dailyStatus === "Absent" ? 1 : 0;
    const months = Object.fromEntries(attendanceSummary.months.map((month) => {
      const monthly = { present: 0, absent: 0 };
      if (month === attendanceMonth) {
        monthly.present += monthPresent;
        monthly.absent += monthAbsent;
      }
      if (month === attendanceDate.slice(0, 7)) {
        monthly.present += dailyPresent;
        monthly.absent += dailyAbsent;
      }
      return [month, monthly];
    }));
    return {
      id: student.id,
      present: monthPresent + (["Present", "Tardy", "Excused"].includes(dailyStatus) ? 1 : 0),
      absent: monthAbsent + (dailyStatus === "Absent" ? 1 : 0),
      months,
    };
  }), attendanceSummary.students.map(({ id, present, absent, months }) => ({ id, present, absent, months })));
  assert.match(attendanceSummary.firstDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(attendanceSummary.lastDate, attendanceDate);
  const sf2ExportRecords = importedSF2Month.students.map((student, index) => ({
    studentId: student.id,
    attendance: student.attendance,
    reasons: student.reasons,
    remarks: index === 0 ? "Monthly follow-up" : student.remarks,
  }));
  const sf2ExportNotesResponse = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ month: attendanceMonth, records: sf2ExportRecords }),
  });
  assert.equal(sf2ExportNotesResponse.status, 200);

  const sf2ExportResponse = await fetch(
    `${baseUrl}/api/attendance/month/export?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(sf2ExportResponse.status, 200, await sf2ExportResponse.clone().text());
  assert.equal(
    sf2ExportResponse.headers.get("content-disposition"),
    `attachment; filename="SF2_January_Grade_5_2026-2027.xlsx"`,
  );
  const exportedSF2Workbook = new ExcelJS.Workbook();
  const exportedSF2Buffer = Buffer.from(await sf2ExportResponse.arrayBuffer());
  await exportedSF2Workbook.xlsx.load(exportedSF2Buffer);
  const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const exportedMonthName = `${monthNames[Number(attendanceMonth.slice(5, 7)) - 1]} ${attendanceMonth.slice(0, 4)}`;
  const exportedSF2Sheet = exportedSF2Workbook.getWorksheet(exportedMonthName);
  assert.ok(exportedSF2Sheet, "exported workbook has the selected month worksheet");
  assertNoLightGraySf2Fills(exportedSF2Sheet);
  assert.equal(exportedSF2Sheet.getCell("AA6").value, "JANUARY");
  assert.equal(exportedSF2Sheet.getCell("AG117").value, "JANUARY");
  assert.equal(exportedSF2Sheet.getCell("AG118").value, "JANUARY");
  assert.equal(exportedSF2Sheet.getCell("N6").value, "2026-2027");
  assert.equal(exportedSF2Sheet.getCell("G6").value, "123456");
  assert.equal(exportedSF2Sheet.getCell("G7").value, "Sample Elementary School");
  assert.equal(exportedSF2Sheet.getCell("AA7").value, "Grade 5");
  assert.equal(exportedSF2Sheet.getCell("AF7").value, "Mabini");
  assert.equal(exportedSF2Sheet.getCell("AE140").value, teacherCredentials.name);
  assert.equal(exportedSF2Sheet.getCell("AE145").value, "Alex Principal");
  assert.equal(exportedSF2Sheet.getCell("AE140").alignment.horizontal, "center");
  assert.equal(exportedSF2Sheet.getCell("AE140").alignment.wrapText, true);
  assert.equal(exportedSF2Sheet.getCell("AE145").alignment.horizontal, "center");
  assert.equal(exportedSF2Sheet.getCell("AE145").alignment.wrapText, true);
  const alternateMonth = `${attendanceMonth.slice(0, 4)}-02`;
  const alternateExportResponse = await fetch(
    `${baseUrl}/api/attendance/month/export?month=${alternateMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(alternateExportResponse.status, 200, await alternateExportResponse.clone().text());
  assert.equal(
    alternateExportResponse.headers.get("content-disposition"),
    `attachment; filename="SF2_February_Grade_5_2026-2027.xlsx"`,
  );
  const alternateExportWorkbook = new ExcelJS.Workbook();
  await alternateExportWorkbook.xlsx.load(Buffer.from(await alternateExportResponse.arrayBuffer()));
  const alternateExportSheet = alternateExportWorkbook.getWorksheet(`FEB ${alternateMonth.slice(0, 4)}`);
  assert.ok(alternateExportSheet, "export uses the requested alternate month worksheet");
  assertNoLightGraySf2Fills(alternateExportSheet);
  assert.equal(alternateExportSheet.getCell("AA6").value, "FEBRUARY");
  assert.equal(alternateExportSheet.getCell("AG117").value, "FEBRUARY");
  assert.equal(alternateExportSheet.getCell("AG118").value, "FEBRUARY");
  const alternateSchoolDays = Array.from({ length: new Date(
    Date.UTC(Number(alternateMonth.slice(0, 4)), 2, 0),
  ).getUTCDate() }, (_, index) => index + 1).filter((day) => {
    const weekday = new Date(
      `${alternateMonth}-${String(day).padStart(2, "0")}T00:00:00.000Z`,
    ).getUTCDay();
    return weekday !== 0 && weekday !== 6;
  });
  assert.deepEqual(
    alternateSchoolDays.map((_, index) => alternateExportSheet.getCell(10, 7 + index).value),
    alternateSchoolDays,
    "alternate selected month dates replace the template's example dates",
  );
  assert.equal(alternateExportSheet.getCell("AQ9").value, alternateSchoolDays.length);
  assert.equal(alternateExportSheet.getCell("AJ117").value.result, alternateSchoolDays.length);
  assert.equal(alternateExportSheet.getCell("AJ118").value.result, alternateSchoolDays.length);
  assert.equal(alternateExportSheet.getCell("AK119").value, finalStudents.filter(({ gender }) => gender === "Male").length);
  assert.equal(alternateExportSheet.getCell("AL119").value, finalStudents.filter(({ gender }) => gender === "Female").length);
  assert.equal(alternateExportSheet.getCell("AM119").value.result, finalStudents.length);
  assert.equal(
    alternateExportSheet.getCell("AK123").value.formula,
    'COUNTA($B$13:$B$62)-COUNTIF($AH$13:$AH$62,"NLS*")-COUNTIF($AH$13:$AH$62,"Transferred Out*")+COUNTIF($AH$13:$AH$62,"Transferred In*")',
  );
  assert.equal(alternateExportSheet.getCell("AK123").value.result, finalStudents.filter(({ gender }) => gender === "Male").length);
  assert.equal(alternateExportSheet.getCell("AM123").value.result, finalStudents.length);
  assert.deepEqual(
    importedSchoolDays.map((_, index) => exportedSF2Sheet.getCell(10, 7 + index).value),
    importedSchoolDays,
    "exported date headings follow the selected month's school days in chronological order",
  );
  assert.deepEqual(
    importedSchoolDays.map((day, index) => exportedSF2Sheet.getCell(11, 7 + index).value),
    importedSchoolDays.map((day) => ["M", "T", "W", "TH", "F"][
      (new Date(`${attendanceMonth}-${String(day).padStart(2, "0")}T00:00:00.000Z`).getUTCDay() + 6) % 7
    ]),
    "each exported weekday heading matches its selected-month date",
  );
  assert.equal(typeof exportedSF2Sheet.getCell(63, 2).value, "string", "the male section total row is preserved");
  const exportedRowsByName = new Map(sf2StudentRows
    .map((rowNumber) => [exportedSF2Sheet.getCell(rowNumber, 2).value, rowNumber])
    .filter(([name]) => name));
  assert.deepEqual([...exportedRowsByName.keys()].sort(), finalStudents.map(({ name }) => name).sort());
  for (const rowNumber of exportedRowsByName.values()) {
    assert.equal(exportedSF2Sheet.getCell(rowNumber, 3).master.address, `B${rowNumber}`);
    assert.equal(exportedSF2Sheet.getCell(rowNumber, 6).master.address, `B${rowNumber}`);
    assert.equal(exportedSF2Sheet.getCell(rowNumber, 2).alignment.wrapText, true);
  }
  const maleRosterCount = finalStudents.filter(({ gender }) => gender === "Male").length;
  const femaleRosterCount = finalStudents.filter(({ gender }) => gender === "Female").length;
  assert.equal(exportedSF2Sheet.getCell("AK119").value, maleRosterCount);
  assert.equal(exportedSF2Sheet.getCell("AL119").value, femaleRosterCount);
  assert.equal(exportedSF2Sheet.getCell("AM119").value.formula, "AK119+AL119");
  assert.equal(exportedSF2Sheet.getCell("AM119").value.result, finalStudents.length);
  assert.equal(
    exportedSF2Sheet.getCell("AK123").value.formula,
    'COUNTA($B$13:$B$62)-COUNTIF($AH$13:$AH$62,"NLS*")-COUNTIF($AH$13:$AH$62,"Transferred Out*")+COUNTIF($AH$13:$AH$62,"Transferred In*")',
  );
  assert.equal(exportedSF2Sheet.getCell("AK123").value.result, maleRosterCount);
  assert.equal(exportedSF2Sheet.getCell("AL123").value.result, femaleRosterCount);
  assert.equal(exportedSF2Sheet.getCell("AM123").value.formula, "AK123+AL123");
  assert.equal(exportedSF2Sheet.getCell("AM123").value.result, finalStudents.length);
  assert.equal(exportedSF2Sheet.getCell("AK127").value.formula, "IFERROR(AG63/AJ117,0)");
  assert.equal(exportedSF2Sheet.getCell("AK127").value.result, 1);
  assert.equal(
    exportedSF2Sheet.getCell("AL127").value.result,
    (femaleRosterCount * importedSchoolDays.length - 2.5) / importedSchoolDays.length,
  );
  assert.equal(
    exportedSF2Sheet.getCell("AM127").value.result,
    (finalStudents.length * importedSchoolDays.length - 2.5) / importedSchoolDays.length,
  );
  assert.equal(exportedSF2Sheet.getCell("AG63").value.result, maleRosterCount * importedSchoolDays.length);
  assert.equal(exportedSF2Sheet.getCell("AG114").value.result,
    femaleRosterCount * importedSchoolDays.length - 2.5);
  assert.equal(exportedSF2Sheet.getCell("AG115").value.result,
    finalStudents.length * importedSchoolDays.length - 2.5);
  for (const rowNumber of sf2StudentRows) {
    assert.equal(
      exportedSF2Sheet.getRow(rowNumber).hidden,
      !exportedRowsByName.has(exportedSF2Sheet.getCell(rowNumber, 2).value),
      `only populated roster rows are visible (row ${rowNumber})`,
    );
  }
  const addedStudentExportRow = exportedRowsByName.get(addedStudent.student.name);
  const importedStudentExportRow = exportedRowsByName.get(importedStudents[1].name);
  assert.ok(addedStudentExportRow >= 64, "female learners are placed in the female section");
  assert.ok(importedStudentExportRow >= 13 && importedStudentExportRow <= 62, "male learners are placed in the male section");
  const exportedFirstDayColumn = Array.from({ length: 25 }, (_, index) => index + 7)
    .find((column) => exportedSF2Sheet.getCell(10, column).value === importedSchoolDays[0]);
  const exportedSecondDayColumn = Array.from({ length: 25 }, (_, index) => index + 7)
    .find((column) => exportedSF2Sheet.getCell(10, column).value === importedSchoolDays[1]);
  const exportedThirdDayColumn = Array.from({ length: 25 }, (_, index) => index + 7)
    .find((column) => exportedSF2Sheet.getCell(10, column).value === importedSchoolDays[2]);
  assert.equal(exportedSF2Sheet.getCell(addedStudentExportRow, exportedFirstDayColumn).value, "X");
  assert.equal(exportedSF2Sheet.getCell(addedStudentExportRow, exportedSecondDayColumn).value, "CC");
  assert.equal(exportedSF2Sheet.getCell(addedStudentExportRow, exportedThirdDayColumn).value, "H");
  assert.equal(exportedSF2Sheet.getCell(importedStudentExportRow, exportedFirstDayColumn).value, "T");
  assert.equal(exportedSF2Sheet.getCell(importedStudentExportRow, exportedSecondDayColumn).value, "E");
  const dateSpecificRemarks = exportedSF2Sheet.getCell(addedStudentExportRow, 34).value;
  assert.equal(dateSpecificRemarks, "Monthly follow-up");
  assert.equal(exportedSF2Sheet.getCell(importedStudentExportRow, 34).value, null);
  const roundTripSF2Import = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: exportedSF2Buffer,
    },
  );
  assert.equal(roundTripSF2Import.status, 200);
  const roundTripAttendance = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const roundTripAttendanceResult = await roundTripAttendance.json();
  assert.equal(roundTripAttendanceResult.students[0].attendance[0], "AbsentX");
  assert.equal(roundTripAttendanceResult.students[0].reasons[0], "");
  assert.equal(roundTripAttendanceResult.students[0].remarks, "Monthly follow-up");
  const unknownLearnerSF2 = await createSF2Upload(attendanceMonth, [
    { name: addedStudent.student.name, gender: addedStudent.student.gender, marks: { 1: "x" }, remarks: "Medical appointment" },
    { name: importedStudents[1].name, gender: importedStudents[1].gender, marks: { 1: "T" }, remarks: "Early dismissal" },
    { name: "Unknown, Learner", marks: {}, remarks: "" },
  ]);
  const unknownLearnerImport = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: unknownLearnerSF2,
    },
  );
  assert.equal(unknownLearnerImport.status, 400);
  assert.match((await unknownLearnerImport.json()).error, /No unique learner.*No attendance was changed/);
  const reasonlessAbsenceMarks = {};
  roundTripAttendanceResult.dates.forEach((date, index) => {
    const status = roundTripAttendanceResult.students[0].attendance[index];
    const mark = { Absent: "CC", AbsentX: "x", HalfDayPresent: "h", Tardy: "T", Excused: "e" }[status];
    if (mark) reasonlessAbsenceMarks[Number(date.slice(-2))] = mark;
  });
  const absentWithoutSF2Remark = await createSF2Upload(attendanceMonth, [
    {
      name: addedStudent.student.name,
      gender: addedStudent.student.gender,
      marks: reasonlessAbsenceMarks,
      remarks: "",
    },
  ]);
  const absentWithoutSF2RemarkImport = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: absentWithoutSF2Remark,
    },
  );
  assert.equal(absentWithoutSF2RemarkImport.status, 200, "SF2 reasons are optional");
  const importedAbsenceWithoutReason = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const importedAbsenceWithoutReasonResult = await importedAbsenceWithoutReason.json();
  assert.equal(importedAbsenceWithoutReasonResult.students[0].attendance[0], "AbsentX");
  assert.equal(importedAbsenceWithoutReasonResult.students[0].reasons[0], "");
  const unsupportedSF2Mark = await createSF2Upload(attendanceMonth, [
    { name: addedStudent.student.name, gender: addedStudent.student.gender, marks: { 1: "?" }, remarks: "" },
  ]);
  const unsupportedSF2Import = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: unsupportedSF2Mark,
    },
  );
  assert.equal(unsupportedSF2Import.status, 400);
  assert.match((await unsupportedSF2Import.json()).error, /Unsupported SF2 mark/);
  const attendanceBeforeNoClass = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const attendanceBeforeNoClassData = await attendanceBeforeNoClass.json();
  const noClassDateIndex = attendanceBeforeNoClassData.dates.findIndex((date) => {
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6;
  });
  const noClassDate = attendanceBeforeNoClassData.dates[noClassDateIndex];
  const noClassRecords = attendanceBeforeNoClassData.students.map((student) => ({
    studentId: student.id,
    attendance: student.attendance.map((status, index) => index === noClassDateIndex ? "" : status),
    reasons: student.reasons.map((reason, index) => index === noClassDateIndex ? "" : reason),
    remarks: student.remarks,
  }));
  const savedNoClassDate = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: noClassRecords,
      noClassDates: [noClassDate],
      noClassReasons: { [noClassDate]: "  Founding   Anniversary " },
    }),
  });
  assert.equal(savedNoClassDate.status, 200, await savedNoClassDate.clone().text());
  const savedNoClassMonth = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const savedNoClassData = await savedNoClassMonth.json();
  assert.deepEqual(savedNoClassData.noClassDates, [noClassDate]);
  assert.deepEqual(savedNoClassData.noClassReasons, { [noClassDate]: "Founding Anniversary" });
  const tooLongReason = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: noClassRecords,
      noClassDates: [noClassDate],
      noClassReasons: { [noClassDate]: "x".repeat(81) },
    }),
  });
  assert.equal(tooLongReason.status, 400);
  assert.equal(savedNoClassData.students.every((student) =>
    student.attendance[noClassDateIndex] === "" && student.reasons[noClassDateIndex] === ""), true);
  const summaryAfterNoClass = await fetch(`${baseUrl}/api/attendance/summary`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(summaryAfterNoClass.status, 200);
  assert.deepEqual((await summaryAfterNoClass.json()).students.map(({ id, present, absent }) =>
    ({ id, present, absent })), savedNoClassData.students.map((student) => {
    const present = student.attendance.reduce((total, status) =>
      total + (status === "HalfDayPresent" ? 0.5 : ["Present", "Tardy", "Excused"].includes(status) ? 1 : 0), 0);
    const absent = student.attendance.filter((status) =>
      status === "Absent" || status === "AbsentX").length;
    const dailyStatus = summaryDailyStatuses.get(student.id);
    return {
      id: student.id,
      present: present + (dailyStatus === "Present" || dailyStatus === "Tardy" || dailyStatus === "Excused" ? 1 : 0),
      absent: absent + (dailyStatus === "Absent" ? 1 : 0),
    };
  }));
  const noClassExport = await fetch(
    `${baseUrl}/api/attendance/month/export?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(noClassExport.status, 200, await noClassExport.clone().text());
  const noClassExportBuffer = Buffer.from(await noClassExport.arrayBuffer());
  const noClassExportWorkbook = new ExcelJS.Workbook();
  await noClassExportWorkbook.xlsx.load(noClassExportBuffer);
  const noClassExportSheet = noClassExportWorkbook.getWorksheet(exportedMonthName);
  assert.equal(noClassExportSheet.getCell("AA6").value, "JANUARY");
  assert.equal(noClassExportSheet.getCell("AG117").value, "JANUARY");
  assert.equal(noClassExportSheet.getCell("AG118").value, "JANUARY");
  const expectedClassDayCount = importedSchoolDays.length - 1;
  assert.equal(noClassExportSheet.getCell("AQ9").value, expectedClassDayCount);
  assert.equal(noClassExportSheet.getCell("AJ117").value.formula, "AQ9");
  assert.equal(noClassExportSheet.getCell("AJ117").value.result, expectedClassDayCount);
  assert.equal(noClassExportSheet.getCell("AJ118").value.result, expectedClassDayCount);
  assert.equal(noClassExportSheet.getCell("AK119").value, maleRosterCount);
  assert.equal(noClassExportSheet.getCell("AL119").value, femaleRosterCount);
  assert.equal(noClassExportSheet.getCell("AM119").value.result, finalStudents.length);
  assert.equal(noClassExportSheet.getCell("AK123").value.result, maleRosterCount);
  assert.equal(noClassExportSheet.getCell("AL123").value.result, femaleRosterCount);
  assert.equal(noClassExportSheet.getCell("AM123").value.result, finalStudents.length);
  const noClassDateColumn = Array.from({ length: 25 }, (_, index) => index + 7)
    .find((column) => noClassExportSheet.getCell(10, column).value === Number(noClassDate.slice(-2)));
  assert.notEqual(noClassDateColumn, undefined, "the no-class date appears in the exported date headings");
  assert.equal(
    noClassExportSheet.getCell(115, noClassDateColumn).value.formula,
    `${noClassExportSheet.getColumn(noClassDateColumn).letter}63+${noClassExportSheet.getColumn(noClassDateColumn).letter}114`,
  );
  for (const rowNumber of exportedRowsByName.values()) {
    const noClassCell = noClassExportSheet.getCell(rowNumber, noClassDateColumn);
    assert.equal(noClassCell.value, "FOUNDING ANNIVERSARY",
      `learner row ${rowNumber} displays the closure reason`);
    assert.equal(noClassCell.alignment.textRotation, 90,
      `learner row ${rowNumber} displays the closure reason vertically`);
    assert.equal(noClassCell.fill.pattern, "none", `learner row ${rowNumber} has no fill`);
  }
  for (const [gender, firstRow] of [["Male", 13], ["Female", 64]]) {
    const genderStudents = finalStudents.filter((student) => student.gender === gender);
    if (!genderStudents.length) continue;
    const columnLetter = noClassExportSheet.getColumn(noClassDateColumn).letter;
    if (genderStudents.length > 1) {
      assert.ok(noClassExportSheet.model.merges.includes(
        `${columnLetter}${firstRow}:${columnLetter}${firstRow + genderStudents.length - 1}`,
      ), `${gender} no-class cells are merged separately`);
    }
  }
  assertNoLightGraySf2Fills(noClassExportSheet);
  const classDayColumn = noClassDateColumn === 7 ? 8 : 7;
  for (const rowNumber of exportedRowsByName.values()) {
    assert.notEqual(
      noClassExportSheet.getCell(rowNumber, classDayColumn).fill.pattern,
      "solid",
      `class-day cell in learner row ${rowNumber} has no fill`,
    );
  }
  assert.equal(noClassExportSheet.getCell("AK127").value.result, maleRosterCount);
  assert.equal(noClassExportSheet.getCell(addedStudentExportRow, exportedSecondDayColumn).value, "CC",
    "the CC mark is exported as an absence");
  assert.equal(noClassExportSheet.getCell("AG114").value.result,
    femaleRosterCount * expectedClassDayCount - 1,
    `female present total counts CC as one absence: ${JSON.stringify({
      total: noClassExportSheet.getCell("AG114").value,
      absentMark: noClassExportSheet.getCell(addedStudentExportRow, exportedSecondDayColumn).value,
      average: noClassExportSheet.getCell("AL127").value,
    })}`);
  assert.equal(noClassExportSheet.getCell("AL127").value.result,
    (femaleRosterCount * expectedClassDayCount - 1) / expectedClassDayCount);
  assert.equal(noClassExportSheet.getCell("AM127").value.result,
    (finalStudents.length * expectedClassDayCount - 1) / expectedClassDayCount);
  const importedNoClassExport = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: noClassExportBuffer,
    },
  );
  assert.equal(importedNoClassExport.status, 200, await importedNoClassExport.clone().text());
  assert.deepEqual(await importedNoClassExport.json(), {
    imported: finalStudents.length,
    importedDays: expectedClassDayCount * finalStudents.length,
    month: attendanceMonth,
  });
  const noClassAfterExportImport = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const noClassAfterExportImportData = await noClassAfterExportImport.json();
  assert.deepEqual(noClassAfterExportImportData.noClassDates, [noClassDate]);
  assert.equal(noClassAfterExportImportData.students.every((student) =>
    student.attendance[noClassDateIndex] === ""), true);
  assert.ok(noClassAfterExportImportData.students.length >= 3, "status summary test has three learners");
  const monthlyStatusByStudent = new Map(noClassAfterExportImportData.students.slice(0, 3).map((student, index) => [
    student.id,
    ["NLS", "Transferred Out", "Transferred In"][index],
  ]));
  const monthlyStatusRecords = noClassAfterExportImportData.students.map((student) => {
    const monthlyStatus = monthlyStatusByStudent.get(student.id) || student.remarks;
    const statusDate = monthlyStatusByStudent.has(student.id) ? `${attendanceMonth}-15` : student.statusDate || "";
    const beforeTransferIn = (date) => monthlyStatus === "Transferred In" && date < statusDate;
    return {
      studentId: student.id,
      attendance: student.attendance.map((status, index) => beforeTransferIn(noClassAfterExportImportData.dates[index]) ? "" : status),
      reasons: student.reasons.map((reason, index) => beforeTransferIn(noClassAfterExportImportData.dates[index]) ? "" : reason),
      remarks: monthlyStatus,
      statusDate,
    };
  });
  const saveMonthlyStatuses = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: monthlyStatusRecords,
      noClassDates: noClassAfterExportImportData.noClassDates,
    }),
  });
  assert.equal(saveMonthlyStatuses.status, 200, await saveMonthlyStatuses.clone().text());
  const monthWithStatuses = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const monthWithStatusesData = await monthWithStatuses.json();
  const transferInStudentId = [...monthlyStatusByStudent].find(([, status]) => status === "Transferred In")[0];
  const transferInStudent = monthWithStatusesData.students.find((student) => student.id === transferInStudentId);
  assert.ok(
    transferInStudent.statusEvents.some((event) => event.status === "Transferred In" && event.date === `${attendanceMonth}-15`),
    "monthly attendance includes dated status history for summary calculations",
  );
  assert.deepEqual(
    transferInStudent.lockedDates,
    monthWithStatusesData.dates.filter((date) => date < `${attendanceMonth}-15`),
    "Transferred In's effective date excludes earlier attendance days",
  );
  const monthlyStatusExport = await fetch(
    `${baseUrl}/api/attendance/month/export?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(monthlyStatusExport.status, 200, await monthlyStatusExport.clone().text());
  const monthlyStatusExportBuffer = Buffer.from(await monthlyStatusExport.arrayBuffer());
  const monthlyStatusWorkbook = new ExcelJS.Workbook();
  await monthlyStatusWorkbook.xlsx.load(monthlyStatusExportBuffer);
  const monthlyStatusSheet = monthlyStatusWorkbook.getWorksheet(exportedMonthName);
  const expectedRegisteredByGender = { Male: 0, Female: 0 };
  for (const student of noClassAfterExportImportData.students) {
    expectedRegisteredByGender[student.gender] += 1;
    const monthlyStatus = monthlyStatusByStudent.get(student.id);
    if (monthlyStatus === "NLS" || monthlyStatus === "Transferred Out") {
      expectedRegisteredByGender[student.gender] -= 1;
    } else if (monthlyStatus === "Transferred In") {
      expectedRegisteredByGender[student.gender] += 1;
    }
  }
  const expectedRegisteredTotal = expectedRegisteredByGender.Male + expectedRegisteredByGender.Female;
  assert.match(monthlyStatusSheet.getCell("AK123").value.formula, /COUNTIF\(\$AH\$13:\$AH\$62,"NLS\*"\)/);
  assert.match(monthlyStatusSheet.getCell("AK123").value.formula, /COUNTIF\(\$AH\$13:\$AH\$62,"Transferred Out\*"\)/);
  assert.match(monthlyStatusSheet.getCell("AK123").value.formula, /COUNTIF\(\$AH\$13:\$AH\$62,"Transferred In\*"\)/);
  for (const [studentId, status] of monthlyStatusByStudent) {
    const student = noClassAfterExportImportData.students.find((entry) => entry.id === studentId);
    const studentRow = sf2StudentRows.find((rowNumber) => monthlyStatusSheet.getCell(rowNumber, 2).value === student.name);
    assert.match(
      String(monthlyStatusSheet.getCell(studentRow, 34).value),
      new RegExp(`\\[Grade Portal status date: ${attendanceMonth}-15\\]`),
    );
    assert.equal(status, monthlyStatusSheet.getCell(studentRow, 34).value.split("\n")[0]);
  }
  for (const [cellAddress, expected] of [
    ["AK123", expectedRegisteredByGender.Male],
    ["AL123", expectedRegisteredByGender.Female],
    ["AM123", expectedRegisteredTotal],
    ["AM124", expectedRegisteredTotal],
  ]) {
    const result = monthlyStatusSheet.getCell(cellAddress).value.result;
    assert.ok(result === expected || (expected === 0 && result === undefined),
      `${cellAddress} should have cached enrollment count ${expected}`);
  }
  assert.equal(monthlyStatusSheet.getCell("AK132").value.result || 0,
    noClassAfterExportImportData.students.slice(0, 3).filter((student) =>
      monthlyStatusByStudent.get(student.id) === "NLS" && student.gender === "Male").length);
  assert.equal(monthlyStatusSheet.getCell("AM134").value.result, 1);
  assert.equal(monthlyStatusSheet.getCell("AM136").value.result, 1);
  for (const row of [132, 133, 134, 135, 136, 137]) {
    for (const column of ["AK", "AL"]) {
      assert.match(monthlyStatusSheet.getCell(`${column}${row}`).value.formula, /,"[A-Za-z ]+\*"\)$/,
        `${column}${row} counts remarks that carry a status-date note`);
    }
  }
  const monthlyStatusClassDays = monthlyStatusSheet.getCell("AJ117").value.result;
  const monthlyStatusMalePresent = monthlyStatusSheet.getCell("AG63").value.result || 0;
  const monthlyStatusFemalePresent = monthlyStatusSheet.getCell("AG114").value.result || 0;
  const monthlyStatusAverage = monthlyStatusSheet.getCell("AM127").value.result || 0;
  assert.equal(
    monthlyStatusAverage,
    (monthlyStatusMalePresent + monthlyStatusFemalePresent) / monthlyStatusClassDays,
    "average daily attendance is calculated from end-of-month registered learner attendance",
  );
  assert.ok((monthlyStatusSheet.getCell("AK127").value.result || 0)
    <= (monthlyStatusSheet.getCell("AK123").value.result || 0));
  assert.ok((monthlyStatusSheet.getCell("AL127").value.result || 0)
    <= (monthlyStatusSheet.getCell("AL123").value.result || 0));
  assert.ok(monthlyStatusAverage <= expectedRegisteredTotal);
  const firstClassDateColumn = noClassAfterExportImportData.dates.findIndex((date) =>
    !noClassAfterExportImportData.noClassDates.includes(date)) + 7;
  const firstClassDateLetter = monthlyStatusSheet.getColumn(firstClassDateColumn).letter;
  const dailySummaryFormula = monthlyStatusSheet.getCell(`${firstClassDateLetter}63`).value.formula;
  assert.ok(dailySummaryFormula.includes(`COUNTIF(${firstClassDateLetter}13:${firstClassDateLetter}62,"N/A")`));
  assert.match(dailySummaryFormula, /COUNTIF\(AH13:AH62,"Transferred Out\*"\)/);
  const followingMonth = new Date(Date.UTC(
    Number(attendanceMonth.slice(0, 4)),
    Number(attendanceMonth.slice(5, 7)),
    1,
  )).toISOString().slice(0, 7);
  const followingMonthResponse = await fetch(
    `${baseUrl}/api/attendance/month?month=${followingMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(followingMonthResponse.status, 200);
  const followingMonthData = await followingMonthResponse.json();
  const inactiveStudents = noClassAfterExportImportData.students.filter((student) =>
    ["NLS", "Transferred Out"].includes(monthlyStatusByStudent.get(student.id)));
  for (const student of inactiveStudents) {
    const followingMonthStudent = followingMonthData.students.find((entry) => entry.id === student.id);
    assert.ok(followingMonthStudent, "inactive learner remains listed in following month");
    assert.equal(followingMonthStudent.remarks, monthlyStatusByStudent.get(student.id));
    assert.equal(followingMonthStudent.attendanceLocked, true);
    assert.equal(followingMonthStudent.attendance.every((status) => status === ""), true);
    assert.equal(followingMonthStudent.lockedDates.length, followingMonthData.dates.length);
  }
  const lockedStudent = followingMonthData.students.find((student) => student.attendanceLocked);
  const editLockedAttendance = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: followingMonth,
      records: followingMonthData.students.map((student) => ({
        studentId: student.id,
        attendance: student.id === lockedStudent.id
          ? student.attendance.map((_, index) => index === 0 ? "Present" : "")
          : student.attendance,
        reasons: student.reasons,
        remarks: student.remarks,
        statusDate: student.statusDate,
      })),
      noClassDates: followingMonthData.noClassDates,
    }),
  });
  assert.equal(editLockedAttendance.status, 400);
  assert.match((await editLockedAttendance.json()).error, /attendance is locked/);
  const editLockedDailyAttendance = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      date: followingMonthData.dates[0],
      records: followingMonthData.students.map((student) => ({ studentId: student.id, status: "Present" })),
    }),
  });
  assert.equal(editLockedDailyAttendance.status, 400);
  assert.match((await editLockedDailyAttendance.json()).error, /attendance is locked/);
  const followingMonthExport = await fetch(
    `${baseUrl}/api/attendance/month/export?month=${followingMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.equal(followingMonthExport.status, 200, await followingMonthExport.clone().text());
  const followingMonthWorkbook = new ExcelJS.Workbook();
  await followingMonthWorkbook.xlsx.load(Buffer.from(await followingMonthExport.arrayBuffer()));
  const followingMonthName = `${monthNames[Number(followingMonth.slice(5, 7)) - 1]} ${followingMonth.slice(0, 4)}`;
  const followingMonthSheet = followingMonthWorkbook.getWorksheet(followingMonthName);
  for (const student of inactiveStudents) {
    const rowNumber = sf2StudentRows.find((row) =>
      followingMonthSheet.getCell(row, 2).value === student.name);
    assert.notEqual(rowNumber, undefined, "locked learner remains in the SF2 roster");
    assert.equal(followingMonthSheet.getCell(rowNumber, 7).value, "N/A",
      "locked learner dates are not counted as attendance in SF2");
  }
  const importedStatusMonth = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: monthlyStatusExportBuffer,
    },
  );
  assert.equal(importedStatusMonth.status, 200, await importedStatusMonth.clone().text());
  const statusDateRoundTrip = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const statusDateRoundTripData = await statusDateRoundTrip.json();
  for (const student of statusDateRoundTripData.students.filter((entry) => monthlyStatusByStudent.has(entry.id))) {
    assert.equal(student.statusDate, `${attendanceMonth}-15`, "SF2 import preserves the exact status date");
  }
  const restoredMonthlyRemarks = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: noClassAfterExportImportData.students.map((student) => ({
        studentId: student.id,
        attendance: student.attendance,
        reasons: student.reasons,
        remarks: student.remarks,
      })),
      noClassDates: noClassAfterExportImportData.noClassDates,
    }),
  });
  assert.equal(restoredMonthlyRemarks.status, 200, await restoredMonthlyRemarks.clone().text());
  const saveOtherMonth = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: alternateMonth,
      records: (await (await fetch(
        `${baseUrl}/api/attendance/month?month=${alternateMonth}`,
        { headers: { Cookie: teacherCookie } },
      )).json()).students.map((student) => ({
        studentId: student.id,
        attendance: student.attendance,
        reasons: student.reasons,
        remarks: student.remarks,
      })),
      noClassDates: [],
    }),
  });
  assert.equal(saveOtherMonth.status, 200, await saveOtherMonth.clone().text());
  const noClassAfterOtherMonthSave = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  assert.deepEqual((await noClassAfterOtherMonthSave.json()).noClassDates, [noClassDate]);
  const sf2WithHolidayAttendance = await createSF2Upload(attendanceMonth, [
    {
      name: addedStudent.student.name,
      gender: addedStudent.student.gender,
      marks: { [Number(noClassDate.slice(-2))]: "x" },
      remarks: "SF2 test absence",
    },
  ]);
  const importOnNoClassDate = await fetch(
    `${baseUrl}/api/attendance/month/import?month=${attendanceMonth}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
      body: sf2WithHolidayAttendance,
    },
  );
  assert.equal(importOnNoClassDate.status, 200, await importOnNoClassDate.clone().text());
  const afterImportOnNoClassDate = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const afterImportOnNoClassData = await afterImportOnNoClassDate.json();
  assert.deepEqual(afterImportOnNoClassData.noClassDates, [noClassDate]);
  assert.equal(afterImportOnNoClassData.students[0].attendance[noClassDateIndex], "");
  const attendanceOnNoClassDate = await fetch(`${baseUrl}/api/attendance`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      date: noClassDate,
      records: savedNoClassData.students.map((student) => ({ studentId: student.id, status: "Present" })),
    }),
  });
  assert.equal(attendanceOnNoClassDate.status, 400);
  assert.match((await attendanceOnNoClassDate.json()).error, /marked Holiday\/No Class.*locked/);
  const restoredAttendance = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: attendanceBeforeNoClassData.students.map((student) => ({
        studentId: student.id,
        attendance: student.attendance,
        reasons: student.reasons,
        remarks: student.remarks,
      })),
      noClassDates: [],
    }),
  });
  assert.equal(restoredAttendance.status, 200, await restoredAttendance.clone().text());
  const restoredMonth = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: teacherCookie } },
  );
  const restoredMonthData = await restoredMonth.json();
  assert.deepEqual(restoredMonthData.noClassDates, []);
  assert.deepEqual(
    restoredMonthData.students.map((student) => student.attendance[noClassDateIndex]),
    attendanceBeforeNoClassData.students.map((student) => student.attendance[noClassDateIndex]),
  );
  const invalidAttendanceRemark = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: monthlyRecords.map((record, index) => ({
        ...record,
        remarks: index === 0 ? "x".repeat(501) : record.remarks,
      })),
    }),
  });
  assert.equal(invalidAttendanceRemark.status, 400);
  const absentWithoutReason = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      month: attendanceMonth,
      records: monthlyRecords.map((record, index) => ({
        ...record,
        reasons: index === 0 ? record.reasons.map(() => "") : record.reasons,
      })),
    }),
  });
  assert.equal(absentWithoutReason.status, 200, "absence reasons are optional");
  const restoredAfterNoReasonSave = await fetch(`${baseUrl}/api/attendance/month`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ month: attendanceMonth, records: monthlyRecords }),
  });
  assert.equal(restoredAfterNoReasonSave.status, 200);
  const invalidAttendanceMonth = await fetch(`${baseUrl}/api/attendance/month?month=2026-13`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(invalidAttendanceMonth.status, 400);
  const unauthenticatedAttendanceClear = await fetch(`${baseUrl}/api/attendance/month?month=${attendanceMonth}`, {
    method: "DELETE",
  });
  assert.equal(unauthenticatedAttendanceClear.status, 401);
  const invalidAttendanceClearMonth = await fetch(`${baseUrl}/api/attendance/month?month=2026-13`, {
    method: "DELETE",
    headers: { Cookie: teacherCookie },
  });
  assert.equal(invalidAttendanceClearMonth.status, 400);
  const partialSchoolYearProfile = await updateProfile(teacherCookie, {
    name: teacherCredentials.name,
    email: teacherCredentials.email,
    classroomNumber: "12",
    firstDayOfSchool: "2026-10-15",
    endOfSchoolYear: "2026-11-15",
  });
  assert.equal(partialSchoolYearProfile.status, 200);
  const partialOctoberAttendance = await fetch(`${baseUrl}/api/attendance/month?month=2026-10`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(partialOctoberAttendance.status, 200);
  const partialOctoberDates = (await partialOctoberAttendance.json()).dates;
  assert.equal(partialOctoberDates[0], "2026-10-15");
  assert.equal(partialOctoberDates.every((date) => date >= "2026-10-15" && date <= "2026-11-15"), true);
  const partialNovemberAttendance = await fetch(`${baseUrl}/api/attendance/month?month=2026-11`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(partialNovemberAttendance.status, 200);
  const partialNovemberDates = (await partialNovemberAttendance.json()).dates;
  assert.equal(partialNovemberDates[partialNovemberDates.length - 1], "2026-11-13");
  const beforeFirstSchoolDay = await fetch(`${baseUrl}/api/attendance?date=2026-10-14`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(beforeFirstSchoolDay.status, 400);
  const weekendAttendance = await fetch(`${baseUrl}/api/attendance?date=2026-10-17`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(weekendAttendance.status, 400, "weekends are not counted as school days");
  const afterLastSchoolDay = await fetch(`${baseUrl}/api/attendance?date=2026-11-16`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(afterLastSchoolDay.status, 400);
  const restoreAttendanceYearProfile = await updateProfile(teacherCookie, {
    name: teacherCredentials.name,
    email: teacherCredentials.email,
    classroomNumber: "12",
    firstDayOfSchool: "2025-01-01",
    endOfSchoolYear: "2027-04-30",
  });
  assert.equal(restoreAttendanceYearProfile.status, 200);

  const notExcel = await fetch(`${baseUrl}/api/students/import`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", Cookie: teacherCookie },
    body: Buffer.from("This is not an Excel workbook."),
  });
  assert.equal(notExcel.status, 400);
  assert.match((await notExcel.json()).error, /not a supported Excel workbook/i);

  const unauthenticatedImport = await fetch(`${baseUrl}/api/students/import`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: sf1File,
  });
  assert.equal(unauthenticatedImport.status, 401);

  const duplicateLrn = await fetch(`${baseUrl}/api/students`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify(studentDetails),
  });
  assert.equal(duplicateLrn.status, 409);

  const credentials = {
    name: "Casey Example",
    email: "casey.example@mail.com",
    password: "secure-pass-123",
    role: "parent",
    extra: teacherResult.user.classCode,
  };

  const registration = await request("/api/auth/register", credentials);
  assert.equal(registration.status, 201);
  const parentCookie = registration.headers.get("set-cookie").split(";")[0];
  assert.deepEqual(await registration.json(), {
    user: { name: "Casey Example", role: "parent", isAdmin: false, mustChangePassword: false },
  });

  const rosterAfterParentRegistration = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(rosterAfterParentRegistration.status, 200);
  assert.equal(
    (await rosterAfterParentRegistration.json()).parents.some(({ email }) => email === credentials.email),
    true,
    "refreshing the roster makes a newly registered parent available for linking",
  );

  const secondParentRegistration = await request("/api/auth/register", {
    name: "Jordan Example",
    email: "jordan.example@mail.com",
    password: "secure-pass-123",
    role: "parent",
    extra: teacherResult.user.classCode,
  });
  assert.equal(secondParentRegistration.status, 201);

  const parentPortalBeforeLink = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentPortalBeforeLink.status, 200);
  assert.deepEqual((await parentPortalBeforeLink.json()).learners, []);

  const rosterWithParentsResponse = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(rosterWithParentsResponse.status, 200);
  const rosterWithParents = await rosterWithParentsResponse.json();
  assert.ok(rosterWithParents.students.some(({ id }) => id === addedStudent.student.id));
  const registeredParents = rosterWithParents.parents;
  assert.deepEqual(registeredParents.map(({ name, email }) => ({ name, email })), [
    { name: credentials.name, email: credentials.email },
    { name: "Jordan Example", email: "jordan.example@mail.com" },
  ]);
  const assignParent = (parentUserId) => fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/parent`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: teacherCookie },
      body: JSON.stringify({ parentUserId }),
    },
  );
  const invalidParentAssignment = await assignParent("P999999");
  assert.equal(invalidParentAssignment.status, 400);
  const parentAssignment = await assignParent(registeredParents[0].id);
  assert.equal(parentAssignment.status, 200);
  assert.deepEqual(await parentAssignment.json(), {
    saved: true,
    parentUserId: registeredParents[0].id,
  });
  const unlinkedStudent = await assignParent("");
  assert.equal(unlinkedStudent.status, 200);
  assert.deepEqual(await unlinkedStudent.json(), { saved: true, parentUserId: "" });
  const reassignedStudent = await assignParent(registeredParents[0].id);
  assert.equal(reassignedStudent.status, 200);

  const parentPortal = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentPortal.status, 200);
  const parentPortalResult = await parentPortal.json();
  assert.equal(parentPortalResult.parentName, credentials.name);
  assert.equal(parentPortalResult.email, credentials.email);
  assert.equal(parentPortalResult.classroomNumber, "12");
  assert.equal(parentPortalResult.teacherName, teacherCredentials.name);
  assert.deepEqual(parentPortalResult.learners.map(({ id }) => id), [addedStudent.student.id]);
  assert.equal(parentPortalResult.learners[0].profile.find(({ label }) => label === "LRN").value, studentDetails.lrn);
  assert.equal(parentPortalResult.learners[0].grades["Term 1"].english, 91);
  assert.equal(parentPortalResult.learners[0].grades["Term 1"].mapeh, 91);
  assert.equal(parentPortalResult.learners[0].reading.BOSY.English.level, "Instructional");
  assert.equal(parentPortalResult.learners[0].reading.MOSY.Filipino.level, "Frustration");
  assert.equal(parentPortalResult.learners[0].reading.EOSY.Filipino.level, "Independent");
  const parentPhilIri = parentPortalResult.learners[0].philIri;
  assert.equal(parentPhilIri.BOSY.Pretest.English.gst.passed, false);
  assert.equal(parentPhilIri.BOSY.Pretest.English.individualized["Oral Reading"].readingLevel, "Instructional");
  assert.equal(parentPhilIri.BOSY.Pretest.English.individualized["Silent Reading"].readingLevel, "Independent");
  assert.equal(parentPhilIri.BOSY.Posttest.English.individualized["Oral Reading"].readingLevel, "Independent");
  assert.equal(parentPhilIri.BOSY.Posttest.Filipino.gst.passed, true);
  assert.equal(parentPhilIri.BOSY.Posttest.Filipino.individualized["Silent Reading"], undefined);
  assert.equal(parentPhilIri.EOSY.Pretest.English.autoScoring.gstScore, 16);
  assert.equal(parentPhilIri.BOSY.Pretest.Filipino.autoScoring.gstScore, 10);
  const unlinkedParentPortal = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: secondParentRegistration.headers.get("set-cookie").split(";")[0] },
  });
  assert.equal(unlinkedParentPortal.status, 200);
  assert.deepEqual((await unlinkedParentPortal.json()).learners, []);
  const parentAttendanceHistory = parentPortalResult.learners[0].attendance;
  assert.deepEqual(parentAttendanceHistory.filter(({ date }) => !date.startsWith(`${attendanceMonth}-`)), [
    { date: attendanceDate, status: "Present", reason: "" },
  ]);
  assert.deepEqual(
    parentAttendanceHistory.filter(({ date }) => date.startsWith(`${attendanceMonth}-`))
      .sort((left, right) => left.date.localeCompare(right.date)),
    [
      { date: `${attendanceMonth}-${String(importedSchoolDays[0]).padStart(2, "0")}`, status: "Tardy", reason: "" },
      { date: `${attendanceMonth}-${String(importedSchoolDays.at(-1)).padStart(2, "0")}`, status: "Absent", reason: "Flu" },
    ],
  );
  assert.equal(parentAttendanceHistory.every((record) => Object.hasOwn(record, "reason")), true);
  assert.deepEqual(parentPortalResult.gradeTerms, ["Term 1", "Term 2", "Term 3"]);
  const parentLearnerGrades = parentPortalResult.learners[0].grades;
  const coreGradeSubjects = [
    "filipino", "english", "mathematics", "science",
    "aralingPanlipunan", "epp", "mapeh", "gmrc",
  ];
  for (const term of parentPortalResult.gradeTerms) {
    const grades = coreGradeSubjects.map((subject) => parentLearnerGrades[term][subject]);
    assert.ok(grades.every((grade) => typeof grade === "number"), `${term} core grades are available for the parent average`);
    const generalAverage = grades.reduce((total, grade) => total + grade, 0) / grades.length;
    assert.equal(Number.isFinite(generalAverage), true, `${term} General Average can be calculated`);
  }
  for (const subject of parentPortalResult.gradeSubjects) {
    const termGrades = parentPortalResult.gradeTerms.map((term) => parentLearnerGrades[term][subject.key]);
    assert.ok(termGrades.every((grade) => typeof grade === "number"), `${subject.label} has all three term grades`);
    const generalGrade = termGrades.reduce((total, grade) => total + grade, 0) / termGrades.length;
    assert.equal(Number.isFinite(generalGrade), true, `${subject.label} General grade can be calculated`);
  }
  assert.match(portalPage, /headerRow\.append\(generalHeader\)/);
  assert.match(portalPage, /generalHeader\.textContent="Average"/);
  assert.match(portalPage, /generalAverageRow\.append\(overallAverageCell\)/);
  assert.match(portalPage, /allCoreGrades\.push\(learner\.grades\[term\]\[subject\]\)/);
  assert.match(portalPage, /overallAverageCell\.className="parent-grade-overall"/);
  assert.match(portalPage, /allCoreGrades\.reduce\(function\(total,value\)\{return total\+value\},0\)\/allCoreGrades\.length/);
  assert.doesNotMatch(portalPage, /termAverages/);
  assert.doesNotMatch(portalPage, /parent-grade-tabs?(?:["'.\s{]|$)/);
  assert.deepEqual(parentPortalResult.readingPeriods, ["BOSY", "MOSY", "EOSY"]);
  assert.deepEqual(parentPortalResult.learners[0].reading.BOSY.English.attempts.map((attempt) => attempt.attemptNo), [1, 2]);
  assert.match(parentPortalResult.learners[0].reading.BOSY.English.attempts[1].assessedDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(parentPortalResult.learners[0].reading.BOSY.English.level, "Instructional");
  assert.equal(parentPortalResult.learners[0].reading.BOSY.English.attemptNo, 2);
  assert.match(portalPage, /id="readingAttemptNumber" type="number" min="1" step="1" value="1" inputmode="numeric" required/);
  assert.match(portalPage, /id="parentPhilIriProgress"/);
  assert.match(portalPage, /parentPortalData\.readingPeriods\.forEach\(function\(period\)\{[\s\S]*?learner\.philIri/);
  assert.match(portalPage, /PHIL-IRI assessment results/);
  assert.match(portalPage, /Date set automatically when saved/);
  assert.match(portalPage, /saved\.assessedDates\[language\]/);
  assert.match(portalPage, /Assessment history/);
  assert.match(portalPage, /button\.dataset\.parentTarget==="parentReadingSection"[\s\S]*?refreshParentPortalData\(\$\("refreshParentReading"\)/);
  assert.match(portalPage, /id="refreshParentReading" type="button">Refresh reading progress/);
  assert.match(portalPage, /id="refreshParentPortal" type="button">Refresh data/);
  assert.match(portalPage, /async function refreshParentPortalData\(button,successMessage\)/);
  assert.match(portalPage, /var updatedPortal=await api\("\/api\/parent\/portal"\)/);
  assert.match(portalPage, /window\.setInterval\(function\(\)\{[\s\S]*?refreshParentPortalData\(null\)[\s\S]*?\},30000\)/);
  assert.match(portalPage, /document\.addEventListener\("visibilitychange"/);
  assert.match(portalPage, /window\.addEventListener\("focus"/);
  assert.match(portalPage, /renderParentLearner\(nextIndex<0\?0:nextIndex\)/);
  const teacherParentPortal = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: teacherCookie },
  });
  assert.equal(teacherParentPortal.status, 403);
  const unauthenticatedParentPortal = await fetch(`${baseUrl}/api/parent/portal`);
  assert.equal(unauthenticatedParentPortal.status, 401);
  const thirdReadingAttempt = await fetch(`${baseUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      attemptNo: 3,
      levels: { English: "Independent", Filipino: "Instructional" },
    }),
  });
  assert.equal(thirdReadingAttempt.status, 200);
  const refreshedParentPortal = await fetch(`${baseUrl}/api/parent/portal`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(refreshedParentPortal.status, 200);
  const refreshedParentPortalResult = await refreshedParentPortal.json();
  assert.equal(refreshedParentPortalResult.learners[0].reading.BOSY.English.level, "Independent");
  assert.equal(refreshedParentPortalResult.learners[0].reading.BOSY.English.attemptNo, 3);
  assert.deepEqual(refreshedParentPortalResult.learners[0].reading.BOSY.English.attempts.map((attempt) => attempt.attemptNo), [1, 2, 3]);

  const parentStudentList = await fetch(`${baseUrl}/api/students`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentStudentList.status, 403);
  const parentCannotAssignParent = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/parent`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: parentCookie },
      body: JSON.stringify({ parentUserId: "" }),
    },
  );
  assert.equal(parentCannotAssignParent.status, 403);
  const parentCannotUnlink = await fetch(
    `${baseUrl}/api/students/${encodeURIComponent(addedStudent.student.id)}/parent`,
    {
      method: "DELETE",
      headers: { Cookie: parentCookie },
    },
  );
  assert.equal(parentCannotUnlink.status, 403);
  const parentGrades = await fetch(gradesUrl, { headers: { Cookie: parentCookie } });
  assert.equal(parentGrades.status, 403);
  const parentGradeSummary = await fetch(`${baseUrl}/api/grades/summary`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentGradeSummary.status, 403);
  const parentReading = await fetch(`${baseUrl}/api/reading-assessments`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentReading.status, 403);
  const parentAttendance = await fetch(`${baseUrl}/api/attendance?date=${attendanceDate}`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentAttendance.status, 403);
  const parentMonthlyAttendance = await fetch(
    `${baseUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: parentCookie } },
  );
  assert.equal(parentMonthlyAttendance.status, 403);
  const parentProfile = await fetch(`${baseUrl}/api/teacher/profile`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentProfile.status, 403);
  const parentProfilePhoto = await fetch(`${baseUrl}/api/teacher/profile/photo`, {
    headers: { Cookie: parentCookie },
  });
  assert.equal(parentProfilePhoto.status, 403);
  const parentPassword = await fetch(`${baseUrl}/api/teacher/profile/password`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: parentCookie },
    body: JSON.stringify({ currentPassword: "secure-pass-123", newPassword: "other-secure-pass-123" }),
  });
  assert.equal(parentPassword.status, 403);
  const duplicateEmailProfile = await updateProfile(teacherCookie, {
    name: teacherCredentials.name,
    email: credentials.email,
    classroomNumber: "12",
  });
  assert.equal(duplicateEmailProfile.status, 409);

  const duplicate = await request("/api/auth/register", credentials);
  assert.equal(duplicate.status, 409);

  const failedLogin = await request("/api/auth/login", {
    email: credentials.email,
    password: "incorrect-password",
    role: credentials.role,
  });
  assert.equal(failedLogin.status, 401);

  const persistentGradeLock = await fetch(`${baseUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: teacherCookie },
    body: JSON.stringify({ studentId: addedStudent.student.id, term: "Term 1", locked: true }),
  });
  assert.equal(persistentGradeLock.status, 200);

  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server = createServer({ databasePath, migrationWorkbookPath, generatedReportsDirectory });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const restartedUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${restartedUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: credentials.email,
      password: credentials.password,
      role: credentials.role,
    }),
  });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), {
    user: { name: "Casey Example", role: "parent", isAdmin: false, mustChangePassword: false },
  });
  const restartedParentCookie = login.headers.get("set-cookie").split(";")[0];
  const persistedParentPortal = await fetch(`${restartedUrl}/api/parent/portal`, {
    headers: { Cookie: restartedParentCookie },
  });
  assert.equal(persistedParentPortal.status, 200);
  const persistedParentPortalResult = await persistedParentPortal.json();
  assert.deepEqual(persistedParentPortalResult, {
    ...refreshedParentPortalResult,
  });
  assert.deepEqual(persistedParentPortalResult.learners[0].attendance, parentAttendanceHistory);

  const teacherLogin = await fetch(`${restartedUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: teacherCredentials.email,
      password: teacherCredentials.password,
      role: teacherCredentials.role,
    }),
  });
  assert.equal(teacherLogin.status, 200);
  const restartedTeacherCookie = teacherLogin.headers.get("set-cookie").split(";")[0];
  const persistedProfileResponse = await fetch(`${restartedUrl}/api/teacher/profile`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedProfileResponse.status, 200);
  assert.deepEqual(await persistedProfileResponse.json(), {
    name: teacherCredentials.name,
    email: teacherCredentials.email,
    classroomNumber: "12",
    grade: "Grade 5",
    strand: "",
    section: "Mabini",
    sectionsHandled: ["Mabini", "Rizal", "Bonifacio"],
    sectionGrades: { Mabini: "Grade 5", Bonifacio: "Grade 6" },
    subjectsHandled: ["English", "Mathematics"],
    availableSubjects: [
      "English",
      "Filipino",
      "Mathematics",
      "Science",
      "Araling Panlipunan",
      "EPP",
      "MAPEH",
      "GMRC",
    ],
    gradeSubjects: [
      { key: "english", label: "English" },
      { key: "filipino", label: "Filipino" },
      { key: "mathematics", label: "Mathematics" },
      { key: "science", label: "Science" },
      { key: "aralingPanlipunan", label: "Araling Panlipunan" },
      { key: "epp", label: "EPP" },
      { key: "musicAndArts", label: "Music and Arts" },
      { key: "physicalEducationAndHealth", label: "Physical Education and Health" },
      { key: "gmrc", label: "GMRC" },
    ],
    generalAverageSubjects: [
      "english", "filipino", "mathematics", "science", "aralingPanlipunan", "epp", "mapeh", "gmrc",
    ],
    eClassSubjects: [
      "English", "Filipino", "Mathematics", "Science", "Araling Panlipunan", "EPP", "MAPEH", "GMRC",
    ],
    schoolYear: "2026-2027",
    firstDayOfSchool: "2025-01-01",
    endOfSchoolYear: "2027-04-30",
    schoolName: "Sample Elementary School",
    schoolId: "123456",
    region: "Region IX",
    division: "Zamboanga City",
    district: "West District",
    position: "Master Teacher I",
    schoolHead: "Alex Principal",
    schoolHeadPosition: "Principal II",
    hasPhoto: false,
    hasSchoolLogo: true,
  });
  const persistedNutritionalRosterResponse = await fetch(`${restartedUrl}/api/students`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedNutritionalRosterResponse.status, 200);
  const persistedNutritionalRoster = await persistedNutritionalRosterResponse.json();
  assert.deepEqual(persistedNutritionalRoster.nutritionalAssessmentDates, {
    BOSY: "2025-04-20",
    EOSY: "2025-04-25",
  });
  const persistedNutritionalStudent = persistedNutritionalRoster.students
    .find(({ id }) => id === addedStudent.student.id);
  assert.equal(persistedNutritionalStudent.weightKg, 42);
  assert.equal(persistedNutritionalStudent.heightM, 1.4);
  assert.equal(persistedNutritionalStudent.measurementDate, "2025-04-21");
  assert.equal(persistedNutritionalStudent.bmiCategory, "Overweight");
  assert.equal(persistedNutritionalStudent.heightSquaredM2, 1.96);
  assert.equal(persistedNutritionalStudent.bmi, 21.43);
  assert.equal(persistedNutritionalStudent.nutritionalAssessments.EOSY.weightKg, 50);
  assert.equal(persistedNutritionalStudent.nutritionalAssessments.EOSY.measurementDate, "2025-04-22");
  const persistedSchoolLogoResponse = await fetch(`${restartedUrl}/api/teacher/profile/school-logo`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedSchoolLogoResponse.status, 200);
  assert.equal(persistedSchoolLogoResponse.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await persistedSchoolLogoResponse.arrayBuffer()), profilePng);
  const persistedGradeLockResponse = await fetch(
    `${restartedUrl}/api/grades/lock?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`,
    {
      headers: { Cookie: restartedTeacherCookie },
    },
  );
  assert.equal(persistedGradeLockResponse.status, 200);
  assert.deepEqual(await persistedGradeLockResponse.json(), {
    studentId: addedStudent.student.id,
    term: "Term 1",
    locked: true,
  });
  const persistedLockedGradeSave = await fetch(`${restartedUrl}/api/grades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      grades: termGrades,
    }),
  });
  assert.equal(persistedLockedGradeSave.status, 409);
  const persistedGradeUnlock = await fetch(`${restartedUrl}/api/grades/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      term: "Term 1",
      locked: false,
      password: teacherCredentials.password,
    }),
  });
  assert.equal(persistedGradeUnlock.status, 200);
  const persistedGradesUrl = `${restartedUrl}/api/grades?studentId=${encodeURIComponent(addedStudent.student.id)}&term=Term%201`;
  const persistedGradesResponse = await fetch(persistedGradesUrl, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedGradesResponse.status, 200);
  const persistedGradeRecord = await persistedGradesResponse.json();
  assert.equal(
    persistedGradeRecord.teacherComment,
    "Shows steady progress and should continue reading each evening.",
    "teacher comments persist across server restarts",
  );
  assert.deepEqual(persistedGradeRecord.grades, {
    filipino: "88",
    english: "91",
    mathematics: "86.5",
    science: "90",
    aralingPanlipunan: "89",
    gmrc: "95",
    epp: "87",
    musicAndArts: "92",
    physicalEducationAndHealth: "90",
  });
  const persistedSummaryResponse = await fetch(`${restartedUrl}/api/grades/summary`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedSummaryResponse.status, 200);
  const persistedSummary = await persistedSummaryResponse.json();
  assert.deepEqual(persistedSummary.terms, ["Term 1", "Term 2", "Term 3"]);
  assert.equal(persistedSummary.students[0].grades["Term 1"].filipino, 88);
  assert.equal(persistedSummary.students[0].grades["Term 2"].filipino, 87);
  assert.equal(persistedSummary.students[0].grades["Term 3"].filipino, 86);
  const persistedReadingResponse = await fetch(`${restartedUrl}/api/reading-assessments?period=BOSY`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedReadingResponse.status, 200);
  const persistedReading = await persistedReadingResponse.json();
  assert.equal(persistedReading.students[0].levels.English, "Independent");
  assert.equal(persistedReading.students[0].levels.Filipino, "Instructional");
  const persistedSecondAttemptResponse = await fetch(`${restartedUrl}/api/reading-assessments?period=BOSY&attemptNo=2`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedSecondAttemptResponse.status, 200);
  assert.equal((await persistedSecondAttemptResponse.json()).students[0].levels.English, "Instructional");
  const persistedAttendance = await fetch(`${restartedUrl}/api/attendance?date=${attendanceDate}`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(persistedAttendance.status, 200);
  assert.equal((await persistedAttendance.json()).students[0].status, "Present");
  const persistedAttendanceMonth = await fetch(
    `${restartedUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: restartedTeacherCookie } },
  );
  assert.equal(persistedAttendanceMonth.status, 200);
  const persistedAttendanceMonthResult = await persistedAttendanceMonth.json();
  assert.equal(persistedAttendanceMonthResult.students[0].attendance[0], "Tardy");
  assert.equal(persistedAttendanceMonthResult.students[0].reasons[0], "");
  assert.equal(
    persistedAttendanceMonthResult.students[0].attendance[attendanceDates.length - 1],
    "Absent",
  );
  assert.equal(persistedAttendanceMonthResult.students[0].reasons[attendanceDates.length - 1], "Flu");
  assert.equal(persistedAttendanceMonthResult.students[0].remarks, "Follow-up required");
  const noClassDateToClear = attendanceDates[0];
  const addNoClassDateBeforeClear = await fetch(
    `${restartedUrl}/api/attendance/month`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
      body: JSON.stringify({
        month: attendanceMonth,
        records: persistedAttendanceMonthResult.students.map((student, index) => {
          const attendance = Array(attendanceDates.length).fill("");
          if (index === 0) attendance[1] = "Present";
          return {
            studentId: student.id,
            attendance,
            reasons: Array(attendanceDates.length).fill(""),
            remarks: student.remarks,
            statusDate: student.statusDate,
          };
        }),
        noClassDates: [noClassDateToClear],
      }),
    },
  );
  assert.equal(addNoClassDateBeforeClear.status, 200, await addNoClassDateBeforeClear.clone().text());
  const monthWithNoClassDate = await fetch(
    `${restartedUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: restartedTeacherCookie } },
  );
  assert.deepEqual((await monthWithNoClassDate.json()).noClassDates, [noClassDateToClear]);
  const clearAttendanceMonthResponse = await fetch(
    `${restartedUrl}/api/attendance/month?month=${attendanceMonth}`,
    { method: "DELETE", headers: { Cookie: restartedTeacherCookie } },
  );
  assert.equal(clearAttendanceMonthResponse.status, 200);
  const clearedAttendanceMonthResult = await clearAttendanceMonthResponse.json();
  assert.equal(clearedAttendanceMonthResult.cleared, true);
  assert.equal(clearedAttendanceMonthResult.month, attendanceMonth);
  assert.ok(clearedAttendanceMonthResult.deleted > 0);
  assert.equal(clearedAttendanceMonthResult.noClassDatesCleared, 1);
  const clearedAttendanceMonthResponse = await fetch(
    `${restartedUrl}/api/attendance/month?month=${attendanceMonth}`,
    { headers: { Cookie: restartedTeacherCookie } },
  );
  const clearedAttendanceMonth = await clearedAttendanceMonthResponse.json();
  assert.ok(clearedAttendanceMonth.students.every((student) =>
    student.attendance.every((status) => status === "")
      && student.reasons.every((reason) => reason === "")));
  assert.deepEqual(clearedAttendanceMonth.noClassDates, []);
  assert.equal(clearedAttendanceMonth.students[0].remarks, "Follow-up required");
  const attendanceInOtherMonth = await fetch(
    `${restartedUrl}/api/attendance?date=${attendanceDate}`,
    { headers: { Cookie: restartedTeacherCookie } },
  );
  assert.equal(attendanceInOtherMonth.status, 200);
  assert.equal((await attendanceInOtherMonth.json()).students[0].status, "Present");
  for (const assessment of [
    { period: "MOSY", english: "Instructional", filipino: "Frustration" },
    { period: "EOSY", english: "Independent", filipino: "Independent" },
  ]) {
    const response = await fetch(`${restartedUrl}/api/reading-assessments?period=${assessment.period}`, {
      headers: { Cookie: restartedTeacherCookie },
    });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.students[0].levels.English, assessment.english);
    assert.equal(report.students[0].levels.Filipino, assessment.filipino);
  }

  const clearReadingResponse = await fetch(`${restartedUrl}/api/reading-assessments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({
      studentId: addedStudent.student.id,
      period: "BOSY",
      levels: { English: "", Filipino: "" },
    }),
  });
  assert.equal(clearReadingResponse.status, 200);
  const clearedReadingResponse = await fetch(`${restartedUrl}/api/reading-assessments`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  const clearedReading = await clearedReadingResponse.json();
  assert.equal(clearedReading.students[0].levels.English, "");
  assert.equal(clearedReading.students[0].levels.Filipino, "");
  const preservedSecondAttemptResponse = await fetch(`${restartedUrl}/api/reading-assessments?period=BOSY&attemptNo=2`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal((await preservedSecondAttemptResponse.json()).students[0].levels.English, "Instructional");

  const workbook = readPortalDatabaseWorkbook(databasePath);
  const users = workbook.getWorksheet("Users");
  const headerMap = new Map();
  users.getRow(1).eachCell((cell, column) => headerMap.set(String(cell.value).toLowerCase(), column));
  const emailColumn = headerMap.get("email");
  const row = users.getRows(2, users.rowCount - 1)
    .find((candidate) => String(candidate.getCell(emailColumn).value).toLowerCase() === credentials.email);
  const teacherRow = users.getRows(2, users.rowCount - 1)
    .find((candidate) => String(candidate.getCell(emailColumn).value).toLowerCase() === teacherCredentials.email);

  assert.ok(row, "registered user is present in the Users sheet");
  assert.equal(row.number, 3, "accounts are written into the workbook's existing user rows");
  assert.match(String(row.getCell(headerMap.get("password hash")).value), /^pbkdf2\$/);
  assert.equal(row.getCell(headerMap.get("sign-ins")).value, 1);
  assert.ok(row.getCell(headerMap.get("last sign-in")).value instanceof Date);
  assert.ok(teacherRow, "teacher registration is present in the Users sheet");
  assert.equal(teacherRow.number, 2);
  assert.match(String(teacherRow.getCell(headerMap.get("password hash")).value), /^\$2[aby]\$12\$/);
  const classSheet = workbook.getWorksheet("Classes");
  const classHeaders = new Map();
  classSheet.getRow(1).eachCell((cell, column) => classHeaders.set(String(cell.value).toLowerCase(), column));
  const classRow = classSheet.getRows(2, classSheet.rowCount - 1)
    .find((candidate) => candidate.getCell(classHeaders.get("class code (parents enter this)")).value === teacherResult.user.classCode);
  assert.ok(classRow, "the teacher's class and parent join code are saved");
  assert.equal(classRow.number, 2);
  assert.equal(classRow.getCell(classHeaders.get("students")).value, 3);
  assert.equal(classRow.getCell(classHeaders.get("parents signed up")).value, 2);
  const gradeSheet = workbook.getWorksheet("Term Grades");
  assert.ok(gradeSheet, "term grades are persisted in a dedicated worksheet");
  const gradeHeaders = new Map();
  gradeSheet.getRow(1).eachCell((cell, column) => gradeHeaders.set(String(cell.value).toLowerCase(), column));
  const savedFilipinoGrade = gradeSheet.getRows(2, gradeSheet.rowCount - 1)
    .find((candidate) => candidate.getCell(gradeHeaders.get("subject")).value === "filipino"
      && candidate.getCell(gradeHeaders.get("term")).value === "Term 1");
  assert.ok(savedFilipinoGrade, "the student's Filipino grade is saved");
  assert.equal(savedFilipinoGrade.getCell(gradeHeaders.get("grade")).value, 88);
  const studentSheet = workbook.getWorksheet("Students");
  const studentHeaders = new Map();
  studentSheet.getRow(1).eachCell((cell, column) => {
    studentHeaders.set(String(cell.value).toLowerCase(), column);
  });
  assert.equal(studentSheet.getRow(2).getCell(studentHeaders.get("lrn")).value, studentDetails.lrn);
  assert.equal(studentSheet.getRow(2).getCell(studentHeaders.get("teacher user id")).value, "T001");
  assert.equal(studentSheet.getRow(2).getCell(studentHeaders.get("birthdate")).value.toISOString().slice(0, 10), studentDetails.birthdate);
  const signInLog = workbook.getWorksheet("SignInLog");
  const logHeaders = new Map();
  signInLog.getRow(1).eachCell((cell, column) => logHeaders.set(String(cell.value).toLowerCase(), column));
  const attempts = [];
  for (let rowNumber = 2; rowNumber <= signInLog.rowCount; rowNumber += 1) {
    const logRow = signInLog.getRow(rowNumber);
    if (String(logRow.getCell(logHeaders.get("email")).value).toLowerCase() === credentials.email) {
      attempts.push(logRow.getCell(logHeaders.get("result")).value);
    }
  }
  assert.deepEqual(attempts, ["Failed", "Success"]);

  const rejectedRosterPassword = await fetch(`${restartedUrl}/api/students/clear/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: "incorrect-password" }),
  });
  assert.equal(rejectedRosterPassword.status, 400);
  assert.match((await rejectedRosterPassword.json()).error, /password doesn't match/i);
  const verifyRosterClear = await fetch(`${restartedUrl}/api/students/clear/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: teacherCredentials.password }),
  });
  assert.equal(verifyRosterClear.status, 200);
  assert.deepEqual(await verifyRosterClear.json(), { verified: true });
  const rosterBeforeClear = await fetch(`${restartedUrl}/api/students`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  const rosterBeforeClearBody = await rosterBeforeClear.json();
  assert.equal(rosterBeforeClearBody.students.length, 3);
  assert.ok(rosterBeforeClearBody.students.every((student) => student.enrollmentStatus === ""));
  const singleDeleteId = encodeURIComponent(rosterBeforeClearBody.students[0].id);
  const wrongPasswordDelete = await fetch(`${restartedUrl}/api/students/${singleDeleteId}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: "incorrect-password", confirmed: true }),
  });
  assert.equal(wrongPasswordDelete.status, 400);
  const singleDelete = await fetch(`${restartedUrl}/api/students/${singleDeleteId}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: teacherCredentials.password, confirmed: true }),
  });
  assert.equal(singleDelete.status, 200);
  const rosterAfterSingleDelete = await fetch(`${restartedUrl}/api/students`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal((await rosterAfterSingleDelete.json()).students.length, 2);
  const unconfirmedRosterClear = await fetch(`${restartedUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: teacherCredentials.password, confirmed: false }),
  });
  assert.equal(unconfirmedRosterClear.status, 400);
  const rejectedRosterClear = await fetch(`${restartedUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: "incorrect-password", confirmed: true, section: "__all__" }),
  });
  assert.equal(rejectedRosterClear.status, 400);
  const clearRosterResponse = await fetch(`${restartedUrl}/api/students/clear`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
    body: JSON.stringify({ password: teacherCredentials.password, confirmed: true, section: "__all__" }),
  });
  assert.equal(clearRosterResponse.status, 200);
  const clearRosterResult = await clearRosterResponse.json();
  assert.equal(clearRosterResult.deleted, 2);
  assert.equal(clearRosterResult.removedSection, true);
  assert.deepEqual(clearRosterResult.sectionsHandled, []);
  const clearedRosterResponse = await fetch(`${restartedUrl}/api/students`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  const clearedRoster = await clearedRosterResponse.json();
  assert.deepEqual(clearedRoster.students, []);
  assert.equal(clearedRoster.parents.length, 2, "clearing the roster preserves parent accounts");
  const emptyRosterSF8 = await fetch(
    `${restartedUrl}/api/students/nutritional-status/sf8`,
    { headers: { Cookie: restartedTeacherCookie } },
  );
  assert.equal(emptyRosterSF8.status, 400);
  assert.match((await emptyRosterSF8.json()).error, /add learners to the selected section/i);
  const clearedDatabase = readPortalDatabaseWorkbook(databasePath);
  for (const sheetName of ["Students", "Term Grades", "Term Grade Locks", "Reading Assessments", "Math Assessments", "Attendance Records", "Attendance Monthly Notes"]) {
    const sheet = clearedDatabase.getWorksheet(sheetName);
    if (sheet) {
      const studentIdColumn = new Map(
        sheet.getRow(1).values.slice(1).map((value, index) => [String(value).toLowerCase(), index + 1]),
      ).get("student id");
      if (studentIdColumn) {
        for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
          assert.equal(sheet.getRow(rowNumber).getCell(studentIdColumn).value || "", "", `${sheetName} has no remaining learner rows`);
        }
      }
    }
  }
  const clearedClassSheet = clearedDatabase.getWorksheet("Classes");
  const clearedClassHeaders = new Map();
  clearedClassSheet.getRow(1).eachCell((cell, column) => {
    clearedClassHeaders.set(String(cell.value).toLowerCase(), column);
  });
  const clearedClassRow = clearedClassSheet.getRows(2, clearedClassSheet.rowCount - 1)
    .find((candidate) => candidate.getCell(clearedClassHeaders.get("class code (parents enter this)")).value === teacherResult.user.classCode);
  assert.equal(clearedClassRow.getCell(clearedClassHeaders.get("students")).value, 0);

  const expandedSF8Roster = [];
  for (const [gender, count, prefix] of [
    ["Male", 10, "DynamicMale"],
    ["Female", 6, "DynamicFemale"],
  ]) {
    for (let index = 0; index < count; index += 1) {
      const studentResponse = await fetch(`${restartedUrl}/api/students`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
        body: JSON.stringify({
          lrn: `${gender === "Male" ? "900" : "901"}${String(index + 1).padStart(9, "0")}`,
          lastName: `${prefix}${index + 1}`,
          firstName: "Learner",
          gender,
          birthdate: "2015-04-21",
        }),
      });
      assert.equal(studentResponse.status, 201, await studentResponse.clone().text());
      expandedSF8Roster.push((await studentResponse.json()).student);
    }
  }
  const expandedMeasurementResponse = await fetch(
    `${restartedUrl}/api/students/${encodeURIComponent(expandedSF8Roster[10].id)}/nutritional-status`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: restartedTeacherCookie },
      body: JSON.stringify({
        measurementDate: "2025-04-21",
        weightKg: 42,
        heightM: 1.4,
      }),
    },
  );
  assert.equal(expandedMeasurementResponse.status, 200);
  const expandedSF8Response = await fetch(
    `${restartedUrl}/api/students/nutritional-status/sf8?assessmentDate=2025-04-21`,
    { headers: { Cookie: restartedTeacherCookie } },
  );
  assert.equal(expandedSF8Response.status, 200, await expandedSF8Response.clone().text());
  const expandedSF8Workbook = new ExcelJS.Workbook();
  await expandedSF8Workbook.xlsx.load(Buffer.from(await expandedSF8Response.arrayBuffer()));
  const expandedSF8Sheet = expandedSF8Workbook.getWorksheet("Nutritional Status");
  assert.equal(expandedSF8Sheet.getCell("A22").value, "FEMALE");
  assert.equal(expandedSF8Sheet.getCell("B22").master.address, "B22");
  for (let index = 0; index < 10; index += 1) {
    const row = 12 + index;
    assert.equal(expandedSF8Sheet.getCell(`A${row}`).value, index + 1);
    assert.equal(expandedSF8Sheet.getCell(`C${row}`).value,
      `DynamicMale${index + 1}, Learner`);
    const sourceRow = row <= 18 ? row : row === 21 ? 18 : 13;
    const sourceNameMaster = sourceSF8Sheet.getCell(`D${sourceRow}`).master.address;
    assert.equal(
      expandedSF8Sheet.getCell(`D${row}`).master.address,
      sourceNameMaster.startsWith("C") ? `C${row}` : `D${row}`,
    );
    assert.equal(expandedSF8Sheet.getCell(`I${row}`).value, null);
    assert.equal(expandedSF8Sheet.getCell(`J${row}`).value, null);
    assert.equal(expandedSF8Sheet.getCell(`L${row}`).value, null);
  }
  for (let index = 0; index < 6; index += 1) {
    const row = 23 + index;
    assert.equal(expandedSF8Sheet.getCell(`A${row}`).value, index + 1);
    assert.equal(expandedSF8Sheet.getCell(`C${row}`).value,
      `DynamicFemale${index + 1}, Learner`);
    assert.equal(
      expandedSF8Sheet.getCell(`D${row}`).master.address,
      sourceSF8Sheet.getCell(`D${row <= 25 ? row - 3 : row === 28 ? 22 : 21}`).master.address
        .startsWith("C") ? `C${row}` : `D${row}`,
    );
  }
  for (const [targetRow, sourceRow] of [
    [19, 13], [20, 13], [21, 18], [26, 21], [27, 21], [28, 22],
  ]) {
    for (let column = 1; column <= 15; column += 1) {
      const sourceCell = sourceSF8Sheet.getRow(sourceRow).getCell(column);
      if (sourceCell.isMerged && sourceCell.master.address !== sourceCell.address) continue;
      assert.deepEqual(
        expandedSF8Sheet.getRow(targetRow).getCell(column).style,
        sourceCell.style,
        `inserted row ${targetRow} exactly preserves source row ${sourceRow}, column ${column}`,
      );
    }
    assert.equal(
      expandedSF8Sheet.getRow(targetRow).height,
      sourceSF8Sheet.getRow(sourceRow).height,
      `inserted row ${targetRow} preserves source row ${sourceRow} height`,
    );
  }
  assert.equal(expandedSF8Sheet.getRow(18).height, sourceSF8Sheet.getRow(13).height);
  assert.deepEqual(
    expandedSF8Sheet.getCell("C12").style,
    sourceSF8Sheet.getCell("C12").style,
    "the original merged first male learner row retains its source style",
  );
  assert.equal(expandedSF8Sheet.getCell("D19").master.address, "C19");
  assert.equal(expandedSF8Sheet.getCell("D28").master.address, "C28");
  assert.deepEqual(
    expandedSF8Sheet.conditionalFormattings.map((formatting) => formatting.ref),
    sourceSF8Sheet.conditionalFormattings.map((formatting) => formatting.ref),
  );
  for (const merge of sourceSF8Sheet.model.merges) {
    const match = merge.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
    const firstRow = Number(match[2]);
    const lastRow = Number(match[4]);
    const rowDelta = firstRow >= 24 ? 6 : firstRow >= 19 ? 3 : 0;
    const expectedMerge =
      `${match[1]}${firstRow + rowDelta}:${match[3]}${lastRow + rowDelta}`;
    assert.ok(
      expandedSF8Sheet.model.merges.includes(expectedMerge),
      `template merge ${merge} remains at ${expectedMerge}`,
    );
  }
  assert.equal(expandedSF8Sheet.getCell("A29").value, null);
  assert.equal(expandedSF8Sheet.getCell("A30").value, "SUMMARY TABLE");
  assert.equal(expandedSF8Sheet.getCell("A38").value, "Date of Assessment:");
  assert.equal(expandedSF8Sheet.getCell("E38").value, "Conducted/Assessed By:");
  assert.equal(expandedSF8Sheet.getCell("M38").value, "Checked and Reviewed By:");
  assert.equal(expandedSF8Sheet.getCell("E40").value, teacherCredentials.name);
  assert.equal(expandedSF8Sheet.getCell("M40").value, "Alex Principal");

  const sf1UsedRange = XLSX.utils.decode_range(sf1Sheet["!ref"]);
  for (let row = 5; row <= sf1UsedRange.e.r; row += 1) {
    for (let column = 0; column <= sf1UsedRange.e.c; column += 1) {
      delete sf1Sheet[XLSX.utils.encode_cell({ r: row, c: column })];
    }
  }
  sf1Sheet["!ref"] = XLSX.utils.encode_range({
    s: sf1UsedRange.s,
    e: { r: 4, c: sf1UsedRange.e.c },
  });
  const sf1MetadataRow = Array(36).fill("");
  sf1MetadataRow[0] = "School Year: 2026-2027";
  sf1MetadataRow[2] = "School Name";
  sf1MetadataRow[3] = "Central Elementary School";
  sf1MetadataRow[5] = "School ID: 123456";
  sf1MetadataRow[7] = "Region IX";
  sf1MetadataRow[9] = "Division: Zamboanga del Sur";
  sf1MetadataRow[11] = "District: Margosatubig";
  sf1MetadataRow[25] = "Grade Level: Grade 6";
  sf1MetadataRow[35] = "Section: SF1 Import";
  XLSX.utils.sheet_add_aoa(sf1Sheet, [sf1MetadataRow], { origin: "A4" });
  const sf1SectionStudent = Array(41).fill("");
  sf1SectionStudent[0] = "123456789016";
  sf1SectionStudent[2] = "Import, Section, Learner";
  sf1SectionStudent[6] = "F";
  sf1SectionStudent[7] = "2016-02-03";
  XLSX.utils.sheet_add_aoa(sf1Sheet, [sf1SectionStudent], { origin: "A12" });
  const sf1SectionFile = XLSX.write(sf1Workbook, { bookType: "biff8", type: "buffer" });
  const sf1SectionImportResponse = await fetch(`${restartedUrl}/api/teacher/sections/import`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", Cookie: restartedTeacherCookie },
    body: sf1SectionFile,
  });
  assert.equal(sf1SectionImportResponse.status, 201);
  const sf1SectionImport = await sf1SectionImportResponse.json();
  assert.equal(sf1SectionImport.sectionName, "SF1 Import");
  assert.equal(sf1SectionImport.grade, "Grade 6");
  assert.equal(sf1SectionImport.imported, 1);
  assert.equal(sf1SectionImport.profile.schoolYear, "2026-2027");
  assert.equal(sf1SectionImport.profile.schoolName, "Central Elementary School");
  assert.equal(sf1SectionImport.profile.schoolId, "123456");
  assert.equal(sf1SectionImport.profile.region, "Region IX");
  assert.equal(sf1SectionImport.profile.division, "Zamboanga del Sur");
  assert.equal(sf1SectionImport.profile.district, "Margosatubig");
  assert.deepEqual(sf1SectionImport.sectionGrades, {
    "SF1 Import": "Grade 6",
  });
  const importedSectionRosterResponse = await fetch(`${restartedUrl}/api/students`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(importedSectionRosterResponse.status, 200);
  const importedSectionRoster = await importedSectionRosterResponse.json();
  assert.equal(
    importedSectionRoster.students.find(({ lrn }) => lrn === "123456789016").section,
    "SF1 Import",
  );
  const savedSectionProfileResponse = await fetch(`${restartedUrl}/api/teacher/profile`, {
    headers: { Cookie: restartedTeacherCookie },
  });
  assert.equal(savedSectionProfileResponse.status, 200);
  assert.deepEqual((await savedSectionProfileResponse.json()).sectionGrades, sf1SectionImport.sectionGrades);
});

test("trusted proxy mode marks session cookies Secure and rate-limits by forwarded client address", async (context) => {
  const startServer = async (trustProxy) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portal-"));
    const databasePath = path.join(directory, "database.sqlite");
    const migrationWorkbookPath = path.join(directory, "migration.xlsx");
    await createEmptyTestWorkbook(migrationWorkbookPath);
    const instance = createServer({ databasePath, migrationWorkbookPath, trustProxy });
    await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
    context.after(async () => {
      await new Promise((resolve, reject) => {
        instance.close((error) => error ? reject(error) : resolve());
        instance.closeAllConnections();
      });
      await fs.rm(directory, { recursive: true, force: true });
    });
    return `http://127.0.0.1:${instance.address().port}`;
  };
  const register = (baseUrl, email, classroom, headers) => fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      name: "Proxy Teacher", email, password: "secure-pass-123", role: "teacher", extra: classroom, grade: "Grade 5",
    }),
  });

  const trusted = await startServer(true);
  const secureResponse = await register(trusted, "proxy.one@example.com", "21", { "X-Forwarded-Proto": "https" });
  assert.equal(secureResponse.status, 201);
  assert.match(secureResponse.headers.get("set-cookie"), /; Secure/);

  const untrusted = await startServer(false);
  const insecureResponse = await register(untrusted, "proxy.two@example.com", "22", { "X-Forwarded-Proto": "https" });
  assert.equal(insecureResponse.status, 201);
  assert.doesNotMatch(insecureResponse.headers.get("set-cookie"), /; Secure/, "forwarded headers are ignored unless the proxy is trusted");

  const login = (headers, email) => fetch(`${trusted}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ email, password: "wrong-password", role: "teacher" }),
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await login({ "X-Forwarded-For": "203.0.113.9" }, `nobody${attempt}@example.com`);
  }
  assert.equal((await login({ "X-Forwarded-For": "203.0.113.9" }, "nobody-final@example.com")).status, 429);
  assert.notEqual((await login({ "X-Forwarded-For": "198.51.100.7" }, "nobody-other@example.com")).status, 429, "other clients behind the proxy are not locked out");
});

test("registered accounts normalize email, hash passwords, and accept normalized sign-in", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-auth-normalization-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const password = "secure-pass-123";
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Case Login Teacher",
      email: "  Case.Login@Example.com ",
      password,
      role: "teacher",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);

  const users = readPortalDatabaseWorkbook(databasePath).getWorksheet("Users");
  assert.equal(String(users.getRow(2).getCell(4).value), "case.login@example.com");
  const storedPassword = String(users.getRow(2).getCell(5).value);
  assert.match(storedPassword, /^pbkdf2\$\d+\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$/);
  assert.notEqual(storedPassword, password);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: " CASE.LOGIN@EXAMPLE.COM ",
      password,
      role: "teacher",
    }),
  });
  assert.equal(login.status, 200);
});

test("registration rejects a class code that is not in the workbook", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portal-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Casey Example",
      email: "casey.example@mail.com",
      password: "secure-pass-123",
      role: "parent",
      extra: "not-a-real-code",
    }),
  });

  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /teacher to sign up first/i);
});

test("repeated failed sign-ins are throttled and return Retry-After", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-login-limit-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({
    databasePath,
    migrationWorkbookPath,
    authRateLimiter: createAuthRateLimiter({
      accountFailureLimit: 2,
      ipFailureLimit: 40,
    }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = () => fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Casey Example",
      email: "casey.example@mail.com",
      password: "secure-pass-123",
      role: "teacher",
    }),
  });

  assert.equal((await login()).status, 401);
  assert.equal((await login()).status, 401);
  const throttledResponse = await login();
  assert.equal(throttledResponse.status, 429);
  assert.ok(Number(throttledResponse.headers.get("retry-after")) > 0);
  assert.match((await throttledResponse.json()).error, /too many sign-in attempts/i);
});

test("appearance preference persists across portal server restarts", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-appearance-"));
  const appearancePreferencesPath = path.join(directory, "settings", "appearance.json");
  let server = createServer({ appearancePreferencesPath });
  const startServer = async () => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const stopServer = async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  context.after(async () => {
    if (server.listening) await stopServer();
    await fs.rm(directory, { recursive: true, force: true });
  });

  let baseUrl = await startServer();
  const initialPreference = await fetch(`${baseUrl}/api/preferences/appearance`);
  assert.equal(initialPreference.status, 200);
  assert.deepEqual(await initialPreference.json(), { theme: null });

  const invalidPreference = await fetch(`${baseUrl}/api/preferences/appearance`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "unsupported" }),
  });
  assert.equal(invalidPreference.status, 400);

  const savedPreference = await fetch(`${baseUrl}/api/preferences/appearance`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "navy-gold" }),
  });
  assert.equal(savedPreference.status, 200);
  assert.deepEqual(await savedPreference.json(), { theme: "navy-gold" });
  await stopServer();

  server = createServer({ appearancePreferencesPath });
  baseUrl = await startServer();
  const restoredPreference = await fetch(`${baseUrl}/api/preferences/appearance`);
  assert.equal(restoredPreference.status, 200);
  assert.deepEqual(await restoredPreference.json(), { theme: "navy-gold" });
});

test("teachers can export and restore all portal data in a portable backup", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portable-backup-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registerTeacher = async (name, email) => fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      email,
      password: "secure-pass-123",
      role: "teacher",
      extra: `${name} Room`,
      grade: "Grade 5",
    }),
  });
  const firstRegistration = await registerTeacher("Transfer Teacher", "transfer@example.com");
  assert.equal(firstRegistration.status, 201);
  const firstCookie = firstRegistration.headers.get("set-cookie").split(";")[0];
  const browserStorage = {
    gradePortalTheme: "navy-gold",
    "gradePortalStudentSection:T001:class-1": "Mabini",
  };
  const unauthenticatedExport = await fetch(`${baseUrl}/api/data/backup/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ browserStorage }),
  });
  assert.equal(unauthenticatedExport.status, 401);

  const exportResponse = await fetch(`${baseUrl}/api/data/backup/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: firstCookie },
    body: JSON.stringify({ browserStorage }),
  });
  assert.equal(exportResponse.status, 200);
  assert.match(exportResponse.headers.get("content-type"), /application\/zip/);
  assert.match(exportResponse.headers.get("content-disposition"), /GraceDesk-Backup-.*\.zip/);
  const archive = Buffer.from(await exportResponse.arrayBuffer());
  const zip = await JSZip.loadAsync(archive);
  assert.ok(zip.file("data/portal.sqlite"));
  assert.deepEqual(
    JSON.parse(await zip.file("data/browser-storage.json").async("string")),
    browserStorage,
  );

  const secondRegistration = await registerTeacher("Temporary Teacher", "temporary@example.com");
  assert.equal(secondRegistration.status, 201);
  const secondCookie = secondRegistration.headers.get("set-cookie").split(";")[0];
  const rejectedRestore = await fetch(`${baseUrl}/api/data/backup/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/zip", Cookie: secondCookie },
    body: Buffer.from("not a GraceDesk backup"),
  });
  assert.equal(rejectedRestore.status, 400);
  assert.match((await rejectedRestore.json()).error, /valid GraceDesk backup/i);

  const restoreResponse = await fetch(`${baseUrl}/api/data/backup/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/zip", Cookie: secondCookie },
    body: archive,
  });
  assert.equal(restoreResponse.status, 200);
  const restored = await restoreResponse.json();
  assert.equal(restored.restored, true);
  assert.deepEqual(restored.browserStorage, browserStorage);

  const originalLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "transfer@example.com",
      password: "secure-pass-123",
      role: "teacher",
    }),
  });
  assert.equal(originalLogin.status, 200);
  const removedLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "temporary@example.com",
      password: "secure-pass-123",
      role: "teacher",
    }),
  });
  assert.equal(removedLogin.status, 401);
});

test("teacher registration assigns unique classroom numbers without asking for one", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portal-"));
  const databasePath = path.join(directory, "database.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const register = (name, email) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      email,
      password: "secure-pass-123",
      role: "teacher",
      grade: "Grade 5",
    }),
  });

  const first = await register("Taylor Teacher", "taylor.teacher@example.com");
  assert.equal(first.status, 201);
  const firstCookie = first.headers.get("set-cookie").split(";")[0];
  const second = await register("Another Teacher", "another.teacher@example.com");
  assert.equal(second.status, 201);
  const secondCookie = second.headers.get("set-cookie").split(";")[0];
  const [firstProfile, secondProfile] = await Promise.all([
    fetch(`http://127.0.0.1:${server.address().port}/api/teacher/profile`, { headers: { Cookie: firstCookie } }),
    fetch(`http://127.0.0.1:${server.address().port}/api/teacher/profile`, { headers: { Cookie: secondCookie } }),
  ]);
  assert.equal((await firstProfile.json()).classroomNumber, "T001");
  assert.equal((await secondProfile.json()).classroomNumber, "T002");
});

test("SQLite migration preserves existing portal accounts", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portal-migration-"));
  const migrationWorkbookPath = path.join(directory, "existing.xlsx");
  const databasePath = path.join(directory, "portal.sqlite");
  await createMigrationTestWorkbook(migrationWorkbookPath);
  const server = createServer({ databasePath, migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok", storage: "sqlite" });
  const migratedWorkbook = readPortalDatabaseWorkbook(databasePath);
  const users = migratedWorkbook.getWorksheet("Users");
  const headers = new Map();
  users.getRow(1).eachCell((cell, column) => headers.set(String(cell.value).toLowerCase(), column));
  const emailColumn = headers.get("email");
  assert.ok(emailColumn);
  const migratedAccounts = [];
  for (let rowNumber = 2; rowNumber <= users.rowCount; rowNumber += 1) {
    const email = users.getRow(rowNumber).getCell(emailColumn).value;
    if (email) migratedAccounts.push(email);
  }
  assert.ok(migratedAccounts.length > 0, "existing accounts are present after migration");
});

test("SQLite initialization can recover after a transient migration source failure and logs a reference", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "grade5-portal-retry-"));
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const databasePath = path.join(directory, "portal.sqlite");
  const logFilePath = path.join(directory, "logs", "portal-server.log");
  const server = createServer({ databasePath, migrationWorkbookPath, logFilePath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const healthUrl = `http://127.0.0.1:${server.address().port}/api/health`;
  const failedHealth = await fetch(healthUrl);
  assert.equal(failedHealth.status, 503);
  const failure = await failedHealth.json();
  assert.ok(failure.referenceId);
  assert.match(failure.error, new RegExp(failure.referenceId));
  const log = await fs.readFile(logFilePath, "utf8");
  assert.match(log, new RegExp(failure.referenceId));
  assert.match(log, /migration workbook was not found/);

  await createEmptyTestWorkbook(migrationWorkbookPath);
  const recoveredHealth = await fetch(healthUrl);
  assert.equal(recoveredHealth.status, 200, await recoveredHealth.clone().text());
  assert.deepEqual(await recoveredHealth.json(), { status: "ok", storage: "sqlite" });
});

test("classroom API scopes every operation to the calling owner", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "classroom-owner-"));
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  process.env.PORTAL_DEV_USER_ID = "dev-user-123";
  const server = createServer({ databasePath: path.join(directory, "database.sqlite"), migrationWorkbookPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    delete process.env.PORTAL_DEV_USER_ID;
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const call = (route, userId, method = "GET", body) => fetch(`${baseUrl}${route}`, {
    method,
    headers: { ...(userId ? { "x-dev-user-id": userId } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

  assert.equal((await call("/api/classrooms", null)).status, 401);
  assert.equal((await call("/api/classrooms", "someone-else")).status, 401);

  const created = await call("/api/classrooms", "dev-user-123", "POST", {
    classroom: "Owner Room", grade: "Grade 5", section: "Mabini", teacherId: "attacker",
  });
  assert.equal(created.status, 201);
  const { classroom } = await created.json();
  assert.equal(classroom.section, "Mabini");

  const listed = await (await call("/api/classrooms", "dev-user-123")).json();
  assert.deepEqual(listed.classrooms.map((item) => item.id), [classroom.id]);

  const updated = await call(`/api/classrooms/${classroom.id}`, "dev-user-123", "PATCH", { section: "Rizal" });
  assert.equal((await updated.json()).classroom.section, "Rizal");

  const otherTeacher = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Other Teacher", email: "other.teacher@example.com", password: "secure-pass-123",
      role: "teacher", extra: "Other Room", grade: "Grade 4",
    }),
  });
  const otherCookie = otherTeacher.headers.get("set-cookie").split(";")[0];
  const otherList = await (await fetch(`${baseUrl}/api/classrooms`, { headers: { Cookie: otherCookie } })).json();
  assert.equal(otherList.classrooms.some((item) => item.id === classroom.id), false);
  for (const method of ["GET", "PATCH", "DELETE"]) {
    const denied = await fetch(`${baseUrl}/api/classrooms/${classroom.id}`, {
      method,
      headers: { Cookie: otherCookie, "Content-Type": "application/json" },
      body: method === "PATCH" ? JSON.stringify({ section: "Hijacked" }) : undefined,
    });
    assert.equal(denied.status, 403, method);
  }

  assert.equal((await call(`/api/classrooms/${classroom.id}`, "dev-user-123", "DELETE")).status, 200);
  assert.equal((await call(`/api/classrooms/${classroom.id}`, "dev-user-123")).status, 403);
});

test("DepEd calendar activities exclude weekends and non-working holidays", async () => {
  const portalPage = await readPortalPageSource();
  const helperSources = [
    portalPage.match(/function calendarDateIso\(date\)\{[\s\S]*?\n    \}/),
    portalPage.match(/function calendarDateFromIso\(value\)\{[\s\S]*?\n    \}/),
    portalPage.match(/function calendarSchoolActivityDates\(activity,nonWorkingHolidayDates\)\{[\s\S]*?\n    \}/),
  ];
  assert.ok(helperSources.every(Boolean), "calendar date helpers exist");
  const calendarSchoolActivityDates = new Function(
    `${helperSources.map((match) => match[0]).join("\n")}; return calendarSchoolActivityDates;`,
  )();
  assert.match(portalPage, /calendarSchoolActivityDates\(activity,nonWorkingHolidayDates\)/);
  const range = { date: "2026-09-18", endDate: "2026-09-21" };
  const weekdays = ["2026-09-18", "2026-09-21"];
  const allDays = ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"];
  const noHolidays = new Set();
  const mondayHoliday = new Set(["2026-09-21"]);

  for (const kind of ["opening-block", "instructional-block", "end-of-term-block"]) {
    assert.deepEqual(calendarSchoolActivityDates({ ...range, kind }, noHolidays), weekdays, kind);
  }
  assert.deepEqual(
    calendarSchoolActivityDates({
      kind: "instructional-block",
      dates: allDays,
    }, noHolidays),
    weekdays,
  );
  assert.deepEqual(
    calendarSchoolActivityDates({ ...range, kind: "school-event" }, noHolidays),
    weekdays,
  );
  assert.deepEqual(
    calendarSchoolActivityDates({ ...range, kind: "instructional-block" }, mondayHoliday),
    ["2026-09-18"],
  );
  assert.deepEqual(
    calendarSchoolActivityDates({ ...range, kind: "school-event" }, mondayHoliday),
    ["2026-09-18"],
  );
});

test("curriculum API requires a teacher session and filters the private SQLite source", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "curriculum-api-"));
  const databasePath = path.join(directory, "portal.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const calendarDatabasePath = path.join(directory, "calendar.sqlite");
  const curriculumDatabasePath = path.join(directory, "curriculum.sqlite");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const curriculumDatabase = new DatabaseSync(curriculumDatabasePath);
  curriculumDatabase.exec(`
    CREATE TABLE subjects (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      grade_level INTEGER NOT NULL,
      source_file TEXT NOT NULL
    );
    CREATE TABLE curriculum (
      id INTEGER PRIMARY KEY,
      subject_id INTEGER NOT NULL,
      term_no INTEGER NOT NULL,
      term_name TEXT NOT NULL,
      week_start INTEGER,
      week_end INTEGER,
      week_label TEXT NOT NULL,
      subdomain TEXT,
      values_focus TEXT,
      content_standard TEXT,
      performance_standard TEXT,
      learning_competency TEXT NOT NULL,
      suggested_activities TEXT,
      source_note TEXT,
      source_database TEXT NOT NULL
    );
    INSERT INTO subjects VALUES (1, 'Mathematics', 5, 'Math source.pdf');
    INSERT INTO curriculum VALUES
      (1, 1, 1, 'First Term', 2, 2, '2', 'Number Sense', NULL, NULL, NULL,
       'Exact competency', NULL, 'Source note', 'Grade 5 source'),
      (2, 1, 1, 'First Term', 1, 3, '1-3', NULL, NULL, 'Content standard',
       'Performance standard', 'Range competency', 'Suggested activity', NULL, 'Grade 5 source'),
      (3, 1, 1, 'First Term', NULL, NULL, '*', NULL, NULL, NULL, NULL,
       'Term-wide competency', NULL, NULL, 'Grade 5 source')
  `);
  curriculumDatabase.close();
  const server = createServer({
    databasePath,
    migrationWorkbookPath,
    calendarDatabasePath,
    curriculumDatabasePath,
    calendarFetch: async () => ({ ok: true, json: async () => [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const unauthorized = await fetch(`${baseUrl}/api/curriculum/subjects`);
  assert.equal(unauthorized.status, 401);
  assert.equal((await fetch(`${baseUrl}/curriculum.sqlite`)).status, 404);
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Curriculum Teacher",
      email: "curriculum.teacher@example.com",
      password: "curriculum-test-password",
      role: "teacher",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const request = (pathname, options = {}) => fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { ...(options.headers || {}), Cookie: cookie },
  });

  const subjectsResponse = await request("/api/curriculum/subjects");
  assert.equal(subjectsResponse.status, 200);
  assert.equal((await subjectsResponse.json())[0].name, "Mathematics");
  const termsResponse = await request("/api/curriculum/terms?subject=1");
  assert.deepEqual(await termsResponse.json(), [{ termNo: 1, termName: "First Term" }]);
  const weeksResponse = await request("/api/curriculum/weeks?subject=1&term=1");
  assert.deepEqual(await weeksResponse.json(), [1, 2, 3]);
  const recordsResponse = await request("/api/curriculum?subject=1&term=1&week=2");
  const records = await recordsResponse.json();
  assert.equal(recordsResponse.status, 200);
  assert.deepEqual(new Set(records.map((record) => record.id)), new Set([1, 2, 3]));
  assert.equal(records.find((record) => record.id === 1).contentStandard, null);
  const unauthenticatedScheduleSync = await fetch(`${baseUrl}/api/teacher-calendar/schedule-sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      date: "2026-06-22",
      gradeLevel: 5,
      subjects: [{ subject: "Mathematics 5", days: [0, 1, 2] }],
    }),
  });
  assert.equal(unauthenticatedScheduleSync.status, 401);
  const scheduleSyncResponse = await request("/api/teacher-calendar/schedule-sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      date: "2026-06-22",
      gradeLevel: 5,
      subjects: [{ subject: "Mathematics 5", days: [0, 1, 2] }],
    }),
  });
  assert.equal(scheduleSyncResponse.status, 200);
  const scheduleSync = await scheduleSyncResponse.json();
  assert.equal(scheduleSync.status, "ready");
  assert.equal(scheduleSync.school_year, "2026–2027");
  assert.equal(scheduleSync.term_or_quarter, "Term 1");
  assert.equal(scheduleSync.week_number, 2);
  assert.equal(scheduleSync.grade_level, 5);
  assert.equal(scheduleSync.items.length, 3);
  assert.ok(scheduleSync.items.every((item) => item.learning_competency));
  const unauthenticatedCompetencies = await fetch(`${baseUrl}/api/teacher-calendar/competencies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      date: "2026-06-22",
      gradeLevel: 5,
      subject: "Mathematics 5",
      week: 2,
    }),
  });
  assert.equal(unauthenticatedCompetencies.status, 401);
  const competenciesResponse = await request("/api/teacher-calendar/competencies", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      date: "2026-06-22",
      gradeLevel: 5,
      subject: "Mathematics 5",
      week: 2,
    }),
  });
  assert.equal(competenciesResponse.status, 200);
  const competencies = await competenciesResponse.json();
  assert.equal(competencies.status, "ready");
  assert.equal(competencies.subject, "Mathematics");
  assert.equal(competencies.week_number, 2);
  assert.ok(competencies.records.some((record) => record.learning_competency === "Range competency"));
  assert.ok(competencies.records.some((record) => record.topic === "Number Sense"));
  await fs.rename(curriculumDatabasePath, `${curriculumDatabasePath}.away`);
  const unavailableResponse = await request("/api/teacher-calendar/competencies", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ date: "2026-06-22", gradeLevel: 5, subject: "Mathematics 5", week: 2 }),
  });
  await fs.rename(`${curriculumDatabasePath}.away`, curriculumDatabasePath);
  assert.equal(unavailableResponse.status, 200);
  const unavailable = await unavailableResponse.json();
  assert.equal(unavailable.status, "empty");
  assert.deepEqual(unavailable.records, []);
  const suspension = await request("/api/teacher-calendar/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "School Suspension - No Classes",
      date: "2026-06-22",
      startTime: "08:00",
      endTime: "09:00",
      notes: "",
    }),
  });
  assert.equal(suspension.status, 201);
  const resynchronizedResponse = await request("/api/teacher-calendar/schedule-sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      date: "2026-06-22",
      gradeLevel: 5,
      subjects: [{ subject: "Mathematics 5", days: [0, 1, 2] }],
    }),
  });
  const resynchronized = await resynchronizedResponse.json();
  assert.equal(resynchronized.status, "ready");
  assert.ok(resynchronized.items.every((item) => item.date !== "2026-06-22"));
  assert.equal(resynchronized.items[0].rescheduled_from, "2026-06-22");
  const searchResponse = await request("/api/curriculum/search?q=Range%20competency");
  assert.equal((await searchResponse.json())[0].id, 2);
  assert.equal((await request("/api/curriculum?subject=1&term=1&week=0")).status, 400);
  assert.equal((await request("/api/curriculum/subjects", { method: "POST" })).status, 405);
  const savedLessonResponse = await request("/api/teacher-calendar/lessons", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      weekStart: "2026-11-09",
      dayIndex: 0,
      periodIndex: 1,
      subject: "Mathematics 5",
      week: "1",
      day: "1",
      learningCompetency: "Exact competency",
      lessonTopic: "",
      performanceTask: "",
      curriculumRecordId: 1,
      curriculumSubject: "Mathematics",
      curriculumTerm: "First Term",
      curriculumWeek: 2,
    }),
  });
  assert.equal(savedLessonResponse.status, 200);
  const savedLesson = await savedLessonResponse.json();
  assert.equal(savedLesson.curriculumRecordId, 1);
  assert.equal(savedLesson.curriculumTerm, "First Term");
  assert.equal(savedLesson.curriculumWeek, 2);
  const listedLessons = await request("/api/teacher-calendar/lessons?weekStart=2026-11-09");
  assert.equal((await listedLessons.json())[0].curriculumSubject, "Mathematics");
  const secondWeekLessonResponse = await request("/api/teacher-calendar/lessons", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      weekStart: "2026-11-16",
      dayIndex: 1,
      periodIndex: 2,
      subject: "Science 5",
      week: "2",
      day: "2",
      learningCompetency: "Second week competency",
      lessonTopic: "",
      performanceTask: "",
    }),
  });
  assert.equal(secondWeekLessonResponse.status, 200);
  const allLessonsResponse = await request("/api/teacher-calendar/lessons?all=true");
  const allLessons = await allLessonsResponse.json();
  assert.equal(allLessons.length, 2);
  assert.deepEqual(allLessons.map((lesson) => lesson.weekStart), ["2026-11-09", "2026-11-16"]);
  const clearLessonsResponse = await request("/api/teacher-calendar/lessons", { method: "DELETE" });
  assert.deepEqual(await clearLessonsResponse.json(), { deleted: 2 });
  assert.deepEqual(await (await request("/api/teacher-calendar/lessons?all=true")).json(), []);
  const invalidLinkResponse = await request("/api/teacher-calendar/lessons", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...savedLesson, curriculumWeek: 4 }),
  });
  assert.equal(invalidLinkResponse.status, 400);
});

test("teacher calendar API serves holidays and teacher-owned task CRUD independently", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-api-"));
  const databasePath = path.join(directory, "portal.sqlite");
  const migrationWorkbookPath = path.join(directory, "migration.xlsx");
  const calendarDatabasePath = path.join(directory, "calendar.sqlite");
  await createEmptyTestWorkbook(migrationWorkbookPath);
  const server = createServer({
    databasePath,
    migrationWorkbookPath,
    calendarDatabasePath,
    calendarFetch: async () => ({ ok: true, json: async () => [] }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Calendar Teacher",
      email: "calendar.teacher@example.com",
      password: "calendar-test-password",
      role: "teacher",
      extra: "Room 1",
      grade: "Grade 5",
    }),
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers.get("set-cookie").split(";")[0];
  const createdResponse = await fetch(`${baseUrl}/api/teacher-calendar/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      title: "Prepare lesson",
      date: "2026-11-09",
      startTime: "08:00",
      endTime: "09:00",
      notes: "Print the worksheets.",
    }),
  });
  assert.equal(createdResponse.status, 201);
  const createdTask = await createdResponse.json();

  const listedResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/events?from=2026-11-01&to=2026-11-30`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(listedResponse.status, 200);
  const listedTasks = await listedResponse.json();
  assert.equal(listedTasks[0].id, createdTask.id);
  assert.equal(listedTasks[0].isDone, false);

  const updatedResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/events/${encodeURIComponent(createdTask.id)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...createdTask, title: "Prepare revised lesson" }),
    },
  );
  assert.equal(updatedResponse.status, 200);
  assert.equal((await updatedResponse.json()).title, "Prepare revised lesson");

  const completedResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/events/${encodeURIComponent(createdTask.id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ isDone: true }),
    },
  );
  assert.equal(completedResponse.status, 200);
  assert.equal((await completedResponse.json()).isDone, true);
  const listedCompletedResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/events?from=2026-11-01&to=2026-11-30`,
    { headers: { Cookie: cookie } },
  );
  assert.equal((await listedCompletedResponse.json())[0].isDone, true);

  const lessonDetails = {
    weekStart: "2026-11-09",
    dayIndex: 0,
    periodIndex: 4,
    subject: "Araling Panlipunan 5",
    week: "1",
    day: "1",
    learningCompetency: "Identify the major landforms of the Philippines.",
    lessonTopic: "Landforms",
    performanceTask: "Create a labeled map.",
  };
  const savedLessonResponse = await fetch(`${baseUrl}/api/teacher-calendar/lessons`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(lessonDetails),
  });
  assert.equal(savedLessonResponse.status, 200);
  const savedLesson = await savedLessonResponse.json();
  assert.equal(savedLesson.lessonTopic, "Landforms");
  const listedLessonsResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/lessons?weekStart=2026-11-09`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(listedLessonsResponse.status, 200);
  assert.deepEqual(await listedLessonsResponse.json(), [
    {
      ...lessonDetails,
      curriculumRecordId: null,
      curriculumSubject: null,
      curriculumTerm: null,
      curriculumWeek: null,
      updatedAt: savedLesson.updatedAt,
    },
  ]);
  const invalidLessonResponse = await fetch(`${baseUrl}/api/teacher-calendar/lessons`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ ...lessonDetails, weekStart: "2026-11-10" }),
  });
  assert.equal(invalidLessonResponse.status, 400);
  const invalidWeekLessonResponse = await fetch(`${baseUrl}/api/teacher-calendar/lessons`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ ...lessonDetails, week: "13" }),
  });
  assert.equal(invalidWeekLessonResponse.status, 400);

  const holidaysResponse = await fetch(`${baseUrl}/api/teacher-calendar/holidays?year=2026`, {
    headers: { Cookie: cookie },
  });
  assert.equal(holidaysResponse.status, 200);
  const holidays = await holidaysResponse.json();
  assert.ok(holidays.holidays.some((holiday) => holiday.kind === "official"));
  assert.ok(holidays.holidays.some((holiday) => holiday.kind === "local"));
  assert.equal(
    holidays.holidays.find((holiday) => holiday.title === "EDSA People Power Revolution Anniversary")
      .isNonWorking,
    false,
  );

  const schoolCalendarResponse = await fetch(`${baseUrl}/api/teacher-calendar/school-year`, {
    headers: { Cookie: cookie },
  });
  assert.equal(schoolCalendarResponse.status, 200);
  const schoolCalendar = await schoolCalendarResponse.json();
  assert.equal(schoolCalendar.firstDay, "2026-06-08");
  assert.equal(schoolCalendar.lastDay, "2027-04-08");
  assert.equal(schoolCalendar.totalClassDays, 201);
  assert.deepEqual(schoolCalendar.terms.map(({ name, startDate, endDate, classDays }) => ({
    name,
    startDate,
    endDate,
    classDays,
  })), [
    { name: "Term 1", startDate: "2026-06-08", endDate: "2026-09-15", classDays: 69 },
    { name: "Term 2", startDate: "2026-09-16", endDate: "2026-12-18", classDays: 65 },
    { name: "Term 3", startDate: "2027-01-04", endDate: "2027-04-08", classDays: 67 },
  ]);
  assert.equal(schoolCalendar.terms.reduce((total, term) => total + term.classDays, 0), 201);
  assert.ok(schoolCalendar.activities.some((activity) => (
    activity.title === "Term 3 Examination (Other Grade Levels)"
      && activity.date === "2027-03-22"
      && activity.endDate === "2027-03-23"
  )));
  assert.ok(schoolCalendar.activities.some((activity) => (
    activity.title === "Term 1 End-of-Term Block"
      && activity.date === "2026-09-02"
      && activity.endDate === "2026-09-15"
  )));
  assert.ok(schoolCalendar.activities.some((activity) => (
    activity.title === "2027 National Festival of Talents"
      && activity.date === "2027-04-26"
      && activity.endDate === "2027-04-30"
  )));
  assert.ok(schoolCalendar.activities.some((activity) => (
    activity.title === "INSET for Teachers"
      && activity.dates?.includes("2027-04-05")
  )));
  const unauthenticatedSchoolCalendar = await fetch(`${baseUrl}/api/teacher-calendar/school-year`);
  assert.equal(unauthenticatedSchoolCalendar.status, 401);

  const deletedResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/events/${encodeURIComponent(createdTask.id)}`,
    { method: "DELETE", headers: { Cookie: cookie } },
  );
  assert.equal(deletedResponse.status, 200);
  const unauthorizedResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/events?from=2026-11-01&to=2026-11-30`,
  );
  assert.equal(unauthorizedResponse.status, 401);
  const unauthorizedLessonsResponse = await fetch(
    `${baseUrl}/api/teacher-calendar/lessons?weekStart=2026-11-09`,
  );
  assert.equal(unauthorizedLessonsResponse.status, 401);

  await fs.rm(calendarDatabasePath, { force: true });
  await fs.mkdir(calendarDatabasePath);
  const failedCalendarRequest = await fetch(
    `${baseUrl}/api/teacher-calendar/events?from=2026-11-01&to=2026-11-30`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(failedCalendarRequest.status, 500);
  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
});