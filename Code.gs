/**
 * QR 시험지 배포 & 자동 채점 (100% 웹 버전용 Google Apps Script 백엔드)
 *
 * [설치/업데이트 방법]
 * 1. Google 스프레드시트 -> [확장 프로그램] -> [Apps Script]
 * 2. 기존 코드를 모두 지우고 이 코드 전체를 붙여넣은 뒤 저장(Ctrl+S)
 * 3. [배포] -> [새 배포] (또는 기존 배포 유지 시 [배포 관리] -> [새 버전])
 *    - 유형: 웹 앱 / 실행: 나 / 액세스 권한: 모든 사용자
 */

var CHUNK_SIZE = 40000;

function buildSafeExam_(exam) {
  var safeQuestions = (exam.questions || []).map(function (q) {
    var imageMode = q.content_mode === "image" && Array.isArray(q.images) && q.images.length > 0;
    return {
      num: q.num,
      type: q.type,
      multi: Boolean(q.multi),
      content_mode: imageMode ? "image" : "text",
      source_label: imageMode ? String(q.source_label || q.num) : "",
      prompt: imageMode ? "" : (q.prompt || ""),
      passage: imageMode ? "" : (q.passage || ""),
      choices: q.choices || [],
      choice_labels: Array.isArray(q.choice_labels) ? q.choice_labels.slice(0, (q.choices || []).length).map(String) : [],
      images: q.images || [],
      matching_layout: cleanMatchingLayout_(q.matching_layout),
      response_items: (Array.isArray(q.response_items) ? q.response_items : []).map(function (item) {
        return { label: String(item.label || "답"), text: String(item.text || ""), type: ["choice","short","sentence","ox"].indexOf(item.type)>=0?item.type:"", choices: Array.isArray(item.choices) ? item.choices.map(String) : [],choice_labels:Array.isArray(item.choice_labels)?item.choice_labels.map(String):[] };
      }),
      partial_credit: Boolean(q.partial_credit),
      points: q.points || 1
    };
  });
  var scoreMode = exam.score_mode || (exam.show_score_to_student === false ? "none" : "full");
  return {
    id: exam.id,
    question_schema: 8,
    title: exam.title,
    owner_name: exam.owner_name || "",
    mode: exam.mode || "cards",
    header_logo: exam.header_logo || "",
    page_images: exam.page_images || [],
    questions: safeQuestions,
    show_score_to_student: scoreMode !== "none",
    score_mode: scoreMode,
    time_limit_min: Math.max(0, Number(exam.time_limit_min || 0)),
    max_away_count: Math.max(0, Number(exam.max_away_count || 0)),
    is_open: exam.is_open !== false
  };
}

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) ? e.parameter.action : "";
    if (action === "ping") {
      return jsonOut({ ok: true, question_schema: 8, message: "웹 버전 Apps Script 연결 성공" });
    }
    if (action === "get_exam") {
      var examId = (e.parameter.id || "").trim();
      var exam = loadExamById_(examId);
      if (!exam) {
        return jsonOut({ ok: false, error: "시험지를 찾을 수 없습니다." });
      }
      var pinStr = String(exam.entry_pin || "").trim();
      if (pinStr) {
        return jsonOut({
          ok: true,
          requires_pin: true,
          exam: {
            id: exam.id,
            title: exam.title,
            owner_name: exam.owner_name || "",
            header_logo: exam.header_logo || "",
            time_limit_min: Math.max(0, Number(exam.time_limit_min || 0)),
            max_away_count: Math.max(0, Number(exam.max_away_count || 0)),
            is_open: exam.is_open !== false
          }
        });
      }
      return jsonOut({
        ok: true,
        requires_pin: false,
        exam: buildSafeExam_(exam)
      });
    }
    return jsonOut({ ok: true, service: "QR Exam Pure Web Backend" });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

function acquireScriptLock_(waitMs) {
  var lock = LockService.getScriptLock();
  if (typeof lock.tryLock === "function") {
    return lock.tryLock(waitMs) ? lock : null;
  }
  lock.waitLock(waitMs);
  return lock;
}

