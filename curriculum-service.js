"use strict";

const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

class CurriculumValidationError extends Error {}
class CurriculumNotFoundError extends Error {}

class CurriculumUnavailableError extends Error {
  constructor(cause) {
    super("The curriculum database is unavailable.", { cause });
  }
}

function parseSubject(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) {
    throw new CurriculumValidationError("Choose a valid curriculum subject.");
  }
  const subject = value.trim();
  if (/^\d+$/.test(subject)) {
    const id = Number(subject);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new CurriculumValidationError("Choose a valid curriculum subject.");
    }
    return { id };
  }
  return { name: subject };
}

function parseTerm(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 100) {
    throw new CurriculumValidationError("Choose a valid curriculum term.");
  }
  const term = value.trim();
  if (/^\d+$/.test(term)) {
    const termNo = Number(term);
    if (!Number.isSafeInteger(termNo) || termNo < 1 || termNo > 10) {
      throw new CurriculumValidationError("Choose a valid curriculum term.");
    }
    return { termNo };
  }
  return { name: term };
}

function parseWeek(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw new CurriculumValidationError("Choose a valid curriculum week.");
  }
  const week = Number(value.trim());
  if (!Number.isSafeInteger(week) || week < 1 || week > 52) {
    throw new CurriculumValidationError("Choose a valid curriculum week.");
  }
  return week;
}

