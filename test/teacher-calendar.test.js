"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const {
  CalendarValidationError,
  createTeacherCalendarStore,
} = require("../teacher-calendar-store");

test("calendar tasks persist and are isolated by teacher", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-"));
  const databasePath = path.join(directory, "calendar.sqlite");
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createTeacherCalendarStore({ databasePath });

  assert.deepEqual(
    await Promise.all([
      store.listTasks("teacher-a", "2026-11-01", "2026-11-30"),
      store.listTasks("teacher-a", "2026-11-01", "2026-11-30"),
    ]),
    [[], []],
  );
  const firstTask = await store.createTask("teacher-a", {
    title: "Prepare science lesson",
    date: "2026-11-09",
    startTime: "09:00",
    endTime: "10:00",
    notes: "Bring the activity sheets.",
  });
  assert.equal(
    (await fs.readdir(directory)).some((name) => name.startsWith("calendar.sqlite.pre-migration-")),
    false,
  );
  await store.createTask("teacher-b", {
    title: "Prepare science lesson",
    date: "2026-11-09",
  });

  assert.equal(firstTask.title, "Prepare science lesson");
  assert.equal(firstTask.isDone, false);
  const firstTeacherTasks = await store.listTasks("teacher-a", "2026-11-01", "2026-11-30");
  assert.equal(firstTeacherTasks.length, 1);
  assert.equal(firstTeacherTasks[0].id, firstTask.id);
  assert.equal(firstTeacherTasks[0].isDone, false);
  assert.equal(await store.setTaskDone("teacher-b", firstTask.id, true), null);
  assert.equal((await store.setTaskDone("teacher-a", firstTask.id, true)).isDone, true);
  await assert.rejects(store.setTaskDone("teacher-a", firstTask.id, "yes"), CalendarValidationError);
  assert.equal(await store.updateTask("teacher-b", firstTask.id, {
    title: "Changed by another teacher",
    date: "2026-11-09",
  }), null);
  assert.equal(await store.deleteTask("teacher-b", firstTask.id), false);

  const restartedStore = createTeacherCalendarStore({ databasePath });
  const updatedTask = await restartedStore.updateTask("teacher-a", firstTask.id, {
    title: "Prepare revised science lesson",
    date: "2026-11-10",
    startTime: "",
    endTime: "",
    notes: "",
  });
  assert.equal(updatedTask.title, "Prepare revised science lesson");
  assert.equal(updatedTask.isDone, true);
  const updatedTeacherTasks = await restartedStore.listTasks("teacher-a", "2026-11-10", "2026-11-10");
  assert.equal(updatedTeacherTasks.length, 1);
  assert.equal(updatedTeacherTasks[0].title, updatedTask.title);
  assert.equal(updatedTeacherTasks[0].isDone, true);
  assert.equal((await restartedStore.setTaskDone("teacher-a", firstTask.id, false)).isDone, false);
  assert.equal(await restartedStore.deleteTask("teacher-a", firstTask.id), true);

  await assert.rejects(
    restartedStore.createTask("teacher-a", {
      title: "Invalid time range",
      date: "2026-11-10",
      startTime: "14:00",
      endTime: "13:00",
    }),
    CalendarValidationError,
  );
});