function doPost(e) {
  var lock = null;
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    var payload = JSON.parse(raw);
    var action = payload.action || "";
    if (action === "capabilities") return jsonOut({ ok: true, question_schema: 8 });

    // --- 교사 인증 ---
    if (action === "register") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      return handleRegister_(payload);
    }
    if (action === "login") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      return handleLogin_(payload);
    }
    if (action === "logout") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      deleteSession_(payload.token || "");
      return jsonOut({ ok: true });
    }
    if (action === "me") {
      var me = requireUser_(payload.token || "");
      if (!me) return jsonOut({ ok: false, error: "로그인이 필요합니다.", auth_error: true });
      return jsonOut({ ok: true, user: me });
    }

    // --- 학생 공개 입장코드 검증 & 제출 (로그인 불필요) ---
    if (action === "verify_pin") {
      var vId = (payload.exam_id || "").trim();
      var vExam = loadExamById_(vId);
      if (!vExam) return jsonOut({ ok: false, error: "시험지를 찾을 수 없습니다." });
      if (vExam.is_open === false) return jsonOut({ ok: false, error: "응시가 마감된 시험지입니다." });
      var expectedPin = String(vExam.entry_pin || "").trim();
      var givenPin = String(payload.pin || "").trim();
      if (expectedPin && givenPin !== expectedPin) {
        return jsonOut({ ok: false, error: "입장 코드가 올바르지 않습니다." });
      }
      return jsonOut({ ok: true, exam: buildSafeExam_(vExam) });
    }

    if (action === "submit") {
      var examId = (payload.exam_id || "").trim();
      var examObj = loadExamById_(examId);
      if (!examObj) return jsonOut({ ok: false, error: "시험지를 찾을 수 없습니다." });
      if (examObj.is_open === false) return jsonOut({ ok: false, error: "응시가 마감된 시험지입니다." });

      var reqPin = String(examObj.entry_pin || "").trim();
      if (reqPin && String(payload.pin || "").trim() !== reqPin) {
        return jsonOut({ ok: false, error: "입장 코드가 올바르지 않습니다." });
      }

      var sGrade = String(payload.grade || "").trim();
      var sClass = String(payload.class_num || "").trim();
      var sNum = String(payload.student_num || "").trim();
      var isAutoSub = Boolean(payload.auto_submit);
      if (!isAutoSub && (!sGrade || !sClass || !sNum)) {
        return jsonOut({ ok: false, error: "학년, 반, 번호를 모두 입력해 주세요." });
      }

      var gradeRes = gradeSubmission_(examObj, payload.answers || {});
      var submittedAt = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

      lock = acquireScriptLock_(25000);
      if (!lock) {
        return jsonOut({ ok: false, retryable: true, error: "제출 요청이 몰려 잠시 대기 중입니다. 다시 시도해 주세요." });
      }
      var resSheet = findResultSheetByExamId_(examId);
      if (!isAutoSub || (sGrade && sClass && sNum && sGrade !== "미입력" && sClass !== "미입력" && sNum !== "미입력")) {
        if (hasDuplicateSubmission_(examId, sGrade, sClass, sNum, resSheet)) {
          return jsonOut({ ok: false, error: "이미 답안을 제출한 학년·반·번호입니다. (오입력 시 선생님께 삭제를 요청하세요.)" });
        }
      }
      appendResultRow_(examObj, payload, gradeRes, submittedAt, resSheet);

      var scoreMode = examObj.score_mode || (examObj.show_score_to_student === false ? "none" : "full");
      var resp = {
        ok: true,
        submitted_at: submittedAt,
        show_score: scoreMode !== "none",
        score_mode: scoreMode
      };
      resp.pending_count = gradeRes.pending_count || 0;
      if (scoreMode !== "none") {
        resp.total_earned = gradeRes.total_earned;
        resp.total_possible = gradeRes.total_possible;
        if (scoreMode === "full") {
          resp.details = gradeRes.details.map(function (d) {
            if (!d.pending) return d;
            return { num: d.num, picked: d.picked, points: d.points, earned: null, is_correct: null, pending: true };
          });
        }
      }
      return jsonOut(resp);
    }

    // --- 교사 전용 기능 (토큰 필수 & 본인 시험지만 접근) ---
    var user = requireUser_(payload.token || "");
    if (!user) {
      return jsonOut({ ok: false, error: "세션이 만료되었거나 로그인이 필요합니다.", auth_error: true });
    }

    if (action === "list_exams") {
      return jsonOut({ ok: true, exams: listExamsForUser_(user.username) });
    }

    if (action === "get_exam_full") {
      var full = loadExamById_(String(payload.id || "").trim());
      if (!full || full.owner_username !== user.username) {
        return jsonOut({ ok: false, error: "시험지를 찾을 수 없거나 권한이 없습니다." });
      }
      return jsonOut({ ok: true, exam: full });
    }

    if (action === "save_exam") {
      var exam = payload.exam;
      if (!exam || !exam.id) return jsonOut({ ok: false, error: "시험지 데이터가 올바르지 않습니다." });
      var schemaError = validateQuestionTypes_(exam);
      if (schemaError) return jsonOut({ ok: false, error: schemaError });
      exam.owner_username = user.username;
      exam.owner_name = user.display_name;
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      var saveErr = saveExamToSheet_(exam, user.username);
      if (saveErr) return jsonOut({ ok: false, error: saveErr });
      return jsonOut({ ok: true, exam_id: exam.id });
    }

    if (action === "toggle_exam") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      var tExam = loadExamById_(String(payload.id || "").trim());
      if (!tExam || tExam.owner_username !== user.username) {
        return jsonOut({ ok: false, error: "권한이 없거나 시험지를 찾을 수 없습니다." });
      }
      tExam.is_open = Boolean(payload.is_open);
      saveExamToSheet_(tExam);
      return jsonOut({ ok: true, is_open: tExam.is_open });
    }

    if (action === "delete_exam") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      var dExam = loadExamById_(String(payload.id || "").trim());
      if (!dExam || dExam.owner_username !== user.username) {
        return jsonOut({ ok: false, error: "권한이 없거나 시험지를 찾을 수 없습니다." });
      }
      deleteExamRow_(dExam.id);
      return jsonOut({ ok: true });
    }

    if (action === "review_score") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      var reviewExam = loadExamById_(String(payload.id || "").trim());
      if (!reviewExam || reviewExam.owner_username !== user.username) return jsonOut({ ok: false, error: "검토 권한이 없습니다." });
      return jsonOut(confirmSentenceScore_(reviewExam, payload));
    }
    if (action === "get_results") {
      var rExam = loadExamById_(String(payload.id || "").trim());
      if (!rExam || rExam.owner_username !== user.username) {
        return jsonOut({ ok: false, error: "권한이 없거나 시험지를 찾을 수 없습니다." });
      }
      var rSheet = findResultSheetByExamId_(rExam.id);
      if (!rSheet || rSheet.getLastRow() <= 1) {
        return jsonOut({ ok: true, headers: [], rows: [], sheet_name: rSheet ? rSheet.getName() : "" });
      }
      var vals = rSheet.getDataRange().getValues();
      var tz = Session.getScriptTimeZone();
      var formattedRows = vals.slice(1).map(function (row) {
        return row.map(function (cell) {
          return (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd HH:mm:ss") : cell;
        });
      });
      var visibleColumns = vals[0].map(function (h, i) { return String(h).charAt(0) === "_" ? -1 : i; }).filter(function (i) { return i >= 0; });
      return jsonOut({ ok: true, headers: visibleColumns.map(function (i) { return vals[0][i]; }),
        rows: formattedRows.map(function (row) { return visibleColumns.map(function (i) { return row[i]; }); }),
        reviews: sentenceReviews_(vals), sheet_name: rSheet.getName() });
    }

    return jsonOut({ ok: false, error: "지원하지 않는 요청입니다: " + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    if (lock) {
      try { lock.releaseLock(); } catch (ignore) {}
    }
  }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet_(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  return sh;
}

function sha256Hex_(text) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return raw.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? "0" + v : v;
  }).join("");
}

function handleRegister_(payload) {
  var username = String(payload.username || "").trim().toLowerCase();
  var displayName = String(payload.display_name || "").trim() || username;
  var password = String(payload.password || "");
  if (username.length < 3 || !/^[a-z0-9_.-]+$/.test(username)) {
    return jsonOut({ ok: false, error: "아이디는 영문 소문자·숫자·(_, ., -) 3자 이상이어야 합니다." });
  }
  if (password.length < 4) {
    return jsonOut({ ok: false, error: "비밀번호는 4자 이상이어야 합니다." });
  }

  var sh = getOrCreateSheet_("Users");
  if (sh.getLastRow() === 0) {
    sh.appendRow(["username", "display_name", "password_hash", "created_at"]);
  }
  var data = sh.getDataRange().getValues();
  for (var r = 1; r < data.length; r++) {
    if (String(data[r][0]).toLowerCase() === username) {
      return jsonOut({ ok: false, error: "이미 사용 중인 아이디입니다." });
    }
  }

  var salt = Utilities.getUuid().replace(/-/g, "").substring(0, 16);
  var pwHash = salt + "$" + sha256Hex_(salt + ":" + password);
  var now = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
  sh.appendRow([username, displayName, pwHash, now]);

  var token = createSession_(username, displayName);
  return jsonOut({ ok: true, token: token, user: { username: username, display_name: displayName } });
}

function handleLogin_(payload) {
  var username = String(payload.username || "").trim().toLowerCase();
  var password = String(payload.password || "");
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Users");
  if (!sh) return jsonOut({ ok: false, error: "아이디 또는 비밀번호가 올바르지 않습니다." });

  var data = sh.getDataRange().getValues();
  for (var r = 1; r < data.length; r++) {
    if (String(data[r][0]).toLowerCase() === username) {
      var stored = String(data[r][2] || "");
      var parts = stored.split("$");
      if (parts.length === 2 && sha256Hex_(parts[0] + ":" + password) === parts[1]) {
        var displayName = String(data[r][1] || username);
        var token = createSession_(username, displayName);
        return jsonOut({ ok: true, token: token, user: { username: username, display_name: displayName } });
      }
      break;
    }
  }
  return jsonOut({ ok: false, error: "아이디 또는 비밀번호가 올바르지 않습니다." });
}