function createCurriculumService(options = {}) {
  if (typeof options.databasePath !== "string" || !options.databasePath.trim()) {
    throw new Error("A curriculum database path is required.");
  }
  const databasePath = path.resolve(options.databasePath);

  function withDatabase(callback) {
    let database;
    try {
      database = new DatabaseSync(databasePath, { readOnly: true });
      database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
      return callback(database);
    } catch (error) {
      if (error instanceof CurriculumValidationError || error instanceof CurriculumNotFoundError) {
        throw error;
      }
      throw new CurriculumUnavailableError(error);
    } finally {
      if (database) database.close();
    }
  }

  function resolveSubject(database, value) {
    const subjectFilter = parseSubject(value);
    const subject = subjectFilter.id
      ? database.prepare(`
        SELECT id, name, grade_level AS gradeLevel, source_file AS sourceFile
        FROM subjects
        WHERE id = ?
      `).get(subjectFilter.id)
      : database.prepare(`
        SELECT id, name, grade_level AS gradeLevel, source_file AS sourceFile
        FROM subjects
        WHERE name = ?
      `).get(subjectFilter.name);
    if (!subject) throw new CurriculumNotFoundError("Curriculum subject not found.");
    return subject;
  }

  function resolveTerm(database, subjectId, value) {
    const termFilter = parseTerm(value);
    const term = termFilter.termNo
      ? database.prepare(`
        SELECT term_no AS termNo, term_name AS termName
        FROM curriculum
        WHERE subject_id = ? AND term_no = ?
        GROUP BY term_no, term_name
        ORDER BY term_no
        LIMIT 1
      `).get(subjectId, termFilter.termNo)
      : database.prepare(`
        SELECT term_no AS termNo, term_name AS termName
        FROM curriculum
        WHERE subject_id = ? AND term_name = ?
        GROUP BY term_no, term_name
        ORDER BY term_no
        LIMIT 1
      `).get(subjectId, termFilter.name);
    if (!term) throw new CurriculumNotFoundError("Curriculum term not found for this subject.");
    return term;
  }

  function listSubjects() {
    return withDatabase((database) => database.prepare(`
      SELECT id, name, grade_level AS gradeLevel, source_file AS sourceFile
      FROM subjects
      ORDER BY name, id
    `).all());
  }

  function listTerms(subjectValue) {
    return withDatabase((database) => {
      const subject = resolveSubject(database, subjectValue);
      return database.prepare(`
        SELECT term_no AS termNo, term_name AS termName
        FROM curriculum
        WHERE subject_id = ?
        GROUP BY term_no, term_name
        ORDER BY term_no
      `).all(subject.id);
    });
  }

  function listWeeks(subjectValue, termValue) {
    return withDatabase((database) => {
      const subject = resolveSubject(database, subjectValue);
      const term = resolveTerm(database, subject.id, termValue);
      const subjectWeeks = database.prepare(`
        SELECT MAX(week_end) AS maxWeek
        FROM curriculum
        WHERE subject_id = ? AND term_no = ? AND week_end IS NOT NULL
      `).get(subject.id, term.termNo);
      const sourceWeeks = subjectWeeks.maxWeek === null
        ? database.prepare(`
          SELECT MAX(week_end) AS maxWeek
          FROM curriculum
          WHERE term_no = ? AND week_end IS NOT NULL
        `).get(term.termNo)
        : subjectWeeks;
      const maxWeek = Number(sourceWeeks.maxWeek) || 0;
      return Array.from({ length: maxWeek }, (_, index) => index + 1);
    });
  }

  function selectCurriculum(database, subjectId, termNo, week) {
    return database.prepare(`
      SELECT c.id, s.id AS subjectId, s.name AS subjectName,
             c.term_no AS termNo, c.term_name AS termName,
             c.week_start AS weekStart, c.week_end AS weekEnd,
             c.week_label AS weekLabel, c.subdomain,
             c.values_focus AS valuesFocus,
             c.content_standard AS contentStandard,
             c.performance_standard AS performanceStandard,
             c.learning_competency AS learningCompetency,
             c.suggested_activities AS suggestedActivities,
             c.source_note AS sourceNote,
             c.source_database AS sourceDatabase
      FROM curriculum c
      JOIN subjects s ON s.id = c.subject_id
      WHERE c.subject_id = ?
        AND c.term_no = ?
        AND (
          (c.week_start = ? AND c.week_end = ?)
          OR (c.week_start <= ? AND c.week_end >= ?)
          OR c.week_label = '*'
          OR (c.week_start IS NULL AND c.week_end IS NULL)
        )
      ORDER BY
        CASE WHEN c.week_start IS NULL AND c.week_end IS NULL THEN 1 ELSE 0 END,
        c.week_start, c.week_end, c.id
    `).all(subjectId, termNo, week, week, week, week);
  }

  function getCurriculum(subjectValue, termValue, weekValue) {
    const week = parseWeek(weekValue);
    return withDatabase((database) => {
      const subject = resolveSubject(database, subjectValue);
      const term = resolveTerm(database, subject.id, termValue);
      return selectCurriculum(database, subject.id, term.termNo, week);
    });
  }

  function search(query) {
    if (typeof query !== "string" || !query.trim() || query.trim().length > 120) {
      throw new CurriculumValidationError("Enter a search term up to 120 characters.");
    }
    const keyword = query.trim().toLocaleLowerCase();
    return withDatabase((database) => database.prepare(`
      SELECT c.id, s.id AS subjectId, s.name AS subjectName,
             c.term_no AS termNo, c.term_name AS termName,
             c.week_start AS weekStart, c.week_end AS weekEnd,
             c.week_label AS weekLabel, c.subdomain,
             c.values_focus AS valuesFocus,
             c.content_standard AS contentStandard,
             c.performance_standard AS performanceStandard,
             c.learning_competency AS learningCompetency,
             c.suggested_activities AS suggestedActivities,
             c.source_note AS sourceNote,
             c.source_database AS sourceDatabase
      FROM curriculum c
      JOIN subjects s ON s.id = c.subject_id
      WHERE instr(lower(s.name), ?) > 0
         OR instr(lower(c.term_name), ?) > 0
         OR instr(lower(c.week_label), ?) > 0
         OR instr(lower(c.subdomain), ?) > 0
         OR instr(lower(c.values_focus), ?) > 0
         OR instr(lower(c.content_standard), ?) > 0
         OR instr(lower(c.performance_standard), ?) > 0
         OR instr(lower(c.learning_competency), ?) > 0
         OR instr(lower(c.suggested_activities), ?) > 0
         OR instr(lower(c.source_note), ?) > 0
         OR instr(lower(c.source_database), ?) > 0
      ORDER BY s.name, c.term_no, c.week_start, c.id
      LIMIT 100
    `).all(
      keyword, keyword, keyword, keyword, keyword, keyword,
      keyword, keyword, keyword, keyword, keyword,
    ));
  }

  return { listSubjects, listTerms, listWeeks, getCurriculum, search };
}

module.exports = {
  createCurriculumService,
  CurriculumValidationError,
  CurriculumNotFoundError,
  CurriculumUnavailableError,
};
