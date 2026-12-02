"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createTeacherScheduleSyncService } = require("../teacher-schedule-sync");

function createCalendar(overrides = {}) {
  return {
    schoolYear: "2026-2027",
    firstDay: "2026-06-08",
    lastDay: "2027-04-08",
    terms: [{
      name: "Term 1",
      startDate: "2026-06-08",
      endDate: "2026-09-15",
      instructionalBlock: { startDate: "2026-06-15", endDate: "2026-09-01" },
    }],
    activities: [],
    ...overrides,
  };
}

function createCurriculumService(records = []) {
  const requests = [];
  return {
    requests,
    listSubjects: () => [
      { id: 1, name: "Mathematics", gradeLevel: 5 },
      { id: 2, name: "Mathematics", gradeLevel: 6 },
      { id: 3, name: "English", gradeLevel: 5 },
    ],
    getCurriculum: (subject, term, week) => {
      requests.push({ subject, term, week });
      return records;
    },
  };
}

test("sync derives active term and instructional week and preserves curriculum order", () => {
  const curriculumService = createCurriculumService([
    { id: 2, subdomain: "Second lesson", learningCompetency: "Competency 2" },
    { id: 1, subdomain: "First lesson", learningCompetency: "Competency 1" },
  ]);
  const service = createTeacherScheduleSyncService({
    curriculumService,
    calendar: createCalendar(),
  });

  const result = service.synchronize({
    date: "2026-06-22",
    gradeLevel: "Grade 5",
    subjects: [{ subject: "Mathematics 5", days: [0, 1, 2] }],
  });

  assert.equal(result.status, "ready");
  assert.equal(result.school_year, "2026-2027");
  assert.equal(result.term_or_quarter, "Term 1");
  assert.equal(result.week_number, 2);
  assert.deepEqual(curriculumService.requests, [{ subject: "1", term: "1", week: "2" }]);
  assert.deepEqual(result.items.map((item) => item.date), [
    "2026-06-22",
    "2026-06-23",
  ]);
  assert.deepEqual(result.items.map((item) => item.lesson_title), [
    "Second lesson",
    "First lesson",
  ]);
  assert.deepEqual(Object.keys(result.items[0]), [
    "date",
    "school_year",
    "term_or_quarter",
    "week_number",
    "grade_level",
    "subject",
    "lesson_title",
    "learning_competency",
    "calendar_event",
    "instructional_status",
    "rescheduled_from",
  ]);
});

test("competency lookup uses the selected week and exact grade-level subject", () => {
  const service = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService([
      {
        id: 8,
        subjectId: 1,
        subjectName: "Mathematics",
        termName: "First Term",
        subdomain: "Number Sense",
        learningCompetency: "Identify place value.",
      },
    ]),
    calendar: createCalendar(),
  });

  const result = service.getCompetencies({
    date: "2026-06-22",
    gradeLevel: "Grade 5",
    subject: "Mathematics 5",
    week: "3",
  });

  assert.equal(result.status, "ready");
  assert.equal(result.term_or_quarter, "Term 1");
  assert.equal(result.week_number, 3);
  assert.equal(result.subject, "Mathematics");
  assert.deepEqual(result.records, [{
    id: 8,
    subject_id: 1,
    subject: "Mathematics",
    term: "First Term",
    week_number: 3,
    lesson_title: "Number Sense",
    topic: "Number Sense",
    learning_competency: "Identify place value.",
  }]);

  const invalidWeek = service.getCompetencies({
    date: "2026-06-22",
    gradeLevel: 5,
    subject: "Mathematics 5",
    week: "not-a-week",
  });
  assert.equal(invalidWeek.status, "configuration-error");
  assert.deepEqual(invalidWeek.records, []);
});

test("competency lookup uses the explicitly selected term instead of today's term", () => {
  const curriculumService = createCurriculumService([
    {
      id: 12,
      subjectId: 1,
      subjectName: "Mathematics",
      termName: "Second Term",
      subdomain: "Fractions",
      learningCompetency: "Compare fractions.",
    },
  ]);
  const service = createTeacherScheduleSyncService({
    curriculumService,
    calendar: createCalendar({
      terms: [
        {
          name: "Term 1",
          startDate: "2026-06-08",
          endDate: "2026-09-15",
          instructionalBlock: { startDate: "2026-06-15", endDate: "2026-09-01" },
        },
        {
          name: "Term 2",
          startDate: "2026-09-16",
          endDate: "2026-12-18",
          instructionalBlock: { startDate: "2026-09-21", endDate: "2026-12-11" },
        },
      ],
    }),
  });

  const result = service.getCompetencies({
    date: "2026-06-22",
    gradeLevel: 5,
    subject: "Mathematics 5",
    week: "3",
    term: "Term 2",
  });

  assert.equal(result.status, "ready");
  assert.equal(result.term_or_quarter, "Term 2");
  assert.deepEqual(curriculumService.requests, [{ subject: "1", term: "2", week: "3" }]);
  assert.equal(result.records[0].term, "Second Term");
});