function createSession_(username, displayName) {
  var sh = getOrCreateSheet_("Sessions");
  if (sh.getLastRow() === 0) {
    sh.appendRow(["token", "username", "display_name", "expires_ms"]);
  }
  var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
  var expiresMs = Date.now() + 7 * 24 * 60 * 60 * 1000;
  sh.appendRow([token, username, displayName, expiresMs]);
  return token;
}

function requireUser_(token) {
  if (!token) return null;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Sessions");
  if (!sh) return null;
  var data = sh.getDataRange().getValues();
  var nowMs = Date.now();
  for (var r = 1; r < data.length; r++) {
    if (String(data[r][0]) === String(token)) {
      var exp = Number(data[r][3] || 0);
      if (exp < nowMs) {
        sh.deleteRow(r + 1);
        return null;
      }
      return { username: String(data[r][1]), display_name: String(data[r][2]) };
    }
  }
  return null;
}

function deleteSession_(token) {
  if (!token) return;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Sessions");
  if (!sh) return;
  var data = sh.getDataRange().getValues();
  for (var r = 1; r < data.length; r++) {
    if (String(data[r][0]) === String(token)) {
      sh.deleteRow(r + 1);
      return;
    }
  }
}

function findResultSheetByExamId_(examId) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  var suffix = "_" + examId;
  for (var i = 0; i < sheets.length; i++) {
    var name = sheets[i].getName();
    if (name.indexOf("결과_") === 0 && name.slice(-suffix.length) === suffix) {
      return sheets[i];
    }
  }
  return null;
}

function findJsonStartCol_(row) {
  for (var c = 1; c < row.length; c++) {
    var s = String(row[c] || "").trim();
    if (s.charAt(0) === "{") return c;
  }
  return -1;
}

var EXAM_CACHE_CHUNK_SIZE = 80000;
var EXAM_CACHE_TTL_SEC = 600;
var EXAM_CACHE_MAX_CHUNKS = 20;

function scriptCache_() {
  try {
    if (typeof CacheService !== "undefined" && CacheService && typeof CacheService.getScriptCache === "function") {
      return CacheService.getScriptCache();
    }
  } catch (ignore) {}
  return null;
}

function examCacheKey_(examId, suffix) {
  return "exam_v1_" + String(examId || "") + "_" + suffix;
}

function readExamCache_(examId) {
  var cache = scriptCache_();
  if (!cache || !examId) return null;
  try {
    var countStr = cache.get(examCacheKey_(examId, "meta"));
    var count = Number(countStr || 0);
    if (!count || count < 1 || count > EXAM_CACHE_MAX_CHUNKS) return null;
    var keys = [];
    for (var i = 0; i < count; i++) keys.push(examCacheKey_(examId, "c" + i));
    var values = cache.getAll(keys);
    var raw = "";
    for (var j = 0; j < keys.length; j++) {
      if (values[keys[j]] == null) return null;
      raw += values[keys[j]];
    }
    return JSON.parse(raw);
  } catch (ignore) {
    return null;
  }
}

function writeExamCache_(examId, jsonStr) {
  var cache = scriptCache_();
  if (!cache || !examId || !jsonStr) return;
  try {
    if (jsonStr.length > EXAM_CACHE_CHUNK_SIZE * EXAM_CACHE_MAX_CHUNKS) return;
    var map = {};
    var count = 0;
    for (var i = 0; i < jsonStr.length; i += EXAM_CACHE_CHUNK_SIZE) {
      map[examCacheKey_(examId, "c" + count)] = jsonStr.substring(i, i + EXAM_CACHE_CHUNK_SIZE);
      count++;
    }
    map[examCacheKey_(examId, "meta")] = String(count);
    cache.putAll(map, EXAM_CACHE_TTL_SEC);
  } catch (ignore) {}
}

function invalidateExamCache_(examId) {
  var cache = scriptCache_();
  if (!cache || !examId) return;
  try {
    var metaKey = examCacheKey_(examId, "meta");
    var count = Math.min(EXAM_CACHE_MAX_CHUNKS, Math.max(0, Number(cache.get(metaKey) || 0)));
    var keys = [metaKey];
    for (var i = 0; i < count; i++) keys.push(examCacheKey_(examId, "c" + i));
    cache.removeAll(keys);
  } catch (ignore) {}
}

function saveExamToSheet_(exam, expectedOwner) {
  var sh = getOrCreateSheet_("Exams");
  var headers = ["exam_id", "owner_username", "owner_name", "title", "updated_at", "chunk_1"];
  var lastRow = sh.getLastRow();
  if (lastRow === 0) {
    sh.appendRow(headers);
    lastRow = 1;
  } else if (String(sh.getRange(1, 2).getValue()) !== "owner_username") {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  }

  var targetRow = -1;
  if (lastRow > 1) {
    var idCol = sh.getRange(2, 1, lastRow - 1, 2).getValues();
    for (var r = 0; r < idCol.length; r++) {
      if (String(idCol[r][0]) === String(exam.id)) {
        targetRow = r + 2;
        if (expectedOwner) {
          var existingOwner = String(idCol[r][1] || "");
          if (existingOwner && existingOwner !== expectedOwner) {
            var fullExisting = loadExamById_(exam.id);
            if (fullExisting && fullExisting.owner_username && fullExisting.owner_username !== expectedOwner) {
              return "다른 사용자의 시험지는 수정할 수 없습니다.";
            }
          }
        }
        break;
      }
    }
  }

  var jsonStr = JSON.stringify(exam);
  var chunks = [];
  for (var i = 0; i < jsonStr.length; i += CHUNK_SIZE) {
    chunks.push(jsonStr.substring(i, i + CHUNK_SIZE));
  }
  var now = "'" + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
  var rowValues = [
    exam.id,
    exam.owner_username || "",
    exam.owner_name || "",
    exam.title || "",
    now
  ].concat(chunks);

  if (targetRow === -1) {
    targetRow = lastRow + 1;
  } else {
    var maxCols = sh.getLastColumn();
    if (maxCols > rowValues.length) {
      for (var k = rowValues.length; k < maxCols; k++) rowValues.push("");
    }
  }
  sh.getRange(targetRow, 1, 1, rowValues.length).setValues([rowValues]);
  invalidateExamCache_(exam.id);
  return null;
}