test("calendar store adds completion status to an existing task database", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-migration-"));
  const databasePath = path.join(directory, "calendar.sqlite");
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE calendar_tasks (
      id TEXT PRIMARY KEY,
      teacher_id TEXT NOT NULL,
      title TEXT NOT NULL,
      task_date TEXT NOT NULL,
      start_time TEXT NOT NULL DEFAULT '',
      end_time TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO calendar_tasks (
      id, teacher_id, title, task_date, created_at, updated_at
    ) VALUES ('existing-task', 'teacher-a', 'Existing task', '2026-11-09', 'created', 'updated');
  `);
  database.close();

  const store = createTeacherCalendarStore({ databasePath });
  const tasks = await store.listTasks("teacher-a", "2026-11-01", "2026-11-30");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, "existing-task");
  assert.equal(tasks[0].isDone, false);
  const backupName = (await fs.readdir(directory))
    .find((name) => name.startsWith("calendar.sqlite.pre-migration-"));
  assert.ok(backupName, "the existing database is backed up before its schema is upgraded");
  const backup = new DatabaseSync(path.join(directory, backupName));
  assert.equal(
    backup.prepare("PRAGMA table_info(calendar_tasks)").all()
      .some((column) => column.name === "is_done"),
    false,
  );
  assert.equal(
    backup.prepare("SELECT title FROM calendar_tasks WHERE id = ?").get("existing-task").title,
    "Existing task",
  );
  backup.close();
  assert.equal((await store.setTaskDone("teacher-a", "existing-task", true)).isDone, true);
});

test("lesson details persist by teacher, week, day, period, and subject", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-lessons-"));
  const databasePath = path.join(directory, "calendar.sqlite");
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createTeacherCalendarStore({ databasePath });
  const lesson = {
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

  assert.deepEqual(await store.saveLesson("teacher-a", lesson), {
    ...lesson,
    curriculumRecordId: null,
    curriculumSubject: null,
    curriculumTerm: null,
    curriculumWeek: null,
    updatedAt: (await store.listLessons("teacher-a", lesson.weekStart))[0]?.updatedAt,
  });
  assert.equal((await store.listLessons("teacher-b", lesson.weekStart)).length, 0);

  const restartedStore = createTeacherCalendarStore({ databasePath });
  const updatedLesson = await restartedStore.saveLesson("teacher-a", {
    ...lesson,
    learningCompetency: "Describe the major landforms of the Philippines.",
  });
  assert.equal(updatedLesson.learningCompetency, "Describe the major landforms of the Philippines.");
  assert.equal((await restartedStore.listLessons("teacher-a", lesson.weekStart)).length, 1);
  const connectedLesson = await restartedStore.saveLesson("teacher-a", {
    ...lesson,
    curriculumRecordId: 42,
    curriculumSubject: "Araling Panlipunan",
    curriculumTerm: "First Term",
    curriculumWeek: 14,
  });
  assert.equal(connectedLesson.curriculumRecordId, 42);
  assert.equal(connectedLesson.curriculumWeek, 14);
  assert.deepEqual(
    { ...(await restartedStore.listLessons("teacher-a", lesson.weekStart))[0] },
    connectedLesson,
  );
  assert.equal((await restartedStore.listLessons("teacher-a", "2026-11-16")).length, 0);

  await assert.rejects(
    restartedStore.saveLesson("teacher-a", { ...lesson, weekStart: "2026-11-10" }),
    CalendarValidationError,
  );
  await assert.rejects(
    restartedStore.saveLesson("teacher-a", {
      ...lesson,
      performanceTask: "x".repeat(2001),
    }),
    CalendarValidationError,
  );
  await assert.rejects(
    restartedStore.saveLesson("teacher-a", { ...lesson, week: "13" }),
    CalendarValidationError,
  );
  await assert.rejects(
    restartedStore.saveLesson("teacher-a", { ...lesson, day: "6" }),
    CalendarValidationError,
  );
  await assert.rejects(
    restartedStore.saveLesson("teacher-a", {
      ...lesson,
      curriculumRecordId: 42,
      curriculumSubject: "Araling Panlipunan",
    }),
    CalendarValidationError,
  );

  await restartedStore.saveLesson("teacher-a", {
    ...lesson,
    weekStart: "2026-11-16",
    dayIndex: 1,
    periodIndex: 2,
    subject: "Mathematics 5",
  });
  await restartedStore.saveLesson("teacher-b", lesson);
  assert.deepEqual(
    (await restartedStore.listAllLessons("teacher-a")).map((saved) => saved.weekStart),
    ["2026-11-09", "2026-11-16"],
  );
  assert.equal(await restartedStore.deleteAllLessons("teacher-a"), 2);
  assert.equal((await restartedStore.listAllLessons("teacher-a")).length, 0);
  assert.equal((await restartedStore.listAllLessons("teacher-b")).length, 1);
});

test("calendar store migrates existing lesson rows to retain curriculum connections", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-curriculum-migration-"));
  const databasePath = path.join(directory, "calendar.sqlite");
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE calendar_lesson_plans (
      teacher_id TEXT NOT NULL,
      week_start TEXT NOT NULL,
      day_index INTEGER NOT NULL,
      period_index INTEGER NOT NULL,
      subject TEXT NOT NULL,
      week TEXT NOT NULL,
      day TEXT NOT NULL,
      learning_competency TEXT NOT NULL,
      lesson_topic TEXT NOT NULL,
      performance_task TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (teacher_id, week_start, day_index, period_index, subject)
    );
  `);
  database.prepare(`
    INSERT INTO calendar_lesson_plans (
      teacher_id, week_start, day_index, period_index, subject, week, day,
      learning_competency, lesson_topic, performance_task, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "teacher-a", "2026-11-09", 0, 0, "Existing Subject", "1", "1",
    "Existing competency", "Existing topic", "Existing task", "existing timestamp",
  );
  database.close();

  const store = createTeacherCalendarStore({ databasePath });
  const existingLesson = (await store.listLessons("teacher-a", "2026-11-09"))[0];
  assert.equal(existingLesson.lessonTopic, "Existing topic");
  assert.equal(existingLesson.curriculumRecordId, null);
  const lesson = await store.saveLesson("teacher-a", {
    weekStart: "2026-11-09",
    dayIndex: 0,
    periodIndex: 1,
    subject: "Mathematics 5",
    week: "1",
    day: "1",
    learningCompetency: "Identify place value.",
    lessonTopic: "Whole numbers",
    performanceTask: "",
    curriculumRecordId: 256,
    curriculumSubject: "Mathematics",
    curriculumTerm: "Third Term",
    curriculumWeek: 13,
  });
  assert.equal(lesson.curriculumRecordId, 256);
  assert.equal(
    (await store.listLessons("teacher-a", lesson.weekStart))
      .find((record) => record.curriculumRecordId === 256).curriculumTerm,
    "Third Term",
  );
});

test("holiday sync caches JSON, keeps overlaps, and falls back to bundled dates", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-holidays-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  let currentTime = Date.UTC(2026, 0, 1);
  let fetchCount = 0;
  const store = createTeacherCalendarStore({
    databasePath: path.join(directory, "calendar.sqlite"),
    now: () => currentTime,
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return {
          ok: true,
          json: async () => [
            { date: "2026-09-17", name: "National observance overlap" },
            { date: "2026-10-10", name: "Remote public holiday" },
            { date: "2026-10-11", name: "Stale remote holiday" },
          ],
        };
      }
      return {
        ok: true,
        json: async () => [
          { date: "2026-09-17", name: "National observance overlap" },
          { date: "2026-10-10", name: "Remote public holiday" },
        ],
      };
    },
  });

  const firstSync = await store.getHolidays(2026);
  const overlap = firstSync.holidays.filter((holiday) => holiday.date === "2026-09-17");
  assert.deepEqual(overlap.map((holiday) => holiday.kind).sort(), ["local", "official"]);
  assert.ok(firstSync.holidays.some((holiday) => holiday.date === "2026-03-20"));
  assert.ok(firstSync.holidays.some((holiday) => holiday.date === "2026-10-10"));

  const cachedSync = await store.getHolidays(2026);
  assert.equal(fetchCount, 1);
  assert.equal(cachedSync.holidays.filter((holiday) => holiday.date === "2026-09-17").length, 2);

  currentTime += 24 * 60 * 60 * 1000 + 1;
  await store.getHolidays(2026);
  assert.equal(fetchCount, 2);
  assert.equal((await store.getHolidays(2026)).holidays
    .some((holiday) => holiday.date === "2026-10-11"), false,
  "removed remote holidays are not retained after refresh");
  assert.equal((await store.getHolidays(2026)).holidays
    .filter((holiday) => holiday.date === "2026-09-17").length, 2);

  currentTime += 24 * 60 * 60 * 1000 + 1;
  const offlineRefreshStore = createTeacherCalendarStore({
    databasePath: path.join(directory, "calendar.sqlite"),
    now: () => currentTime,
    fetchImpl: async () => { throw new Error("offline"); },
  });
  const offlineRefresh = await offlineRefreshStore.getHolidays(2026);
  assert.match(offlineRefresh.sync.national.warning, /offline/);
  assert.ok(offlineRefresh.holidays.some((holiday) => holiday.date === "2026-10-10"),
    "last-known national holidays remain available when refresh fails");

  const fallbackStore = createTeacherCalendarStore({
    databasePath: path.join(directory, "fallback.sqlite"),
    now: () => currentTime,
    fetchImpl: async () => { throw new Error("offline"); },
  });
  const fallback = await fallbackStore.getHolidays(2026);
  assert.match(fallback.sync.national.warning, /offline/);
  assert.ok(fallback.holidays.some((holiday) => holiday.date === "2026-03-20"));
  assert.ok(fallback.holidays.some((holiday) => holiday.kind === "local"));
});

test("holiday refresh rolls back deleted dates if the sync status update fails", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "teacher-calendar-holiday-transaction-"));
  const databasePath = path.join(directory, "calendar.sqlite");
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  let currentTime = Date.UTC(2026, 0, 1);
  let fetchCount = 0;
  const store = createTeacherCalendarStore({
    databasePath,
    now: () => currentTime,
    fetchImpl: async () => {
      fetchCount += 1;
      return {
        ok: true,
        json: async () => [
          { date: "2026-09-01", name: fetchCount === 1 ? "Original remote holiday" : "Replacement holiday" },
        ],
      };
    },
  });
  await store.getHolidays(2026);

  const setupDatabase = new DatabaseSync(databasePath);
  setupDatabase.exec(`
    CREATE TRIGGER reject_holiday_sync_status
    BEFORE INSERT ON calendar_holiday_syncs
    WHEN NEW.scope = 'official:PH'
    BEGIN
      SELECT RAISE(ABORT, 'simulate sync status failure');
    END;
  `);
  setupDatabase.close();
  currentTime += 24 * 60 * 60 * 1000 + 1;

  await assert.rejects(store.getHolidays(2026), /simulate sync status failure/);
  const verifyDatabase = new DatabaseSync(databasePath);
  const originalCount = verifyDatabase.prepare(`
    SELECT COUNT(*) AS count
    FROM calendar_holidays
    WHERE year = 2026 AND kind = 'official' AND title = 'Original remote holiday'
  `).get().count;
  verifyDatabase.close();
  assert.equal(originalCount, 1, "failed refresh leaves the previous holiday set intact");
});