test("sync schedules overflow lessons on the next instructional day without duplicates", () => {
  const service = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService([
      { id: 1, subdomain: "First lesson", learningCompetency: "Competency 1" },
      { id: 2, subdomain: "Second lesson", learningCompetency: "Competency 2" },
    ]),
    calendar: createCalendar(),
  });

  const result = service.synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0] }],
  });

  assert.equal(result.status, "ready");
  assert.deepEqual(result.items.map((item) => item.date), [
    "2026-06-22",
    "2026-06-29",
  ]);
  assert.deepEqual(result.items.map((item) => item.lesson_title), [
    "First lesson",
    "Second lesson",
  ]);
});

test("sync blocks a school activity and reschedules an examination lesson without duplicates", () => {
  const service = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService([
      { id: 1, subdomain: "Lesson", learningCompetency: "Competency" },
      { id: 1, subdomain: "Duplicate", learningCompetency: "Duplicate competency" },
    ]),
    calendar: createCalendar({
      activities: [
        { date: "2026-06-22", title: "Term 1 Examination", kind: "examination" },
        { date: "2026-06-23", title: "School Activity", kind: "school-event" },
      ],
    }),
  });

  const result = service.synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0, 1, 2] }],
  });

  assert.equal(result.status, "ready");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].date, "2026-06-24");
  assert.equal(result.items[0].rescheduled_from, "2026-06-22");
  assert.equal(result.items[0].calendar_event, "Term 1 Examination");
  assert.equal(result.items[0].instructional_status, "rescheduled");
});

test("sync detects holidays, INSET, suspensions, and no-class calendar tasks", () => {
  const service = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService([
      { id: 1, subdomain: "Lesson", learningCompetency: "Competency" },
    ]),
    calendar: createCalendar({
      activities: [
        { date: "2026-06-22", title: "INSET for Teachers", kind: "training" },
        { date: "2026-06-23", title: "Classes Suspended", kind: "school-event" },
        { date: "2026-06-26", title: "Learner Break", kind: "break" },
      ],
    }),
  });

  const result = service.synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0, 1, 2, 3, 4] }],
    holidays: [{ date: "2026-06-24", title: "Local Holiday", isNonWorking: true }],
    events: [{ date: "2026-06-25", title: "No Classes", notes: "" }],
  });

  assert.equal(result.status, "ready");
  assert.equal(result.items[0].date, "2026-06-29");
  assert.equal(result.items[0].rescheduled_from, "2026-06-22");
  assert.match(result.items[0].calendar_event, /INSET for Teachers/);
});

test("sync reports overlapping or incomplete terms instead of assigning", () => {
  const service = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService([
      { id: 1, subdomain: "Lesson", learningCompetency: "Competency" },
    ]),
    calendar: createCalendar({
      terms: [
        {
          name: "Term 1",
          startDate: "2026-06-08",
          endDate: "2026-07-01",
          instructionalBlock: { startDate: "2026-06-15", endDate: "2026-07-01" },
        },
        {
          name: "Term 2",
          startDate: "2026-07-01",
          endDate: "2026-09-15",
          instructionalBlock: { startDate: "2026-07-01", endDate: "2026-09-01" },
        },
      ],
    }),
  });

  const result = service.synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0] }],
  });
  assert.equal(result.status, "configuration-error");
  assert.match(result.message, /overlap/);
  assert.deepEqual(result.items, []);

  const incomplete = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService(),
    calendar: createCalendar({
      terms: [{
        name: "Term 1",
        startDate: "2026-06-08",
        endDate: "2026-09-15",
      }],
    }),
  }).synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0] }],
  });
  assert.equal(incomplete.status, "configuration-error");
  assert.deepEqual(incomplete.items, []);
});

test("sync reports ambiguous subjects, exhausted instructional dates, and empty weeks", () => {
  const curriculumService = createCurriculumService([
    { id: 1, subdomain: "Lesson", learningCompetency: "Competency" },
  ]);
  curriculumService.listSubjects = () => [
    { id: 1, name: "EPP - ICT", gradeLevel: 5 },
    { id: 2, name: "EPP - AFA / FCS / IA", gradeLevel: 5 },
  ];
  const ambiguous = createTeacherScheduleSyncService({
    curriculumService,
    calendar: createCalendar(),
  }).synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "EPP 5", days: [0] }],
  });
  assert.equal(ambiguous.status, "conflict");
  assert.match(ambiguous.conflicts[0], /multiple/);

  const exhausted = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService([
      { id: 1, subdomain: "Lesson", learningCompetency: "Competency" },
    ]),
    calendar: createCalendar({
      terms: [{
        name: "Term 1",
        startDate: "2026-06-08",
        endDate: "2026-06-15",
        instructionalBlock: { startDate: "2026-06-15", endDate: "2026-06-15" },
      }],
      activities: [{ date: "2026-06-15", title: "No Classes", kind: "school-event" }],
    }),
  }).synchronize({
    date: "2026-06-15",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0] }],
  });
  assert.equal(exhausted.status, "conflict");
  assert.match(exhausted.conflicts[0], /could not be rescheduled/);

  const empty = createTeacherScheduleSyncService({
    curriculumService: createCurriculumService(),
    calendar: createCalendar(),
  }).synchronize({
    date: "2026-06-22",
    gradeLevel: 5,
    subjects: [{ subject: "Mathematics 5", days: [0] }],
  });
  assert.equal(empty.status, "empty");
  assert.deepEqual(empty.items, []);
});