function loadExamById_(examId) {
  if (!examId) return null;
  var cached = readExamCache_(examId);
  if (cached) return cached;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName("Exams");
  if (!sh) return null;
  var lastRow = sh.getLastRow();
  if (lastRow <= 1) return null;
  var ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var r = 0; r < ids.length; r++) {
    if (String(ids[r][0]) === String(examId)) {
      var lastCol = Math.max(1, sh.getLastColumn());
      var row = sh.getRange(r + 2, 1, 1, lastCol).getValues()[0];
      var chunkStart = findJsonStartCol_(row);
      if (chunkStart === -1) return null;
      var raw = "";
      for (var c = chunkStart; c < row.length; c++) {
        if (row[c]) raw += String(row[c]);
      }
      var parsed = JSON.parse(raw);
      writeExamCache_(examId, raw);
      return parsed;
    }
  }
  return null;
}

function listExamsForUser_(username) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName("Exams");
  if (!sh) return [];
  var resultCounts = {};
  var sheets = ss.getSheets();
  for (var si = 0; si < sheets.length; si++) {
    var sName = sheets[si].getName();
    if (sName.indexOf("결과_") === 0) {
      var uIdx = sName.lastIndexOf("_");
      if (uIdx > 0) {
        var eid = sName.substring(uIdx + 1);
        resultCounts[eid] = Math.max(0, sheets[si].getLastRow() - 1);
      }
    }
  }
  var data = sh.getDataRange().getValues();
  var out = [];
  for (var r = data.length - 1; r >= 1; r--) {
    var chunkStart = findJsonStartCol_(data[r]);
    if (chunkStart === -1) continue;
    if (chunkStart >= 5 && data[r][1] && String(data[r][1]) !== username) continue;
    var raw = "";
    for (var c = chunkStart; c < data[r].length; c++) {
      if (data[r][c]) raw += String(data[r][c]);
    }
    try {
      var ex = JSON.parse(raw);
      var owner = ex.owner_username || String(data[r][1] || "");
      if (owner !== username) continue;
      var subCount = resultCounts[ex.id] || 0;
      var upd = chunkStart > 0 ? data[r][chunkStart - 1] : data[r][4];
      var updStr = (Object.prototype.toString.call(upd) === "[object Date]")
        ? Utilities.formatDate(upd, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss")
        : String(upd || "");
      out.push({
        id: ex.id,
        title: ex.title,
        mode: ex.mode || "cards",
        is_open: ex.is_open !== false,
        time_limit_min: Math.max(0, Number(ex.time_limit_min || 0)),
        entry_pin: String(ex.entry_pin || "").trim(),
        max_away_count: Math.max(0, Number(ex.max_away_count || 0)),
        score_mode: ex.score_mode || (ex.show_score_to_student === false ? "none" : "full"),
        question_count: (ex.questions || []).length,
        sub_count: subCount,
        updated_at: updStr
      });
    } catch (ignore) {}
  }
  return out;
}

function deleteExamRow_(examId) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName("Exams");
  if (!sh) return;
  var lastRow = sh.getLastRow();
  if (lastRow <= 1) return;
  var ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var r = 0; r < ids.length; r++) {
    if (String(ids[r][0]) === String(examId)) {
      sh.deleteRow(r + 2);
      invalidateExamCache_(examId);
      return;
    }
  }
}

function structuredQuestion_(q) { return ["ox", "matching", "blanks"].indexOf(q.type) !== -1; }

function answerParts_(raw) {
  if (Array.isArray(raw)) return raw.map(function (v) { return String(v == null ? "" : v); });
  var text = String(raw == null ? "" : raw).trim();
  if (!text) return [];
  try { var parsed = JSON.parse(text); if (Array.isArray(parsed)) return parsed.map(function (v) { return String(v == null ? "" : v); }); } catch (ignore) {}
  return text.split(/[,;\/]+/).map(function (v) { return v.trim(); });
}

function normalizePart_(q, raw) {
  var text = String(raw == null ? "" : raw).normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  if (q.type === "ox") {
    text = text.replace(/\s+/g, "").replace(/표$/, "");
    if (["o","0","○","◯","〇","⭕","true","t","yes","\u2713","\u2714","\u221a","\uf0fc","참","맞음","맞다"].indexOf(text) !== -1) return "O";
    if (["x","×","☓","✕","✖","❌","false","f","no","\u2717","\u2718","\uf0fb","거짓","틀림","틀리다"].indexOf(text) !== -1) return "X";
    return "";
  }
  if (q.type === "matching") {
    var labelIndex = (q.choice_labels || []).map(function (v) { return String(v).normalize("NFKC").trim().toLowerCase(); }).indexOf(text);
    if (labelIndex >= 0) return String(labelIndex + 1);
    if (/^\d+$/.test(text)) {
      var number = Number(text);
      return number >= 1 && number <= (q.choices || []).length ? String(number) : "";
    }
    var index = (q.choices || []).map(function (v) { return String(v).normalize("NFKC").trim().toLowerCase(); }).indexOf(text);
    return index >= 0 ? String(index + 1) : "";
  }
  return text;
}

function formatParts_(q, parts) {
  return (q.response_items || []).map(function (item, i) {
    var value = parts[i] || "";
    if (value && q.type === "ox") {
      var key = normalizePart_(q, value);
      value = key ? ((q.choices || []).filter(function (choice) {return normalizePart_({type:"ox"},choice)===key;})[0] || (key === "O" ? "○" : "×")) : value;
    } else if (value && q.type === "matching") {
      var options = item.choices && item.choices.length ? item : q;
      var n = Number(normalizeResponsePart_(q, item, value));
      value = n ? ((options.choice_labels || [])[n - 1] || n) + ": " + options.choices[n - 1] : value;
    }
    return String(item.label || "답 " + (i + 1)) + " " + (value || "미응답");
  }).join(" / ");
}
function normalizeResponsePart_(q,item,value) { return normalizePart_(q.type==="matching" && item.choices && item.choices.length?{type:"matching",choices:item.choices,choice_labels:item.choice_labels || []}:item.type==="ox"?{type:"ox",choices:item.choices || ["O","X"]}:q,value); }

function validateQuestionTypes_(exam) {
  var qs = exam.questions || [];
  for (var i = 0; i < qs.length; i++) {
    var q = qs[i];
    if (q.text_grading) {
      if (typeof q.text_grading !== "object" || Array.isArray(q.text_grading)) return q.num + "번 주관식 채점 설정이 올바르지 않습니다.";
      q.text_grading = textGradingPolicy_(q.text_grading);
    }
    if (!structuredQuestion_(q)) continue;
    if (!Array.isArray(q.response_items) || q.response_items.length < 1 || q.response_items.length > 30) return q.num + "번 답칸 수가 올바르지 않습니다.";
    if (q.response_items.some(function (item) { return !item || typeof item !== "object"; })) return q.num + "번 답칸 정보가 올바르지 않습니다.";
    if (q.type === "matching" && (!Array.isArray(q.choices) || q.choices.length < 2)) return q.num + "번 연결 보기를 2개 이상 입력해 주세요.";
    var correct = answerParts_(q.answer);
    if (correct.length !== q.response_items.length) return q.num + "번 정답 수와 답칸 수가 다릅니다.";
    for (var j = 0; j < correct.length; j++) {
      if (!correct[j]) continue;
      var accepted = correct[j].split("|");
      if (!accepted.some(function (s) { return Boolean(normalizeResponsePart_(q,q.response_items[j],s)); })) return q.num + "번 정답 형식이 올바르지 않습니다.";
      var options = q.response_items[j].choices;
      if (q.type === "blanks" && Array.isArray(options) && options.length && !accepted.some(function (s) {
        return options.some(function (option) { return normalizeResponsePart_(q,q.response_items[j],option) === normalizeResponsePart_(q,q.response_items[j],s); });
      })) return q.num + "번 빈칸 정답이 선택지에 없습니다.";
    }
  }
  return "";
}

