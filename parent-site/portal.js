"use strict";

(function () {
  const element = (id) => document.getElementById(id);
  const config = window.PARENT_PORTAL_CONFIG;
  const notice = element("notice");
  const form = element("signInForm");
  const signIn = element("signIn");
  const signOut = element("signOut");
  let token = null;
  let expiresAt = 0;
  let expiryTimer = null;
  let endpoint;

  try {
    const url = new URL(config.projectUrl);
    if (config.enabled !== true || url.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/i.test(url.hostname)
      || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash
      || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(config.publishableKey)
      || config.publishableKey.length > 200) {
      throw new Error("Invalid configuration");
    }
    endpoint = `${url.origin}/functions/v1/parent-portal`;
  } catch {
    signIn.disabled = true;
    notice.textContent = "The Parent Portal is not configured yet. Please contact your child's teacher.";
    return;
  }

  function node(tag, text, className) {
    const result = document.createElement(tag);
    if (text !== undefined) result.textContent = String(text);
    if (className) result.className = className;
    return result;
  }

  function cell(row, tag, value) {
    const item = node(tag, value);
    if (tag === "th") item.scope = "col";
    row.append(item);
  }

  async function request(path, method, body, sessionToken) {
    const headers = { apikey: config.publishableKey };
    if (body) headers["Content-Type"] = "application/json";
    if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
    let response;
    try {
      response = await fetch(`${endpoint}/${path}`, {
        method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
        credentials: "omit", cache: "no-store", redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new Error("Cannot reach the Parent Portal. Please try again.");
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("The Parent Portal returned an invalid response.");
    }
    if (!response.ok) {
      const error = new Error(typeof data?.error === "string" ? data.error : "The request could not be completed.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function render(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.learners) || snapshot.learners.length !== 1
      || !Array.isArray(snapshot.gradeTerms) || !Array.isArray(snapshot.gradeSubjects)
      || !Array.isArray(snapshot.readingPeriods) || !Array.isArray(snapshot.readingLanguages)) {
      throw new Error("The shared student records could not be displayed.");
    }
    const learner = snapshot.learners[0];
    if (!learner || !Array.isArray(learner.profile) || !learner.grades
      || !learner.reading || !Array.isArray(learner.attendance)) {
      throw new Error("The shared student records could not be displayed.");
    }
    element("dashboardTitle").textContent = learner.name || "Student overview";
    element("classDetails").textContent = [snapshot.grade, snapshot.classroomNumber, snapshot.teacherName]
      .filter(Boolean).join(" · ");

    const profile = element("profile");
    profile.replaceChildren();
    learner.profile.forEach((field) => {
      const item = node("div");
      item.append(node("dt", field.label), node("dd", field.value || "—"));
      profile.append(item);
    });

    const table = element("gradesTable");
    table.replaceChildren();
    const head = node("thead");
    const header = node("tr");
    cell(header, "th", "Subject");
    snapshot.gradeTerms.forEach((term) => cell(header, "th", term));
    head.append(header);
    const body = node("tbody");
    snapshot.gradeSubjects.forEach((subject) => {
      const row = node("tr");
      const title = node("th", subject.label);
      title.scope = "row";
      row.append(title);
      snapshot.gradeTerms.forEach((term) => {
        const value = learner.grades[term]?.[subject.key];
        cell(row, "td", typeof value === "number" && Number.isFinite(value) ? value : "—");
      });
      body.append(row);
    });
    table.append(head, body);

    const reading = element("readingCards");
    reading.replaceChildren();
    const periodNames = { BOSY: "Beginning of school year", MOSY: "Middle of school year", EOSY: "End of school year" };
    snapshot.readingPeriods.forEach((period) => {
      const card = node("article", undefined, "reading-card");
      card.append(node("h3", periodNames[period] || period));
      snapshot.readingLanguages.forEach((language) => {
        const result = learner.reading[period]?.[language] || {};
        const line = node("p", undefined, "reading-line");
        line.append(node("span", language), node("strong", result.level || "Not assessed"));
        card.append(line);
        if (result.assessedDate) card.append(node("small", `Assessed ${result.assessedDate}`));
      });
      reading.append(card);
    });

    const philIri = element("philIri");
    philIri.replaceChildren();
    snapshot.readingPeriods.forEach((period) => {
      ["Pretest", "Posttest"].forEach((type) => {
        snapshot.readingLanguages.forEach((language) => {
          const result = learner.philIri?.[period]?.[type]?.[language];
          if (!result) return;
          const item = node("article", undefined, "philiri-item");
          item.append(node("h3", `PHIL-IRI · ${period} ${type} · ${language}`));
          item.append(node("p", result.readingLevel || "Level not recorded"));
          if (result.assessedDate) item.append(node("p", `Assessed ${result.assessedDate}`));
          philIri.append(item);
        });
      });
    });

    const attendance = element("attendanceTable");
    attendance.replaceChildren();
    element("attendanceEmpty").hidden = learner.attendance.length !== 0;
    attendance.hidden = learner.attendance.length === 0;
    if (learner.attendance.length) {
      const attendanceHead = node("thead");
      const row = node("tr");
      ["Date", "Status", "Reason"].forEach((label) => cell(row, "th", label));
      attendanceHead.append(row);
      const attendanceBody = node("tbody");
      learner.attendance.forEach((record) => {
        const entry = node("tr");
        cell(entry, "td", record.date || "—");
        cell(entry, "td", record.status || "—");
        cell(entry, "td", record.reason || "—");
        attendanceBody.append(entry);
      });
      attendance.append(attendanceHead, attendanceBody);
    }
  }

  function clearDashboard() {
    token = null;
    expiresAt = 0;
    if (expiryTimer !== null) window.clearTimeout(expiryTimer);
    expiryTimer = null;
    element("dashboard").hidden = true;
    signOut.hidden = true;
    element("signInView").hidden = false;
    ["dashboardTitle", "classDetails", "profile", "gradesTable", "readingCards", "philIri", "attendanceTable"]
      .forEach((id) => element(id).replaceChildren());
  }

  function expireSession() {
    if (!token) return;
    if (Date.now() < expiresAt) {
      if (expiryTimer !== null) window.clearTimeout(expiryTimer);
      expiryTimer = window.setTimeout(expireSession, expiresAt - Date.now());
      return;
    }
    clearDashboard();
    element("lrn").value = "";
    element("classCode").value = "";
    notice.textContent = "Your session has expired. Sign in again.";
  }

  document.addEventListener("visibilitychange", expireSession);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    signIn.disabled = true;
    notice.textContent = "";
    const credentials = {
      lrn: element("lrn").value.trim(),
      classCode: element("classCode").value.trim(),
      password: element("password").value,
    };
    element("password").value = "";
    let newToken;
    const deadline = Date.now() + 3600000;
    try {
      const result = await request("login", "POST", credentials);
      if (typeof result?.token !== "string" || !result.token || result.token.length > 8192) {
        throw new Error("The Parent Portal returned an invalid session.");
      }
      newToken = result.token;
      render(await request("session", "GET", null, newToken));
      token = newToken;
      expiresAt = deadline;
      element("signInView").hidden = true;
      element("dashboard").hidden = false;
      signOut.hidden = false;
      expiryTimer = window.setTimeout(expireSession, Math.max(0, expiresAt - Date.now()));
    } catch (error) {
      clearDashboard();
      let message = error.message || "Sign-in failed. Please try again.";
      if (newToken) {
        try {
          await request("logout", "POST", null, newToken);
        } catch {
          message += " The temporary session could not be ended and will expire automatically.";
        }
      }
      notice.textContent = message;
    } finally {
      credentials.password = "";
      signIn.disabled = false;
    }
  });

  signOut.addEventListener("click", async () => {
    const previousToken = token;
    signOut.disabled = true;
    signIn.disabled = true;
    clearDashboard();
    element("lrn").value = "";
    element("classCode").value = "";
    notice.textContent = "";
    try {
      await request("logout", "POST", null, previousToken);
    } catch {
      notice.textContent = "Sign-out could not be confirmed. The session will expire automatically.";
    } finally {
      signOut.disabled = false;
      signIn.disabled = false;
    }
  });
})();
