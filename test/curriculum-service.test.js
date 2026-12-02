"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const {
  createCurriculumService,
  CurriculumValidationError,
  CurriculumNotFoundError,
  CurriculumUnavailableError,
} = require("../curriculum-service");

async function createCurriculumDatabase(directory) {
  const databasePath = path.join(directory, "curriculum.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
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
  `);
  const saveSubject = database.prepare(
    "INSERT INTO subjects (id, name, grade_level, source_file) VALUES (?, ?, ?, ?)",
  );
  saveSubject.run(1, "Mathematics", 5, "Math source.pdf");
  saveSubject.run(2, "Filipino", 5, "Filipino source.pdf");
  const saveRecord = database.prepare(`
    INSERT INTO curriculum (
      id, subject_id, term_no, term_name, week_start, week_end, week_label,
      subdomain, values_focus, content_standard, performance_standard,
      learning_competency, suggested_activities, source_note, source_database
    ) VALUES (?, ?, 1, 'First Term', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Grade 5 source')
  `);
  saveRecord.run(
    1, 1, 3, 3, "3", "Number Sense", "Respect", null, null,
    "Exact competency — Filipino text: bahagi.", "Exact source activity.", "Exact source note",
  );
  saveRecord.run(
    2, 1, 2, 4, "2-4", "Number Sense", null, "Content standard",
    "Performance standard", "Range competency", "Range activity", null,
  );
  saveRecord.run(
    3, 1, null, null, "*", null, null, "Term content", "Term performance",
    "Term-wide competency", null, null,
  );
  saveRecord.run(
    4, 1, null, null, "All term", null, null, null, null,
    "NULL week-fields competency", null, null,
  );
  saveRecord.run(
    5, 1, 5, 5, "5", null, null, null, null,
    "Another week competency", null, null,
  );
  saveRecord.run(
    6, 2, 1, 2, "1-2", null, null, null, null,
    "Filipino competency", null, null,
  );
  database.close();
  return databasePath;
}

test("curriculum filters include exact weeks, inclusive ranges, and term-wide records", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "curriculum-service-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const databasePath = await createCurriculumDatabase(directory);
  const service = createCurriculumService({ databasePath });

  const weekThree = service.getCurriculum("1", "1", "3");
  assert.deepEqual(new Set(weekThree.map((record) => record.id)), new Set([1, 2, 3, 4]));
  assert.equal(weekThree.find((record) => record.id === 1).learningCompetency,
    "Exact competency — Filipino text: bahagi.");
  assert.equal(weekThree.find((record) => record.id === 1).contentStandard, null);
  assert.equal(weekThree.find((record) => record.id === 1).suggestedActivities,
    "Exact source activity.");

  const weekTwo = service.getCurriculum("Mathematics", "First Term", "2");
  assert.deepEqual(new Set(weekTwo.map((record) => record.id)), new Set([2, 3, 4]));
  const weekFour = service.getCurriculum("1", "1", "4");
  assert.ok(weekFour.some((record) => record.id === 2), "range end week is inclusive");
  const weekFive = service.getCurriculum("1", "1", "5");
  assert.ok(weekFive.some((record) => record.id === 5), "exact week remains available");
  assert.ok(weekFive.some((record) => record.id === 3), "star competency is term-wide");
  assert.ok(weekFive.some((record) => record.id === 4), "NULL week fields are term-wide");

  assert.deepEqual(service.listSubjects().map((subject) => subject.name), ["Filipino", "Mathematics"]);
  assert.deepEqual(
    service.listTerms("1").map((term) => ({ ...term })),
    [{ termNo: 1, termName: "First Term" }],
  );
  assert.deepEqual(service.listWeeks("1", "1"), [1, 2, 3, 4, 5]);
  assert.equal(service.search("exact competency").length, 1);
  assert.equal(service.search("content standard").length, 1);
  assert.deepEqual(service.search("' OR 1=1 --"), []);
});

test("curriculum service rejects malformed filters and unknown subject-term combinations", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "curriculum-validation-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const databasePath = await createCurriculumDatabase(directory);
  const service = createCurriculumService({ databasePath });

  assert.throws(() => service.listTerms(""), CurriculumValidationError);
  assert.throws(() => service.getCurriculum("1", "1", "0"), CurriculumValidationError);
  assert.throws(() => service.getCurriculum("1", "1", "1.5"), CurriculumValidationError);
  assert.throws(() => service.search(""), CurriculumValidationError);
  assert.throws(() => service.listTerms("99"), CurriculumNotFoundError);
  assert.throws(() => service.listWeeks("1", "Second Term"), CurriculumNotFoundError);
  assert.throws(() => service.getCurriculum("2", "2", "3"), CurriculumNotFoundError);
});

test("curriculum service reports a missing database instead of returning empty data", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "curriculum-unavailable-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = createCurriculumService({
    databasePath: path.join(directory, "missing.sqlite"),
  });
  assert.throws(() => service.listSubjects(), CurriculumUnavailableError);
});