function gradeStructured_(q, raw, points) {
  var picked = answerParts_(raw), correct = answerParts_(q.answer), items = q.response_items || [];
  var validLength = picked.length === items.length && correct.length === items.length && items.length > 0;
  var right = 0;
  var parts = items.map(function (item, i) {
    var norm = normalizeResponsePart_(q, item, picked[i]);
    var accepted = String(correct[i] || "").split("|").map(function (s) { return normalizeResponsePart_(q, item, s); }).filter(Boolean);
    var textResult = q.type === "blanks" && !(item.choices || []).length && q.text_grading
      ? matchTextAnswer_(picked[i], correct[i], q.text_grading) : null;
    var ratio = validLength ? (textResult ? textResult.ratio : (Boolean(norm) && accepted.indexOf(norm) !== -1 ? 1 : 0)) : 0;
    var isCorrect = ratio === 1;
    if (isCorrect) right++;
    return { label: item.label || "답 " + (i + 1), picked: picked[i] || "", correct: correct[i] || "", is_correct: isCorrect, credit_ratio: ratio, match_kind: textResult ? textResult.kind : (isCorrect ? "exact" : "incorrect") };
  });
  var allCorrect = validLength && right === items.length;
  var ratio = !validLength ? 0 : q.partial_credit
    ? parts.reduce(function (sum, part) { return sum + part.credit_ratio; }, 0) / items.length
    : Math.min.apply(null, parts.map(function (part) { return part.credit_ratio; }));
  var earned = Math.round(points * ratio * 1000000) / 1000000;
  return { is_correct: allCorrect, earned: earned, parts: parts, picked: formatParts_(q, picked), correct: formatParts_(q, correct) };
}

function textGradingPolicy_(input) {
  var p = input || {};
  var percent = function (value, fallback) { var n = Number(value); return value == null || !isFinite(n) ? fallback : Math.max(0, Math.min(100, n)); };
  return { ignore_spaces: p.ignore_spaces === true, ignore_case: p.ignore_case !== false,
    allow_typos: p.allow_typos === true, max_typos: Number(p.max_typos) === 2 ? 2 : 1,
    normalized_credit: percent(p.normalized_credit, 100), typo_credit: percent(p.typo_credit, 50) };
}

