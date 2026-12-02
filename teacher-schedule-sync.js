"use strict";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

class ScheduleSyncConfigurationError extends Error {}

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dateNumber(value) {
  if (!isValidDate(value)) throw new ScheduleSyncConfigurationError(`Invalid calendar date: ${value || "missing"}.`);
  return Date.parse(`${value}T00:00:00.000Z`);
}

function dateString(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function calendarDateRange(calendar) {
  if (!calendar || typeof calendar !== "object"
    || typeof calendar.schoolYear !== "string" || !calendar.schoolYear.trim()
    || !isValidDate(calendar.firstDay) || !isValidDate(calendar.lastDay)
    || calendar.firstDay > calendar.lastDay
    || !Array.isArray(calendar.terms) || !calendar.terms.length
    || !Array.isArray(calendar.activities)) {
    throw new ScheduleSyncConfigurationError("The School Year Calendar is incomplete.");
  }
  const terms = calendar.terms.map((term) => {
    if (!term || typeof term.name !== "string" || !term.name.trim()
      || !isValidDate(term.startDate) || !isValidDate(term.endDate)
      || term.startDate > term.endDate
      || !term.instructionalBlock
      || !isValidDate(term.instructionalBlock.startDate)
      || !isValidDate(term.instructionalBlock.endDate)
      || term.instructionalBlock.startDate < term.startDate
      || term.instructionalBlock.endDate > term.endDate
      || term.instructionalBlock.startDate > term.instructionalBlock.endDate) {
      throw new ScheduleSyncConfigurationError("A School Year Calendar term has incomplete instructional dates.");
    }
    return term;
  }).sort((left, right) => left.startDate.localeCompare(right.startDate));
  for (let index = 1; index < terms.length; index += 1) {
    if (terms[index].startDate <= terms[index - 1].endDate) {
      throw new ScheduleSyncConfigurationError(
        `${terms[index - 1].name} and ${terms[index].name} overlap in the School Year Calendar.`,
      );
    }
  }
  return { terms, firstDay: calendar.firstDay, lastDay: calendar.lastDay };
}

function normalizeSubject(value) {
  return String(value || "")
    .toLocaleLowerCase()
    .replace(/\b(?:grade\s*)?\d+\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function matchesCurriculumSubject(scheduleSubject, curriculumSubject) {
  const scheduleName = normalizeSubject(scheduleSubject);
  const curriculumName = normalizeSubject(curriculumSubject);
  return scheduleName === curriculumName
    || (scheduleName === "epp" && curriculumName.startsWith("epp "));
}

function activityDates(activity) {
  if (Array.isArray(activity.dates)) {
    return activity.dates.map((date) => {
      if (!isValidDate(date)) {
        throw new ScheduleSyncConfigurationError("A School Year Calendar activity has an invalid date.");
      }
      return date;
    });
  }
  const start = activity.date;
  const end = activity.endDate || start;
  if (!isValidDate(start) || !isValidDate(end) || start > end) {
    throw new ScheduleSyncConfigurationError("A School Year Calendar activity has an invalid date range.");
  }
  const dates = [];
  for (let day = dateNumber(start); day <= dateNumber(end); day += DAY_MS) {
    dates.push(dateString(day));
  }
  return dates;
}

function gradeApplies(title, gradeLevel) {
  const gradeMatch = /\bgrade\s*(\d{1,2})\b/i.exec(title);
  return !gradeMatch || Number(gradeMatch[1]) === gradeLevel;
}

function classifyCalendarActivity(activity, gradeLevel) {
  const title = String(activity.title || "").trim();
  if (!gradeApplies(title, gradeLevel)) return null;
  const kind = String(activity.kind || "").toLocaleLowerCase();
  const explicitNonInstructional = activity.instructional === false
    || activity.isInstructional === false
    || activity.isNonInstructional === true
    || activity.noClass === true;
  if (kind === "instructional-block") return { title, blocks: false };
  if (kind === "term") return title ? { title, blocks: false } : null;
  if (explicitNonInstructional) return { title: title || "No classes", blocks: true };
  if (["examination", "training", "break", "suspension", "holiday", "no-class",
    "opening-block", "end-of-term-block"].includes(kind)) {
    return { title, blocks: true };
  }
  if (kind === "assessment") {
    const isTestingWindow = /testing\s+window|assessment\s+window/i.test(title)
      || Boolean(activity.endDate && activity.endDate !== activity.date);
    return title ? { title, blocks: !isTestingWindow } : null;
  }
  if (kind === "school-event") {
    const isRange = Boolean(activity.endDate && activity.endDate !== activity.date);
    return title ? { title, blocks: !isRange } : null;
  }
  if (/exam|summative\s+test|suspension|no[\s-]?class|inset|training|holiday|school\s+break/i.test(title)) {
    return { title, blocks: true };
  }
  return title ? { title, blocks: false } : null;
}

function classifyCalendarTask(task) {
  const text = `${task.title || ""} ${task.notes || ""}`.trim();
  if (!text) return null;
  const patterns = [
    [/no[\s-]?class|suspension|suspended/i, "No-class day"],
    [/holiday/i, "Holiday"],
    [/exam|summative\s+test|assessment/i, "Examination"],
    [/\binset\b|training/i, "INSET / training"],
    [/break/i, "Break"],
    [/school\s+(?:activity|event)|ceremony/i, "School activity"],
  ];
  const match = patterns.find(([pattern]) => pattern.test(text));
  return match ? { title: String(task.title || "").trim(), blocks: true, category: match[1] } : null;
}

function resolveDateEvents({ calendar, holidays, events, gradeLevel }) {
  if (!Array.isArray(holidays) || !Array.isArray(events)) {
    throw new ScheduleSyncConfigurationError("Calendar holidays or events are unavailable.");
  }
  const byDate = new Map();
  function add(date, event, category) {
    if (!byDate.has(date)) byDate.set(date, { titles: [], blockers: [] });
    const entry = byDate.get(date);
    const title = event.title || category;
    if (title && !entry.titles.includes(title)) entry.titles.push(title);
    if (event.blocks && title && !entry.blockers.includes(title)) entry.blockers.push(title);
  }
  calendar.activities.forEach((activity) => {
    if (!activity || typeof activity !== "object" || Array.isArray(activity)) {
      throw new ScheduleSyncConfigurationError("A School Year Calendar activity is invalid.");
    }
    const event = classifyCalendarActivity(activity, gradeLevel);
    if (!event) return;
    activityDates(activity).forEach((date) => add(date, event, "School activity"));
  });
  holidays.forEach((holiday) => {
    if (!holiday || typeof holiday !== "object" || Array.isArray(holiday)
      || !isValidDate(holiday.date)) {
      throw new ScheduleSyncConfigurationError("A calendar holiday has an invalid date.");
    }
    const event = {
      title: String(holiday.title || "Holiday").trim(),
      blocks: holiday.isNonWorking === true,
    };
    add(holiday.date, event, "Holiday");
  });
  events.forEach((task) => {
    if (!task || typeof task !== "object" || Array.isArray(task) || !isValidDate(task.date)) {
      throw new ScheduleSyncConfigurationError("A calendar event has an invalid date.");
    }
    const event = classifyCalendarTask(task);
    if (event) add(task.date, event, event.category);
  });
  return byDate;
}

function mondayOf(date) {
  const timestamp = dateNumber(date);
  const weekday = new Date(timestamp).getUTCDay();
  return timestamp - ((weekday + 6) % 7) * DAY_MS;
}

function normalizeGradeLevel(value) {
  const match = /^\s*(?:grade\s*)?(\d{1,2})\s*$/i.exec(String(value || ""));
  const gradeLevel = match ? Number(match[1]) : Number.NaN;
  return Number.isInteger(gradeLevel) && gradeLevel >= 1 && gradeLevel <= 12
    ? gradeLevel
    : null;
}

function normalizeSubjectSchedule(subjects) {
  if (!Array.isArray(subjects) || !subjects.length) {
    throw new ScheduleSyncConfigurationError("The Class Program has no subjects to synchronize.");
  }
  const scheduleBySubject = new Map();
  subjects.forEach((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ScheduleSyncConfigurationError("The Class Program has an invalid subject schedule.");
    }
    const subject = typeof entry.subject === "string" ? entry.subject.trim() : "";
    if (!subject || !Array.isArray(entry.days) || !entry.days.length
      || entry.days.some((day) => !Number.isInteger(day) || day < 0 || day > 4)) {
      throw new ScheduleSyncConfigurationError("The Class Program has an incomplete subject schedule.");
    }
    const key = normalizeSubject(subject);
    if (!scheduleBySubject.has(key)) {
      scheduleBySubject.set(key, { subject, days: new Set() });
    }
    entry.days.forEach((day) => scheduleBySubject.get(key).days.add(day));
  });
  return [...scheduleBySubject.values()].map((entry) => ({
    subject: entry.subject,
    days: [...entry.days].sort((left, right) => left - right),
  }));
}

function createTeacherScheduleSyncService({ curriculumService, calendar }) {
  if (!curriculumService || typeof curriculumService.listSubjects !== "function"
    || typeof curriculumService.getCurriculum !== "function") {
    throw new Error("A curriculum service is required for schedule synchronization.");
  }

  function getSchoolYearRange() {
    const range = calendarDateRange(calendar);
    return { firstDay: range.firstDay, lastDay: range.lastDay };
  }

  function getCompetencies({ date, gradeLevel: gradeInput, subject, week, term: termInput }) {
    const gradeLevel = normalizeGradeLevel(gradeInput);
    const weekText = String(week == null ? "" : week).trim();
    const weekNumber = /^\d{1,2}$/.test(weekText) ? Number(weekText) : Number.NaN;
    const hasTermFilter = termInput !== undefined && termInput !== null;
    const selectedTermName = typeof termInput === "string" ? termInput.trim() : "";
    if (!gradeLevel || typeof subject !== "string" || !subject.trim()
      || subject.trim().length > 120 || !Number.isInteger(weekNumber)
      || weekNumber < 1 || weekNumber > 52
      || (hasTermFilter && (!selectedTermName || selectedTermName.length > 80))) {
      return {
        status: "configuration-error",
        message: "Provide a valid grade level, subject, selected curriculum week, and term.",
        records: [],
      };
    }

    let calendarRange;
    try {
      calendarRange = calendarDateRange(calendar);
      dateNumber(date);
    } catch (error) {
      if (!(error instanceof ScheduleSyncConfigurationError)) throw error;
      return { status: "configuration-error", message: error.message, records: [] };
    }
    if (!hasTermFilter && (date < calendarRange.firstDay || date > calendarRange.lastDay)) {
      return {
        status: "empty",
        message: "The current date is outside the active school year.",
        records: [],
      };
    }
    const matchingTerms = hasTermFilter
      ? calendarRange.terms.filter((term) => term.name === selectedTermName)
      : calendarRange.terms.filter((term) => term.startDate <= date && date <= term.endDate);
    if (matchingTerms.length > 1) {
      return {
        status: "configuration-error",
        message: "Multiple terms contain the current date. Fix the School Year Calendar before loading competencies.",
        records: [],
      };
    }
    const term = matchingTerms[0];
    if (!term) {
      if (hasTermFilter) {
        return {
          status: "configuration-error",
          message: "Choose a term from the active School Year Calendar.",
          records: [],
        };
      }
      return {
        status: "empty",
        message: "The current date is not assigned to a school term.",
        records: [],
      };
    }

    const base = {
      school_year: calendar.schoolYear,
      term_or_quarter: term.name,
      grade_level: gradeLevel,
      week_number: weekNumber,
    };
    const curriculumSubjects = curriculumService.listSubjects()
      .filter((entry) => Number(entry.gradeLevel) === gradeLevel);
    const subjectMatches = curriculumSubjects.filter((entry) => (
      matchesCurriculumSubject(subject, entry.name)
    ));
    if (subjectMatches.length > 1) {
      return {
        ...base,
        status: "conflict",
        message: `${subject} matches multiple Grade ${gradeLevel} curriculum subjects.`,
        records: [],
      };
    }
    if (!subjectMatches.length) {
      return {
        ...base,
        status: "empty",
        message: `No Grade ${gradeLevel} curriculum subject matches ${subject}.`,
        records: [],
      };
    }

    const curriculumSubject = subjectMatches[0];
    const curriculumRecords = curriculumService.getCurriculum(
      String(curriculumSubject.id),
      String(calendarRange.terms.indexOf(term) + 1),
      String(weekNumber),
    );
    const records = curriculumRecords.map((record) => ({
      id: record.id,
      subject_id: record.subjectId,
      subject: record.subjectName,
      term: record.termName,
      week_number: weekNumber,
      lesson_title: record.subdomain || record.suggestedActivities || "",
      topic: record.subdomain || record.suggestedActivities || "",
      learning_competency: record.learningCompetency,
    }));
    return {
      ...base,
      subject: curriculumSubject.name,
      status: records.length ? "ready" : "empty",
      message: records.length
        ? `Loaded ${records.length} ${records.length === 1 ? "competency" : "competencies"} for ${curriculumSubject.name}, Week ${weekNumber}.`
        : `No curriculum competencies found for ${curriculumSubject.name}, Week ${weekNumber}.`,
      records,
    };
  }

  function synchronize({ date, gradeLevel: gradeInput, subjects, holidays = [], events = [] }) {
    const gradeLevel = normalizeGradeLevel(gradeInput);
    if (!gradeLevel) {
      return {
        status: "configuration-error",
        message: "Set a valid grade level in Teacher Profile before synchronizing lessons.",
        items: [],
        conflicts: [],
      };
    }
    let calendarRange;
    let schedule;
    let dateTimestamp;
    let dateEvents;
    try {
      calendarRange = calendarDateRange(calendar);
      dateTimestamp = dateNumber(date);
      schedule = normalizeSubjectSchedule(subjects);
      dateEvents = resolveDateEvents({ calendar, holidays, events, gradeLevel });
    } catch (error) {
      if (!(error instanceof ScheduleSyncConfigurationError)) throw error;
      return {
        status: "configuration-error",
        message: error.message,
        items: [],
        conflicts: [],
      };
    }

    const base = {
      date,
      school_year: calendar.schoolYear,
      grade_level: gradeLevel,
      items: [],
      conflicts: [],
      skipped_subjects: [],
    };
    if (date < calendarRange.firstDay || date > calendarRange.lastDay) {
      return { ...base, status: "empty", term_or_quarter: null, week_number: null,
        message: "The selected date is outside the active school year." };
    }
    const matchingTerms = calendarRange.terms.filter(
      (term) => term.startDate <= date && date <= term.endDate,
    );
    if (matchingTerms.length > 1) {
      return { ...base, status: "configuration-error", term_or_quarter: null, week_number: null,
        message: "Multiple terms contain the selected date. Fix the School Year Calendar before assigning lessons." };
    }
    const term = matchingTerms[0];
    if (!term) {
      return { ...base, status: "empty", term_or_quarter: null, week_number: null,
        message: "The selected date is not assigned to a school term." };
    }
    const termNumber = calendarRange.terms.indexOf(term) + 1;
    const instructionalStart = term.instructionalBlock.startDate;
    const instructionalEnd = term.instructionalBlock.endDate;
    const instructionalStartMonday = mondayOf(instructionalStart);
    const weekNumber = date >= instructionalStart && date <= instructionalEnd
      ? Math.floor((mondayOf(date) - instructionalStartMonday) / WEEK_MS) + 1
      : null;
    const context = {
      ...base,
      term_or_quarter: term.name,
      week_number: weekNumber,
    };
    if (!weekNumber) {
      return { ...context, status: "empty",
        message: `${term.name} is outside its instructional block on this date.` };
    }

    const calendarEnd = dateNumber(instructionalEnd);
    const weekStart = mondayOf(date);
    const sourceSlots = new Map();
    schedule.forEach((entry) => {
      const dates = entry.days.map((day) => dateString(weekStart + day * DAY_MS))
        .filter((slotDate) => slotDate >= instructionalStart && slotDate <= instructionalEnd);
      sourceSlots.set(normalizeSubject(entry.subject), { ...entry, dates });
    });
    const curriculumSubjects = curriculumService.listSubjects()
      .filter((subject) => Number(subject.gradeLevel) === gradeLevel);
    const occupiedDates = new Set();
    const assignedRecordIds = new Set();

    for (const entry of schedule) {
      const subjectMatches = curriculumSubjects.filter((subject) => (
        matchesCurriculumSubject(entry.subject, subject.name)
      ));
      if (subjectMatches.length > 1) {
        base.conflicts.push(
          `${entry.subject} matches multiple Grade ${gradeLevel} curriculum subjects.`,
        );
        continue;
      }
      if (!subjectMatches.length) {
        base.skipped_subjects.push(entry.subject);
        continue;
      }

      const records = curriculumService.getCurriculum(
        String(subjectMatches[0].id),
        String(termNumber),
        String(weekNumber),
      );
      const subjectKey = normalizeSubject(entry.subject);
      const slots = sourceSlots.get(subjectKey).dates;
      if (!slots.length && records.length) {
        base.conflicts.push(`${entry.subject} has curriculum lessons but no scheduled instructional day this week.`);
        continue;
      }
      const uniqueRecords = records.filter((record) => {
        if (assignedRecordIds.has(record.id)) return false;
        assignedRecordIds.add(record.id);
        return true;
      });
      let nextSearchTimestamp = null;
      uniqueRecords.forEach((record, index) => {
        const originalTimestamp = index < slots.length
          ? dateNumber(slots[index])
          : nextScheduledSubjectDate(
            nextSearchTimestamp === null ? weekStart + 7 * DAY_MS : nextSearchTimestamp,
            entry.days,
            instructionalEnd,
          );
        if (!originalTimestamp) {
          base.conflicts.push(`${entry.subject} has more lessons than available instructional dates in ${term.name}.`);
          return;
        }
        const originalDate = dateString(originalTimestamp);
        let assignedDate = originalDate;
        let assignedTimestamp = originalTimestamp;
        while (assignedTimestamp <= calendarEnd) {
          const dateEvent = dateEvents.get(assignedDate);
          const key = `${subjectKey}:${assignedDate}`;
          if (!dateEvent?.blockers.length && !occupiedDates.has(key)) break;
          assignedTimestamp = nextScheduledSubjectDate(
            assignedTimestamp + DAY_MS,
            entry.days,
            instructionalEnd,
          );
          if (!assignedTimestamp) break;
          assignedDate = dateString(assignedTimestamp);
        }
        if (!assignedTimestamp || assignedTimestamp > calendarEnd) {
          base.conflicts.push(`${entry.subject} could not be rescheduled before ${term.name} ends.`);
          return;
        }
        occupiedDates.add(`${subjectKey}:${assignedDate}`);
        nextSearchTimestamp = assignedTimestamp + DAY_MS;
        const rescheduled = assignedDate !== originalDate;
        const calendarEvents = [
          ...(rescheduled ? (dateEvents.get(originalDate)?.blockers || []) : []),
          ...(dateEvents.get(assignedDate)?.titles || []),
        ];
        base.items.push({
          date: assignedDate,
          school_year: calendar.schoolYear,
          term_or_quarter: term.name,
          week_number: weekNumber,
          grade_level: gradeLevel,
          subject: subjectMatches[0].name,
          lesson_title: record.subdomain || record.suggestedActivities || `Lesson ${index + 1}`,
          learning_competency: record.learningCompetency,
          calendar_event: [...new Set(calendarEvents)].join("; "),
          instructional_status: rescheduled ? "rescheduled" : "instructional",
          rescheduled_from: rescheduled ? originalDate : null,
        });
      });
    }

    base.items.sort((left, right) => (
      left.date.localeCompare(right.date)
      || left.subject.localeCompare(right.subject)
      || left.lesson_title.localeCompare(right.lesson_title)
    ));
    return {
      ...context,
      status: base.conflicts.length ? "conflict" : base.items.length ? "ready" : "empty",
      message: base.conflicts.length
        ? "Some lessons need attention before synchronization can be completed."
        : base.items.length
          ? `${base.items.length} lesson${base.items.length === 1 ? "" : "s"} synchronized.`
          : `No curriculum lessons found for ${term.name}, Week ${weekNumber}.`,
      items: base.items,
      conflicts: base.conflicts,
      skipped_subjects: base.skipped_subjects,
    };
  }

  return { getCompetencies, getSchoolYearRange, synchronize };
}

function nextScheduledSubjectDate(fromTimestamp, days, instructionalEnd) {
  const endTimestamp = dateNumber(instructionalEnd);
  const limit = Math.min(endTimestamp, fromTimestamp + WEEK_MS * 52);
  for (let day = fromTimestamp; day <= limit; day += DAY_MS) {
    const weekday = (new Date(day).getUTCDay() + 6) % 7;
    if (weekday < 5 && days.includes(weekday)) return day;
  }
  return null;
}

module.exports = {
  createTeacherScheduleSyncService,
  ScheduleSyncConfigurationError,
};