// Adjacent transpositions count as one edit. Length is bounded before allocating rows.
function spellingDistance_(a, b, limit) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit || a.length > 500 || b.length > 500) return limit + 1;
  var previous = [], beforePrevious = null;
  for (var j = 0; j <= b.length; j++) previous[j] = j;
  for (var i = 1; i <= a.length; i++) {
    var row = [i];
    for (var k = 1; k <= b.length; k++) {
      row[k] = Math.min(row[k - 1] + 1, previous[k] + 1, previous[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
      if (i > 1 && k > 1 && a[i - 1] === b[k - 2] && a[i - 2] === b[k - 1]) row[k] = Math.min(row[k], beforePrevious[k - 2] + 1);
    }
    beforePrevious = previous; previous = row;
  }
  return previous[b.length];
}

function matchTextAnswer_(picked, correct, policyInput) {
  var p = textGradingPolicy_(policyInput);
  var base = function (s) { return String(s == null ? "" : s).normalize("NFKC").trim(); };
  var normalize = function (s) { s = base(s); if (p.ignore_case) s = s.toLowerCase(); return p.ignore_spaces ? s.replace(/\s+/g, "") : s; };
  var input = base(picked), alternatives = String(correct || "").split("|").map(base).filter(Boolean);
  if (!input) return { ratio: 0, kind: "incorrect" };
  var best = { ratio: 0, kind: "incorrect" };
  alternatives.forEach(function (answer) {
    if (input === answer) { best = { ratio: 1, kind: "exact" }; return; }
    if (best.kind === "exact") return;
    var a = normalize(input), b = normalize(answer);
    if (a === b) {
      if (p.normalized_credit / 100 >= best.ratio) best = { ratio: p.normalized_credit / 100, kind: "normalized" };
      return;
    }
    if (!p.allow_typos || !a || !b) return;
    // Only letter edits are spelling errors. Preserve numbers, punctuation, word count and order.
    var left = input.split(/\s+/), right = answer.split(/\s+/);
    if (left.length !== right.length) return;
    if (!p.ignore_spaces && JSON.stringify(input.match(/\s+/g) || []) !== JSON.stringify(answer.match(/\s+/g) || [])) return;
    var leftWords = left.map(normalize), rightWords = right.map(normalize);
    if (JSON.stringify(leftWords) !== JSON.stringify(rightWords) && JSON.stringify(leftWords.slice().sort()) === JSON.stringify(rightWords.slice().sort())) return;
    var edits = 0;
    for (var i = 0; i < left.length; i++) {
      var x = normalize(left[i]), y = normalize(right[i]);
      if (x === y) continue;
      if (!p.ignore_case && x.replace(/[^A-Z]/g, "") !== y.replace(/[^A-Z]/g, "")) return;
      if (x.replace(/[A-Za-z가-힣]/g, "") !== y.replace(/[A-Za-z가-힣]/g, "") || !/[A-Za-z가-힣]/.test(x) || y.length < 4 || x.length < 3) return;
      edits += spellingDistance_(x, y, p.max_typos);
      if (edits > p.max_typos) return;
    }
    if (edits > 0 && edits <= p.max_typos && p.typo_credit / 100 > best.ratio) best = { ratio: p.typo_credit / 100, kind: "typo" };
  });
  return best;
}

function gradeSubmission_(exam, answers) {
  var details = [];
  var totalEarned = 0;
  var totalPossible = 0;
  var qs = exam.questions || [];
  for (var i = 0; i < qs.length; i++) {
    var q = qs[i];
    var qNum = String(q.num);
    var pts = Number(q.points || 1) || 1;
    totalPossible += pts;

    var picked = String(answers[qNum] || "").trim();
    var correctRaw = String(q.answer || "").trim();
    var qType = q.type || "choice";
    var isMulti = Boolean(q.multi);
    var isCorrect = false;
    if (qType === "sentence" || (q.response_items || []).some(function (item) { return item.type === "sentence"; })) {
      var compound = qType !== "sentence", rawParts = answerParts_(answers[qNum]), referenceParts = answerParts_(q.answer);
      var sentenceText = compound ? (q.response_items || []).map(function (item, index) { return item.type === "sentence" ? rawParts[index] || "" : ""; }).filter(Boolean).join("\n") : String(answers[qNum] || "");
      var sentenceReference = compound ? (q.response_items || []).map(function (item, index) { return item.type === "sentence" ? referenceParts[index] || "" : ""; }).filter(Boolean).join("\n") : correctRaw;
      details.push({ num: q.num, picked: compound ? formatParts_(q, rawParts) : String(answers[qNum] == null ? "" : answers[qNum]), correct: compound ? formatParts_(q, referenceParts) : correctRaw,
        is_correct: null, earned: null, points: pts, review_required: true, pending: true,
        proofread: proofreadSentence_(sentenceText, sentenceReference), explain: q.explain || "" });
      continue;
    }
    if (structuredQuestion_(q)) {
      var structured = gradeStructured_(q, answers[qNum], pts);
      totalEarned += structured.earned;
      details.push({ num: q.num, picked: structured.picked, correct: structured.correct, is_correct: structured.is_correct,
        earned: structured.earned, points: pts, parts: structured.parts, explain: q.explain || "" });
      continue;
    }

    var textMatch = null;
    if (qType === "choice") {
      if (isMulti) {
        var pArr = picked.split(",").map(function (s) { return s.trim(); }).filter(Boolean).sort();
        var aArr = correctRaw.split(",").map(function (s) { return s.trim(); }).filter(Boolean).sort();
        isCorrect = pArr.length > 0 && JSON.stringify(pArr) === JSON.stringify(aArr);
      } else {
        var accepted = correctRaw.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
        isCorrect = Boolean(picked && accepted.indexOf(picked) !== -1);
      }
    } else if (q.text_grading) {
      textMatch = matchTextAnswer_(picked, correctRaw, q.text_grading);
      isCorrect = textMatch.ratio === 1;
    } else {
      var normPicked = picked.replace(/\s+/g, " ").trim().toLowerCase();
      var acceptedShort = correctRaw.split("|").map(function (s) {
        return s.replace(/\s+/g, " ").trim().toLowerCase();
      }).filter(Boolean);
      isCorrect = Boolean(normPicked && acceptedShort.indexOf(normPicked) !== -1);
    }

    var earned = textMatch ? Math.round(pts * textMatch.ratio * 1000000) / 1000000 : (isCorrect ? pts : 0);
    totalEarned += earned;
    details.push({
      num: q.num,
      picked: picked,
      correct: correctRaw,
      is_correct: isCorrect,
      match_kind: textMatch ? textMatch.kind : (isCorrect ? "exact" : "incorrect"),
      earned: earned,
      points: pts,
      explain: q.explain || ""
    });
  }
  return { details: details, total_earned: totalEarned, total_possible: totalPossible,
    pending_count: details.filter(function (d) { return d.pending; }).length, revision: 0 };
}

function proofreadSentence_(raw, reference) {
  var text = String(raw || ""), findings = [], seen = {};
  var add = function (kind, offset, value, message, suggestions) {
    if (findings.length >= 30 || seen[kind + ":" + offset]) return;
    seen[kind + ":" + offset] = true;
    findings.push({ kind: kind, offset: offset, length: value.length, text: value, message: message, suggestions: suggestions || [] });
  };
  if (!text.trim()) return { status: "empty", findings: [], note: "미응답입니다. 교사가 점수를 확인해 주세요." };
  if (text.length > 3000) return { status: "limited", findings: [], note: "3000자를 넘어 자동 검사를 생략했습니다. 원문은 그대로 보존했습니다." };
  if (!/[A-Za-z]/.test(text) || /[가-힣]/.test(text)) return { status: "unsupported", findings: [], note: "현재 기본 문법·철자 검사는 영어 문장을 대상으로 합니다. 교사 확인이 필요합니다." };
  var rules = [
    [/\bI\s+(?:is|are)\b/gi, "I 다음 be동사 형태를 확인하세요.", "I am"],
    [/\b(?:he|she|it)\s+(?:am|are)\b/gi, "3인칭 단수 주어와 be동사의 수 일치를 확인하세요.", ""],
    [/\b(?:you|we|they)\s+(?:am|is)\b/gi, "주어와 be동사의 수 일치를 확인하세요.", ""],
    [/\b(?:he|she|it)\s+have\b/gi, "현재 시제라면 have 대신 has인지 확인하세요.", ""],
    [/\b(?:I|you|we|they)\s+has\b/gi, "주어에 맞는 have 형태를 확인하세요.", ""],
    [/\b(?:he|she|it)\s+(?:go|like|play|eat|live|want|need|walk|work)\b/gi, "현재 시제 3인칭 단수 동사의 -s/-es를 확인하세요.", ""],
    [/\b(?:I|you|we|they)\s+(?:goes|likes|plays|eats|lives|wants|needs|walks|works|runs)\b/gi, "주어에 맞는 현재형 동사 형태를 확인하세요.", ""],
    [/\b(?:can|could|will|would|should|must|may|might)\s+(?:goes|went|eats|ate|plays|likes|has|was|is|are)\b/gi, "조동사 다음 동사원형을 확인하세요.", ""],
    [/\b(?:did|didn't|does|doesn't|do|don't)\s+(?:went|goes|ate|eats|played|plays|likes|liked|has)\b/gi, "do/does/did 다음 동사원형을 확인하세요.", ""],
    [/\ba\s+(?:apple|orange|egg|elephant|umbrella|hour)\b/gi, "모음 소리 앞 관사 an을 확인하세요.", ""],
    [/\ban\s+(?:book|cat|dog|car|banana|university|uniform)\b/gi, "자음 소리 앞 관사 a를 확인하세요.", ""]
  ];
  rules.forEach(function (rule) { var m; while ((m = rule[0].exec(text))) add("grammar", m.index, m[0], rule[1], rule[2] ? [rule[2]] : []); });
  var duplicate = /\b([A-Za-z]+)\s+\1\b/gi, duplicateMatch;
  while ((duplicateMatch = duplicate.exec(text))) add("style", duplicateMatch.index, duplicateMatch[0], "같은 단어의 반복이 의도된 것인지 확인하세요.");
  var lowercaseI = /\bi\b/g, capitalMatch;
  while ((capitalMatch = lowercaseI.exec(text))) add("style", capitalMatch.index, capitalMatch[0], "나를 뜻하는 I의 대문자 표기를 확인하세요.", ["I"]);
  var common = ("a an the i you he she it we they am is are was were be been being have has had do does did can could will would shall should must may might not no yes this that these those my your his her its our their me him us them and or but because so if when where who what why how which than then there here to of in on at for from with by about into over under up down out as all some any many much more most very too also only now today yesterday tomorrow always never sometimes often usually good bad big small long short tall taller tallest old young new fast faster slow little happy sad friend friends family mother father brother sister teacher student school class classroom desk chair book books pencil pen bag bike car bus train apple apples orange flower tree green red blue yellow white black brown food water milk bread rice cake bake eat eats eating ate go goes going went like likes liked play plays played live lives want wants need needs walk walks work works read reading write writing speak study studies home house room bathroom bedroom kitchen living park shop store morning afternoon evening night time day days week weekend year years one two three four five six seven eight nine ten twenty hundred name nice hello thank thankyou please sorry sorry people person man woman boy girl child children animal animals dog cat lion tiger elephant giraffe bird fish monkey rabbit strong stronger weak beautiful pretty delicious clean dirty sunny rainy snowy cold hot warm cool right left before after between next close open stop start love make makes take takes give get see look watch help use know think say tell find come comes came run runs ran swim swims swam sleep sleeps slept drink drinks drank sing sings sang cook cooking football basketball soccer tennis ball test sentence word words English Korean Japan Korea Mina Jack Lisa Seoul Jeonju library hospital playground restaurant toilet sink sofa bed table stove put do not true false correct answer than as first second third fifth frequency once twice times often usually every best better less least other another again really together there their they're it's don't doesn't didn't can't isn't aren't wasn't weren't I'm you're he's she's we're they're won't couldn't shouldn't wouldn't").toLowerCase().split(/\s+/);
  var dictionary = {}; common.forEach(function (w) { dictionary[w] = true; });
  var references = String(reference || "").substring(0, 6000).toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) || [];
  var candidates = references.filter(function (w, i) { return w.length >= 4 && references.indexOf(w) === i; });
  references.forEach(function (w) { dictionary[w] = true; });
  var misspellings = { freind:"friend", frend:"friend", becuase:"because", becaus:"because", teh:"the", thier:"their", recieve:"receive", recieveing:"receiving", shcool:"school", scool:"school", writting:"writing", comming:"coming", studing:"studying", swiming:"swimming", runing:"running", beautifull:"beautiful", happly:"happily", elefant:"elephant", diffrent:"different", tommorow:"tomorrow", enviroment:"environment", familly:"family", langauge:"language" };
  var token = /[A-Za-z]+(?:'[A-Za-z]+)?/g, match;
  while ((match = token.exec(text))) {
    var lower = match[0].toLowerCase();
    if (misspellings[lower]) add("spelling", match.index, match[0], "자주 발생하는 철자 오류 후보입니다.", [misspellings[lower]]);
    else if (!dictionary[lower] && lower.length >= 4 && !/^[A-Z]/.test(match[0])) {
      var suggestions = candidates.filter(function (w) { return w !== lower && spellingDistance_(lower, w, 1) === 1; }).slice(0, 3);
      if (suggestions.length) add("spelling", match.index, match[0], "참고 답안과 철자가 비슷합니다. 고유명사나 다른 올바른 표현인지 확인하세요.", suggestions);
    }
  }
  return { status: "checked", findings: findings, note: "영어 기본 규칙과 참고 답안 기반 검사입니다. 검출된 항목은 오류 확정이 아니며, 항목이 없어도 문법·의미가 정확하다는 뜻은 아닙니다." };
}

function hasDuplicateSubmission_(examId, grade, classNum, studentNum, sheetOpt) {
  if (!grade || !classNum || !studentNum) return false;
  var sh = sheetOpt || findResultSheetByExamId_(examId);
  if (!sh) return false;
  var lastRow = sh.getLastRow();
  if (lastRow <= 1) return false;
  var lastCol = Math.max(1, sh.getLastColumn());
  var hdr = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var gIdx = hdr.indexOf("학년");
  var cIdx = hdr.indexOf("반");
  var nIdx = hdr.indexOf("번호");
  if (gIdx < 0 || cIdx < 0 || nIdx < 0) return false;
  var minCol = Math.min(gIdx, cIdx, nIdx);
  var maxCol = Math.max(gIdx, cIdx, nIdx);
  var rows = sh.getRange(2, minCol + 1, lastRow - 1, maxCol - minCol + 1).getValues();
  var gOff = gIdx - minCol, cOff = cIdx - minCol, nOff = nIdx - minCol;
  for (var r = 0; r < rows.length; r++) {
    if (
      String(rows[r][gOff]).trim() === grade &&
      String(rows[r][cOff]).trim() === classNum &&
      String(rows[r][nOff]).trim() === studentNum
    ) {
      return true;
    }
  }
  return false;
}

function formatDurationText_(secInput) {
  var sec = Math.max(0, Math.round(Number(secInput || 0)));
  if (sec <= 0) return "-";
  var m = Math.floor(sec / 60);
  var s = sec % 60;
  return m > 0 ? (m + "분 " + s + "초") : (s + "초");
}

function appendResultRow_(exam, payload, gradeRes, submittedAt, sheetOpt) {
  var existing = sheetOpt || findResultSheetByExamId_(exam.id);
  var sh;
  if (existing) {
    sh = existing;
  } else {
    var ownerPart = String(exam.owner_name || exam.owner_username || "")
      .replace(/[\\/?*\[\]:]/g, "")
      .trim()
      .substring(0, 8);
    var cleanTitle = String(exam.title || "시험")
      .replace(/[\\/?*\[\]:]/g, " ")
      .trim()
      .substring(0, 14);
    var sheetName = ownerPart
      ? ("결과_" + ownerPart + "_" + cleanTitle + "_" + exam.id)
      : ("결과_" + cleanTitle + "_" + exam.id);
    sh = getOrCreateSheet_(sheetName);
  }

  var qs = exam.questions || [];
  var awayCount = Math.max(0, Number(payload.away_count || 0));
  var awaySec = Math.max(0, Number(payload.away_seconds || 0));
  var awayText = awayCount > 0 ? (awayCount + "회 (" + awaySec + "초)") : "0회";
  var elapsedText = formatDurationText_(payload.elapsed_seconds);

  var headers;
  if (sh.getLastRow() === 0) {
    headers = ["제출시각", "학년", "반", "번호", "풀이시간", "화면이탈", "득점", "만점", "100점환산", "채점상태"];
    for (var i = 0; i < qs.length; i++) headers.push(qs[i].num + "번");
    sh.appendRow(headers);
    sh.getRange(1, 1, 1, headers.length).setFontWeight("bold").setBackground("#1E3A5F").setFontColor("#FFFFFF");
    sh.setFrozenRows(1);
  } else {
    var lastCol = Math.max(1, sh.getLastColumn());
    headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h); });
    headers = ensureResultColumns_(sh, ["풀이시간", "화면이탈", "채점상태"], headers);
  }

  var pct = gradeRes.total_possible > 0
    ? Math.round((gradeRes.total_earned / gradeRes.total_possible) * 1000) / 10
    : 0;

  var cellByName = {
    "제출시각": submittedAt,
    "학년": String(payload.grade || "").trim() || "미입력",
    "반": String(payload.class_num || "").trim() || "미입력",
    "번호": String(payload.student_num || "").trim() || "미입력",
    "풀이시간": elapsedText,
    "화면이탈": awayText,
    "득점": gradeRes.pending_count ? "미확정 (확정분 " + gradeRes.total_earned + "점)" : gradeRes.total_earned,
    "만점": gradeRes.total_possible,
    "100점환산": gradeRes.pending_count ? "" : pct,
    "채점상태": gradeRes.pending_count ? "검토 대기 " + gradeRes.pending_count + "문항" : "채점 완료"
  };
  if (gradeRes.pending_count) {
    var record = reviewRecordCells_(gradeRes, Utilities.getUuid());
    headers = ensureResultColumns_(sh, Object.keys(record), headers);
    Object.keys(record).forEach(function (key) { cellByName[key] = record[key]; });
  }
  for (var j = 0; j < gradeRes.details.length; j++) {
    var d = gradeRes.details[j];
    cellByName[d.num + "번"] = resultQuestionCell_(d);
  }

  var row = [];
  for (var hi = 0; hi < headers.length; hi++) {
    var colName = headers[hi];
    row.push(cellByName.hasOwnProperty(colName) ? cellByName[colName] : "");
  }
  sh.appendRow(row);
}

function resultQuestionCell_(d) {
  return (d.pending ? "보류" : d.is_correct ? "O" : d.earned > 0 ? "△" : "X") + " (" + (d.picked || "미응답") + ")" +
    (!d.pending && d.review_required ? " · " + d.earned + "/" + d.points + "점 (교사 확정)" : d.earned > 0 && !d.is_correct ? " · " + d.earned + "/" + d.points + "점" : "");
}
function ensureResultColumns_(sh, names, existingHeaders) {
  var headers = Array.isArray(existingHeaders)
    ? existingHeaders.slice()
    : sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  var missing = names.filter(function (name) { return headers.indexOf(name) < 0; });
  if (!missing.length) return headers;
  missing.forEach(function (name) {
    if (headers.length + 1 > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length + 1 - sh.getMaxColumns());
    headers.push(name); sh.getRange(1, headers.length).setValue(name);
  });
  return headers;
}
function reviewRecordCells_(grade, id) {
  var record = { "_제출ID": id }, json = JSON.stringify(grade);
  for (var i = 0; i < json.length; i += CHUNK_SIZE) record["_검토JSON" + (i / CHUNK_SIZE + 1)] = json.substring(i, i + CHUNK_SIZE);
  return record;
}
function readReviewRecord_(headers, row) {
  var chunks = headers.map(function (h, i) { var m = /^_검토JSON(\d+)$/.exec(String(h)); return m ? { n: Number(m[1]), value: String(row[i] || "") } : null; }).filter(Boolean);
  chunks.sort(function (a, b) { return a.n - b.n; });
  return JSON.parse(chunks.map(function (c) { return c.value; }).join(""));
}
function sentenceReviews_(values) {
  var headers = values[0], idIndex = headers.indexOf("_제출ID");
  if (idIndex < 0) return [];
  return values.slice(1).filter(function (row) { return row[idIndex]; }).map(function (row) {
    var student = ["학년", "반", "번호"].map(function (name) { return String(row[headers.indexOf(name)] || ""); }).join(" / ");
    try {
      var grade = readReviewRecord_(headers, row);
      return { submission_id: String(row[idIndex]), student: student, revision: grade.revision || 0,
        details: grade.details.filter(function (d) { return d.review_required; }) };
    } catch (error) { return { submission_id: String(row[idIndex]), student: student, details: [], error: "문장형 검토 기록을 읽지 못했습니다. 시트의 검토 기록을 확인해 주세요." }; }
  });
}
function applySentenceScore_(grade, payload) {
  if (Number(payload.revision) !== (grade.revision || 0)) throw new Error("다른 창에서 검토 결과가 변경되었습니다. 결과를 새로고침해 주세요.");
  var d = grade.details.filter(function (item) { return String(item.num) === String(payload.num) && item.review_required; })[0];
  if (!d) throw new Error("교사 검토 대상 문항이 아닙니다.");
  var score = Number(payload.score);
  if (payload.score == null || String(payload.score).trim() === "" || !isFinite(score) || score < 0 || score > d.points) throw new Error("0점부터 문항 배점 사이의 점수를 입력해 주세요.");
  d.earned = Math.round(score * 1000000) / 1000000;d.is_correct = d.earned === d.points;d.pending = false;
  d.review_comment = String(payload.comment || "").substring(0, 2000);
  grade.pending_count = grade.details.filter(function (item) { return item.pending; }).length;
  grade.total_earned = Math.round(grade.details.reduce(function (sum, item) { return sum + (item.pending ? 0 : Number(item.earned || 0)); }, 0) * 1000000) / 1000000;
  grade.revision = (grade.revision || 0) + 1;
  return grade;
}
function confirmSentenceScore_(exam, payload) {
  var sh = findResultSheetByExamId_(exam.id);
  if (!sh) return { ok: false, error: "제출 결과를 찾지 못했습니다." };
  var values = sh.getDataRange().getValues(), headers = values[0], idIndex = headers.indexOf("_제출ID"), rowIndex = -1;
  if (idIndex < 0 || !payload.submission_id) return { ok: false, error: "검토 기록이 없습니다." };
  for (var i = 1; i < values.length; i++) if (String(values[i][idIndex]) === String(payload.submission_id)) { rowIndex = i;break; }
  if (rowIndex < 0) return { ok: false, error: "제출 기록을 찾지 못했습니다." };
  var grade = applySentenceScore_(readReviewRecord_(headers, values[rowIndex]), payload);
  var record = reviewRecordCells_(grade, String(payload.submission_id));headers = ensureResultColumns_(sh, Object.keys(record));
  var row = values[rowIndex].slice();while (row.length < headers.length) row.push("");
  headers.forEach(function (h, index) { if (/^_검토JSON\d+$/.test(h)) row[index] = record[h] || ""; });
  row[headers.indexOf("득점")] = grade.pending_count ? "미확정 (확정분 " + grade.total_earned + "점)" : grade.total_earned;
  row[headers.indexOf("100점환산")] = grade.pending_count ? "" : grade.total_possible ? Math.round(grade.total_earned / grade.total_possible * 1000) / 10 : 0;
  row[headers.indexOf("채점상태")] = grade.pending_count ? "검토 대기 " + grade.pending_count + "문항" : "채점 완료";
  grade.details.forEach(function (d) { var ci = headers.indexOf(d.num + "번");if (ci >= 0) row[ci] = resultQuestionCell_(d); });
  sh.getRange(rowIndex + 1, 1, 1, headers.length).setValues([row]);
  return { ok: true, pending_count: grade.pending_count, total_earned: grade.total_earned };
}

function cleanMatchingLayout_(layout) {
  if(!layout || typeof layout!=="object")return null;
  function point(p) {return p && typeof p.x==="number" && isFinite(p.x) && typeof p.y==="number" && isFinite(p.y)?{x:Math.max(13,Math.min(87,p.x)),y:Math.max(8,Math.min(92,p.y))}:null;}
  return {chain:layout.chain===true,direction:layout.direction==="vertical"?"vertical":"horizontal",sources:Array.isArray(layout.sources)?layout.sources.slice(0,30).map(point):[],targets:Array.isArray(layout.targets)?layout.targets.slice(0,30).map(function(items){return Array.isArray(items)?items.slice(0,30).map(point):[];}):[]};
}
