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
      images: (exam.mode === "worksheet_overlay" && Array.isArray(exam.page_images) && exam.page_images.length) ? [] : (q.images || []),
      matching_layout: cleanMatchingLayout_(q.matching_layout),
      overlay: cleanOverlayLayout_(q.overlay),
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
    question_schema: 9,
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
      return jsonOut({ ok: true, question_schema: 9, message: "웹 버전 Apps Script 연결 성공" });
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
    if (action === "capabilities") return jsonOut({ ok: true, question_schema: 9 });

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

      var submissionId = sanitizeSubmissionId_(payload.submission_id);
      var subDigest = submissionId ? submissionPayloadDigest_(examId, payload) : "";
      if (submissionId) {
        var cachedReplay = readSubmissionCache_(examId, submissionId);
        if (cachedReplay) {
          if (cachedReplay.digest === subDigest && cachedReplay.resp) {
            var replayOut = cloneJson_(cachedReplay.resp);
            replayOut.replayed = true;
            return jsonOut(replayOut);
          }
          return jsonOut({
            ok: false,
            submission_conflict: true,
            error: "같은 제출 ID로 다른 답안 또는 학년·반·번호가 전송되었습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요."
          });
        }
      }

      var gradeRes = gradeSubmission_(examObj, payload.answers || {});
      var submittedAt = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
      var assignedSubId = submissionId || Utilities.getUuid();
      var resp = buildSubmitResponse_(examObj, gradeRes, submittedAt, assignedSubId);

      lock = acquireScriptLock_(25000);
      if (!lock) {
        return jsonOut({ ok: false, retryable: true, error: "제출 요청이 몰려 잠시 대기 중입니다. 다시 시도해 주세요." });
      }

      var needDupCheck = !isAutoSub || (sGrade && sClass && sNum && sGrade !== "미입력" && sClass !== "미입력" && sNum !== "미입력");
      var snapshot = readResultSheetSnapshot_(examId);
      var checkRes = inspectSubmissionSnapshot_(snapshot, sGrade, sClass, sNum, submissionId, subDigest, needDupCheck);
      if (checkRes.status === "replay") {
        var rowResp = null;
        if (checkRes.respJson) {
          try { rowResp = JSON.parse(checkRes.respJson); } catch (ignore) {}
        }
        if (!rowResp || !rowResp.ok) {
          rowResp = buildSubmitResponse_(examObj, gradeRes, checkRes.submittedAt || submittedAt, submissionId);
        }
        rowResp.replayed = true;
        if (submissionId && subDigest) writeSubmissionCache_(examId, submissionId, subDigest, rowResp);
        return jsonOut(rowResp);
      }
      if (checkRes.status === "conflict") {
        return jsonOut({
          ok: false,
          submission_conflict: true,
          error: "같은 제출 ID로 다른 답안 또는 학년·반·번호가 전송되었습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요."
        });
      }
      if (checkRes.status === "duplicate") {
        return jsonOut({
          ok: false,
          duplicate_submission: true,
          error: "이미 답안을 제출한 학년·반·번호입니다. (오입력 시 선생님께 삭제를 요청하세요.)"
        });
      }

      appendResultRowSnapshot_(examObj, payload, gradeRes, submittedAt, snapshot, assignedSubId, subDigest, resp);
      if (assignedSubId && subDigest) {
        writeSubmissionCache_(examId, assignedSubId, subDigest, resp);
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
      var rSheet = findResultSheetCached_(rExam.id);
      if (!rSheet || rSheet.getLastRow() <= 1) {
        return jsonOut({ ok: true, headers: [], rows: [], row_meta: [], sheet_name: rSheet ? rSheet.getName() : "" });
      }
      var vals = rSheet.getDataRange().getValues();
      var tz = Session.getScriptTimeZone();
      var formattedRows = vals.slice(1).map(function (row) {
        return row.map(function (cell) {
          return (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd HH:mm:ss") : cell;
        });
      });
      var rawHeaders = vals[0].map(function (h) { return String(h); });
      var idColIdx = rawHeaders.indexOf("_제출ID");
      var timeColIdx = rawHeaders.indexOf("제출시각");
      var gradeColIdx = rawHeaders.indexOf("학년");
      var classColIdx = rawHeaders.indexOf("반");
      var numColIdx = rawHeaders.indexOf("번호");
      var scoreColIdx = rawHeaders.indexOf("득점");
      var rowMeta = formattedRows.map(function (row) {
        return {
          submission_id: idColIdx >= 0 ? String(row[idColIdx] || "") : "",
          submitted_at: timeColIdx >= 0 ? String(row[timeColIdx] || "") : "",
          grade: gradeColIdx >= 0 ? String(row[gradeColIdx] || "").trim() : "",
          class_num: classColIdx >= 0 ? String(row[classColIdx] || "").trim() : "",
          student_num: numColIdx >= 0 ? String(row[numColIdx] || "").trim() : "",
          score_text: scoreColIdx >= 0 ? String(row[scoreColIdx] || "") : ""
        };
      });
      var visibleColumns = rawHeaders.map(function (h, i) { return String(h).charAt(0) === "_" ? -1 : i; }).filter(function (i) { return i >= 0; });
      return jsonOut({ ok: true, headers: visibleColumns.map(function (i) { return vals[0][i]; }),
        rows: formattedRows.map(function (row) { return visibleColumns.map(function (i) { return row[i]; }); }),
        row_meta: rowMeta,
        reviews: sentenceReviews_(vals), sheet_name: rSheet.getName() });
    }

    if (action === "delete_submission") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      var delExam = loadExamById_(String(payload.id || "").trim());
      if (!delExam || delExam.owner_username !== user.username) {
        return jsonOut({ ok: false, error: "권한이 없거나 시험지를 찾을 수 없습니다." });
      }
      return jsonOut(deleteSubmissionRecord_(delExam, payload));
    }

    if (action === "regrade_exam") {
      lock = acquireScriptLock_(25000);
      if (!lock) return jsonOut({ ok: false, retryable: true, error: "요청이 집중되어 잠시 대기 중입니다. 다시 시도해 주세요." });
      var regExam = loadExamById_(String(payload.id || "").trim());
      if (!regExam || regExam.owner_username !== user.username) {
        return jsonOut({ ok: false, error: "권한이 없거나 시험지를 찾을 수 없습니다." });
      }
      return jsonOut(regradeExamSheet_(regExam));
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
  var str = String(text || "");
  if (typeof Utilities !== "undefined" && Utilities && typeof Utilities.computeDigest === "function" && Utilities.DigestAlgorithm && Utilities.Charset) {
    var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8);
    return raw.map(function (b) {
      var v = (b < 0 ? b + 256 : b).toString(16);
      return v.length === 1 ? "0" + v : v;
    }).join("");
  }
  return fallbackSha256Hex_(str);
}

function fallbackSha256Hex_(asciiOrUtf8) {
  var bytes = [];
  for (var i = 0; i < asciiOrUtf8.length; i++) {
    var code = asciiOrUtf8.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < asciiOrUtf8.length) {
      var low = asciiOrUtf8.charCodeAt(++i);
      var cp = 0x10000 + (((code - 0xd800) << 10) | (low - 0xdc00));
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  var K = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  var bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  var hi = Math.floor(bitLen / 0x100000000), lo = bitLen >>> 0;
  bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
  bytes.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
  var rotr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
  var w = new Array(64);
  for (var off = 0; off < bytes.length; off += 64) {
    for (var t = 0; t < 16; t++) {
      var b = off + t * 4;
      w[t] = ((bytes[b] << 24) | (bytes[b + 1] << 16) | (bytes[b + 2] << 8) | bytes[b + 3]) | 0;
    }
    for (var t2 = 16; t2 < 64; t2++) {
      var s0 = rotr(w[t2 - 15], 7) ^ rotr(w[t2 - 15], 18) ^ (w[t2 - 15] >>> 3);
      var s1 = rotr(w[t2 - 2], 17) ^ rotr(w[t2 - 2], 19) ^ (w[t2 - 2] >>> 10);
      w[t2] = (w[t2 - 16] + s0 + w[t2 - 7] + s1) | 0;
    }
    var a = H[0], b0 = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (var r = 0; r < 64; r++) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ ((~e) & g);
      var temp1 = (h + S1 + ch + K[r] + w[r]) | 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & b0) ^ (a & c) ^ (b0 & c);
      var temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b0; b0 = a; a = (temp1 + temp2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b0) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  return H.map(function (v) { return ("00000000" + (v >>> 0).toString(16)).slice(-8); }).join("");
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

function findResultSheetCached_(examId) {
  if (!examId) return null;
  var cache = scriptCache_();
  var cacheKey = "rsheet_v1_" + String(examId);
  if (cache && typeof SpreadsheetApp !== "undefined" && SpreadsheetApp && typeof SpreadsheetApp.getActiveSpreadsheet === "function") {
    try {
      var cachedName = cache.get(cacheKey);
      if (cachedName && cachedName.indexOf("결과_") === 0) {
        var direct = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(cachedName);
        if (direct) return direct;
      }
    } catch (ignore) {}
  }
  var found = findResultSheetByExamId_(examId);
  if (found && cache) {
    try { cache.put(cacheKey, found.getName(), EXAM_CACHE_TTL_SEC); } catch (ignore) {}
  }
  return found;
}

function writeResultSheetNameCache_(examId, sheetName) {
  var cache = scriptCache_();
  if (!cache || !examId || !sheetName) return;
  try { cache.put("rsheet_v1_" + String(examId), String(sheetName), EXAM_CACHE_TTL_SEC); } catch (ignore) {}
}

function cloneJson_(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function sanitizeSubmissionId_(raw) {
  var s = String(raw || "").trim().replace(/[^A-Za-z0-9_.:-]/g, "");
  return s ? s.substring(0, 80) : "";
}

function canonicalizeJsonValue_(val) {
  if (val === null || val === undefined) return "";
  if (typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(canonicalizeJsonValue_);
  var out = {};
  Object.keys(val).sort().forEach(function (k) {
    out[k] = canonicalizeJsonValue_(val[k]);
  });
  return out;
}

function submissionPayloadDigest_(examId, payload) {
  var normalized = {
    exam_id: String(examId || "").trim(),
    grade: String(payload.grade || "").trim(),
    class_num: String(payload.class_num || "").trim(),
    student_num: String(payload.student_num || "").trim(),
    auto_submit: Boolean(payload.auto_submit),
    answers: canonicalizeJsonValue_(payload.answers || {})
  };
  return sha256Hex_(JSON.stringify(normalized));
}

function submissionCacheKey_(examId, submissionId) {
  return "sub_v1_" + String(examId || "") + "_" + String(submissionId || "");
}

function readSubmissionCache_(examId, submissionId) {
  var cache = scriptCache_();
  if (!cache || !examId || !submissionId) return null;
  try {
    var raw = cache.get(submissionCacheKey_(examId, submissionId));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (ignore) {
    return null;
  }
}

function writeSubmissionCache_(examId, submissionId, digest, resp) {
  var cache = scriptCache_();
  if (!cache || !examId || !submissionId || !digest || !resp) return;
  try {
    var raw = JSON.stringify({ digest: String(digest), resp: resp });
    if (raw.length <= 95000) cache.put(submissionCacheKey_(examId, submissionId), raw, 3600);
  } catch (ignore) {}
}

function invalidateSubmissionCache_(examId, submissionId) {
  var cache = scriptCache_();
  if (!cache || !examId || !submissionId) return;
  try {
    if (typeof cache.remove === "function") cache.remove(submissionCacheKey_(examId, submissionId));
    else if (typeof cache.removeAll === "function") cache.removeAll([submissionCacheKey_(examId, submissionId)]);
  } catch (ignore) {}
}

function buildSubmitResponse_(examObj, gradeRes, submittedAt, submissionId) {
  var scoreMode = examObj.score_mode || (examObj.show_score_to_student === false ? "none" : "full");
  var resp = {
    ok: true,
    submitted_at: submittedAt,
    submission_id: submissionId || "",
    show_score: scoreMode !== "none",
    score_mode: scoreMode,
    pending_count: gradeRes.pending_count || 0
  };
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
  return resp;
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

var EXAM_IMAGE_FOLDER_NAME = "QR_시험지_이미지";
var EXAM_IMAGE_FOLDER_PROP = "TGEXAM_IMAGE_FOLDER_ID";
var EXAM_IMAGE_MIN_OFFLOAD_LEN = 2048;
var EXAM_IMG_CACHE_MAX_LEN = 90000;

function safeDriveIdPart_(s) {
  return String(s || "exam").replace(/[^A-Za-z0-9_-]/g, "_").substring(0, 40) || "exam";
}

function getExamImageFolder_() {
  if (typeof DriveApp === "undefined" || !DriveApp) return null;
  try {
    var props = (typeof PropertiesService !== "undefined" && PropertiesService && typeof PropertiesService.getScriptProperties === "function")
      ? PropertiesService.getScriptProperties()
      : null;
    if (props) {
      var savedId = String(props.getProperty(EXAM_IMAGE_FOLDER_PROP) || "").trim();
      if (savedId) {
        try {
          var existing = DriveApp.getFolderById(savedId);
          if (existing && (!existing.isTrashed || !existing.isTrashed())) return existing;
        } catch (ignore) {}
      }
    }
    var parent = null;
    try {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var ssId = ss && typeof ss.getId === "function" ? ss.getId() : "";
      if (ssId) {
        var ssFile = DriveApp.getFileById(ssId);
        var parents = ssFile && typeof ssFile.getParents === "function" ? ssFile.getParents() : null;
        if (parents && parents.hasNext()) parent = parents.next();
      }
    } catch (ignore) {}
    if (!parent && typeof DriveApp.getRootFolder === "function") {
      parent = DriveApp.getRootFolder();
    }
    if (!parent) return null;
    var found = null;
    if (typeof parent.getFoldersByName === "function") {
      var it = parent.getFoldersByName(EXAM_IMAGE_FOLDER_NAME);
      while (it && it.hasNext()) {
        var cand = it.next();
        if (!cand.isTrashed || !cand.isTrashed()) { found = cand; break; }
      }
    }
    if (!found && typeof parent.createFolder === "function") {
      found = parent.createFolder(EXAM_IMAGE_FOLDER_NAME);
    }
    if (found && props && typeof found.getId === "function") {
      try { props.setProperty(EXAM_IMAGE_FOLDER_PROP, found.getId()); } catch (ignore) {}
    }
    return found;
  } catch (ignore) {
    return null;
  }
}

function shortSha256Hex_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text || ""), Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] & 255;
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex.substring(0, 24);
}

function mimeToImageExt_(mime) {
  var m = String(mime || "").toLowerCase();
  if (m === "image/png") return "png";
  if (m === "image/webp") return "webp";
  if (m === "image/gif") return "gif";
  if (m === "image/svg+xml") return "svg";
  return "jpg";
}

function transformExamStrings_(node, fn) {
  if (typeof node === "string") return fn(node);
  if (Array.isArray(node)) {
    return node.map(function (item) { return transformExamStrings_(item, fn); });
  }
  if (node && typeof node === "object") {
    var out = {};
    Object.keys(node).forEach(function (k) {
      out[k] = transformExamStrings_(node[k], fn);
    });
    return out;
  }
  return node;
}

function examHasInlineOffloadableImage_(exam) {
  var found = false;
  transformExamStrings_(exam, function (val) {
    if (!found && val.length >= EXAM_IMAGE_MIN_OFFLOAD_LEN && /^data:image\/[a-z0-9.+-]+;base64,/i.test(val)) {
      found = true;
    }
    return val;
  });
  return found;
}

function offloadExamImagesToDrive_(exam) {
  var folder = getExamImageFolder_();
  if (!folder) return { exam: exam, offloaded: 0 };
  var idPrefix = safeDriveIdPart_(exam && exam.id);
  var offloaded = 0;
  var cloned = transformExamStrings_(exam, function (val) {
    if (val.length < EXAM_IMAGE_MIN_OFFLOAD_LEN) return val;
    var m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(val);
    if (!m) return val;
    try {
      var mime = String(m[1] || "image/jpeg").toLowerCase();
      var b64 = String(m[2] || "").replace(/\s+/g, "");
      if (!b64) return val;
      var fileName = "ex_" + idPrefix + "_" + shortSha256Hex_(mime + ":" + b64) + "." + mimeToImageExt_(mime);
      var file = null;
      if (typeof folder.getFilesByName === "function") {
        var it = folder.getFilesByName(fileName);
        while (it && it.hasNext()) {
          var cand = it.next();
          if (!cand.isTrashed || !cand.isTrashed()) { file = cand; break; }
        }
      }
      if (!file) {
        var bytes = Utilities.base64Decode(b64);
        var blob = Utilities.newBlob(bytes, mime, fileName);
        file = folder.createFile(blob);
      }
      if (file && typeof file.getId === "function") {
        offloaded++;
        return "gdrive:" + file.getId() + ":" + mime;
      }
    } catch (ignore) {}
    return val;
  });
  return { exam: cloned, offloaded: offloaded };
}

function hydrateExamImagesFromDrive_(exam) {
  var cache = scriptCache_();
  return transformExamStrings_(exam, function (val) {
    if (val.indexOf("gdrive:") !== 0) return val;
    var parts = val.split(":");
    var fileId = parts[1] || "";
    var mime = parts[2] || "";
    if (!fileId) return val;
    var cacheKey = "gimg_v1_" + fileId;
    if (cache) {
      try {
        var cachedUri = cache.get(cacheKey);
        if (cachedUri) return cachedUri;
      } catch (ignore) {}
    }
    if (typeof DriveApp === "undefined" || !DriveApp) return val;
    try {
      var file = DriveApp.getFileById(fileId);
      var blob = file.getBlob();
      var ct = mime || (blob && typeof blob.getContentType === "function" ? blob.getContentType() : "") || "image/jpeg";
      var uri = "data:" + ct + ";base64," + Utilities.base64Encode(blob.getBytes());
      if (cache && uri.length <= EXAM_IMG_CACHE_MAX_LEN) {
        try { cache.put(cacheKey, uri, EXAM_CACHE_TTL_SEC); } catch (ignore) {}
      }
      return uri;
    } catch (ignore) {
      return "";
    }
  });
}

function deleteExamImagesFromDrive_(examId) {
  if (!examId) return 0;
  var folder = getExamImageFolder_();
  if (!folder || typeof folder.getFiles !== "function") return 0;
  var prefix = "ex_" + safeDriveIdPart_(examId) + "_";
  var trashed = 0;
  try {
    var it = folder.getFiles();
    while (it && it.hasNext()) {
      var f = it.next();
      if (f && typeof f.getName === "function" && f.getName().indexOf(prefix) === 0 && (!f.isTrashed || !f.isTrashed())) {
        f.setTrashed(true);
        trashed++;
      }
    }
  } catch (ignore) {}
  return trashed;
}

function buildExamMetaCell_(exam) {
  return "META:" + JSON.stringify({
    v: 1,
    mode: exam.mode || "cards",
    is_open: exam.is_open !== false,
    time_limit_min: Math.max(0, Number(exam.time_limit_min || 0)),
    entry_pin: String(exam.entry_pin || "").trim(),
    max_away_count: Math.max(0, Number(exam.max_away_count || 0)),
    score_mode: exam.score_mode || (exam.show_score_to_student === false ? "none" : "full"),
    question_count: Array.isArray(exam.questions) ? exam.questions.length : 0
  });
}

function saveExamToSheet_(exam, expectedOwner) {
  var sh = getOrCreateSheet_("Exams");
  var headers = ["exam_id", "owner_username", "owner_name", "title", "updated_at", "meta_json", "chunk_1"];
  var lastRow = sh.getLastRow();
  if (lastRow === 0) {
    sh.appendRow(headers);
    lastRow = 1;
  } else if (sh.getLastColumn() < headers.length || String(sh.getRange(1, 2).getValue()) !== "owner_username" || String(sh.getRange(1, 6).getValue()) !== "meta_json") {
    if (typeof sh.insertColumnsAfter === "function" && typeof sh.getMaxColumns === "function" && sh.getMaxColumns() < headers.length) {
      sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
    }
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

  var offloadedRes = offloadExamImagesToDrive_(exam);
  var storageExam = offloadedRes.exam;
  var jsonStr = JSON.stringify(storageExam);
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
    now,
    buildExamMetaCell_(exam)
  ].concat(chunks);

  if (targetRow === -1) {
    targetRow = lastRow + 1;
  } else {
    var maxCols = sh.getLastColumn();
    if (maxCols > rowValues.length) {
      for (var k = rowValues.length; k < maxCols; k++) rowValues.push("");
    }
  }
  if (typeof sh.insertColumnsAfter === "function" && typeof sh.getMaxColumns === "function" && rowValues.length > sh.getMaxColumns()) {
    sh.insertColumnsAfter(sh.getMaxColumns(), rowValues.length - sh.getMaxColumns());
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
      var parsed = hydrateExamImagesFromDrive_(JSON.parse(raw));
      writeExamCache_(examId, JSON.stringify(parsed));
      return parsed;
    }
  }
  return null;
}

function listExamsForUser_(username) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName("Exams");
  if (!sh) return [];
  var lastRow = sh.getLastRow();
  if (lastRow <= 1) return [];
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
  var tz = Session.getScriptTimeZone();
  var fmtDate = function (val) {
    return (Object.prototype.toString.call(val) === "[object Date]")
      ? Utilities.formatDate(val, tz, "yyyy-MM-dd HH:mm:ss")
      : String(val || "");
  };
  var metaCols = Math.min(6, Math.max(1, sh.getLastColumn()));
  var headRows = sh.getRange(2, 1, lastRow - 1, metaCols).getValues();
  var out = [];
  for (var r = headRows.length - 1; r >= 0; r--) {
    var hRow = headRows[r];
    var rowId = String(hRow[0] || "").trim();
    if (!rowId) continue;
    var colOwner = hRow.length >= 2 ? String(hRow[1] || "") : "";
    if (colOwner && colOwner !== username) continue;
    var col6 = hRow.length >= 6 ? String(hRow[5] || "").trim() : "";
    if (col6.indexOf("META:") === 0) {
      try {
        var meta = JSON.parse(col6.substring(5));
        out.push({
          id: rowId,
          title: String(hRow[3] || ""),
          mode: meta.mode || "cards",
          is_open: meta.is_open !== false,
          time_limit_min: Math.max(0, Number(meta.time_limit_min || 0)),
          entry_pin: String(meta.entry_pin || "").trim(),
          max_away_count: Math.max(0, Number(meta.max_away_count || 0)),
          score_mode: meta.score_mode || "full",
          question_count: Number(meta.question_count || 0),
          sub_count: resultCounts[rowId] || 0,
          updated_at: fmtDate(hRow[4])
        });
        continue;
      } catch (ignore) {}
    }
    var fullRow = sh.getRange(r + 2, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0];
    var chunkStart = findJsonStartCol_(fullRow);
    if (chunkStart === -1) continue;
    var raw = "";
    for (var c = chunkStart; c < fullRow.length; c++) {
      if (fullRow[c]) raw += String(fullRow[c]);
    }
    try {
      var ex = JSON.parse(raw);
      var owner = ex.owner_username || String(fullRow[1] || "");
      if (owner !== username) continue;
      var upd = chunkStart > 0 ? fullRow[chunkStart - 1] : fullRow[4];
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
        sub_count: resultCounts[ex.id] || 0,
        updated_at: fmtDate(upd)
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
      deleteExamImagesFromDrive_(examId);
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
    var isChoiceBlank = Boolean((item.choices || []).length);
    var textResult = q.type === "blanks" && !isChoiceBlank && q.text_grading
      ? matchTextAnswer_(picked[i], correct[i], q.text_grading) : null;
    var ratio = validLength ? (textResult ? textResult.ratio : (Boolean(norm) && accepted.indexOf(norm) !== -1 ? 1 : 0)) : 0;
    if (validLength && !textResult && !isChoiceBlank && ratio === 0 && picked[i] && correct[i]) {
      ratio = matchTextAnswer_(picked[i], correct[i], {
        ignore_spaces: false,
        ignore_case: true,
        allow_typos: false,
        normalized_credit: 100
      }).ratio;
    }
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

function splitDelimitedList_(raw, includeSpaces) {
  var text = String(raw == null ? "" : raw).normalize("NFKC").trim();
  if (!text) return [];
  // Treat dots as delimiters only when not inside a decimal number (3.14) and not a trailing period (apple.).
  var replaced = text.replace(/\./g, function (_m, offset, str) {
    var prev = offset > 0 ? str.charAt(offset - 1) : "";
    var next = offset + 1 < str.length ? str.charAt(offset + 1) : "";
    if (!next) return ".";
    if (/\d/.test(prev) && /\d/.test(next)) return ".";
    return "\u0000";
  });
  replaced = replaced.replace(/[,/;·、\r\n]+/g, "\u0000");
  if (includeSpaces) replaced = replaced.replace(/\s+/g, "\u0000");
  return replaced.split("\u0000").map(function (s) { return s.trim(); }).filter(Boolean);
}

function splitAnswerList_(raw) {
  return splitDelimitedList_(raw, false);
}

function splitPickedByPunct_(raw) {
  return splitDelimitedList_(raw, false);
}

function splitPickedByAll_(raw) {
  return splitDelimitedList_(raw, true);
}

function matchSingleTextItem_(input, answer, p) {
  var base = function (s) { return String(s == null ? "" : s).normalize("NFKC").trim(); };
  var normalize = function (s) { s = base(s); if (p.ignore_case) s = s.toLowerCase(); return p.ignore_spaces ? s.replace(/\s+/g, "") : s; };
  input = base(input);
  answer = base(answer);
  if (!input || !answer) return { ratio: 0, kind: "incorrect" };
  if (input === answer) return { ratio: 1, kind: "exact" };
  var a = normalize(input), b = normalize(answer);
  if (a === b) return { ratio: p.normalized_credit / 100, kind: "normalized" };
  if (!p.allow_typos || !a || !b) return { ratio: 0, kind: "incorrect" };
  // Only letter edits are spelling errors. Preserve numbers, punctuation, word count and order.
  var left = input.split(/\s+/), right = answer.split(/\s+/);
  if (left.length !== right.length) return { ratio: 0, kind: "incorrect" };
  if (!p.ignore_spaces && JSON.stringify(input.match(/\s+/g) || []) !== JSON.stringify(answer.match(/\s+/g) || [])) return { ratio: 0, kind: "incorrect" };
  var leftWords = left.map(normalize), rightWords = right.map(normalize);
  if (JSON.stringify(leftWords) !== JSON.stringify(rightWords) && JSON.stringify(leftWords.slice().sort()) === JSON.stringify(rightWords.slice().sort())) return { ratio: 0, kind: "incorrect" };
  var edits = 0;
  for (var i = 0; i < left.length; i++) {
    var x = normalize(left[i]), y = normalize(right[i]);
    if (x === y) continue;
    if (!p.ignore_case && x.replace(/[^A-Z]/g, "") !== y.replace(/[^A-Z]/g, "")) return { ratio: 0, kind: "incorrect" };
    if (x.replace(/[A-Za-z가-힣]/g, "") !== y.replace(/[A-Za-z가-힣]/g, "") || !/[A-Za-z가-힣]/.test(x) || y.length < 4 || x.length < 3) return { ratio: 0, kind: "incorrect" };
    edits += spellingDistance_(x, y, p.max_typos);
    if (edits > p.max_typos) return { ratio: 0, kind: "incorrect" };
  }
  if (edits > 0 && edits <= p.max_typos) return { ratio: p.typo_credit / 100, kind: "typo" };
  return { ratio: 0, kind: "incorrect" };
}

function matchFlexibleList_(input, answer, p) {
  var expectedItems = splitAnswerList_(answer);
  if (!expectedItems.length) return { ratio: 0, kind: "incorrect" };
  var pickedItems = null;
  if (expectedItems.length >= 2) {
    var byPunct = splitPickedByPunct_(input);
    if (byPunct.length === expectedItems.length) {
      pickedItems = byPunct;
    } else {
      var byAll = splitPickedByAll_(input);
      if (byAll.length === expectedItems.length) pickedItems = byAll;
    }
  } else {
    var singlePickedPunct = splitPickedByPunct_(input);
    var answerSpaces = String(answer || "").normalize("NFKC").trim().split(/\s+/).filter(Boolean);
    if (singlePickedPunct.length >= 2 && answerSpaces.length === singlePickedPunct.length) {
      expectedItems = answerSpaces;
      pickedItems = singlePickedPunct;
    }
  }
  if (!pickedItems || pickedItems.length !== expectedItems.length) {
    return { ratio: 0, kind: "incorrect" };
  }
  var minRatio = 1;
  var worstKind = "exact";
  for (var i = 0; i < expectedItems.length; i++) {
    var res = matchSingleTextItem_(pickedItems[i], expectedItems[i], p);
    if (res.ratio <= 0) return { ratio: 0, kind: "incorrect" };
    if (res.ratio < minRatio) {
      minRatio = res.ratio;
      worstKind = res.kind;
    } else if (worstKind === "exact" && res.kind !== "exact") {
      worstKind = res.kind;
    }
  }
  return { ratio: minRatio, kind: worstKind };
}

function matchTextAnswer_(picked, correct, policyInput) {
  var p = textGradingPolicy_(policyInput);
  var base = function (s) { return String(s == null ? "" : s).normalize("NFKC").trim(); };
  var input = base(picked), alternatives = String(correct || "").split("|").map(base).filter(Boolean);
  if (!input) return { ratio: 0, kind: "incorrect" };
  var best = { ratio: 0, kind: "incorrect" };
  alternatives.forEach(function (answer) {
    var singleRes = matchSingleTextItem_(input, answer, p);
    if (singleRes.ratio > best.ratio || (singleRes.ratio === best.ratio && singleRes.kind === "exact")) {
      best = singleRes;
    }
    if (best.kind === "exact") return;
    var listRes = matchFlexibleList_(input, answer, p);
    if (listRes.ratio > best.ratio || (listRes.ratio === best.ratio && listRes.kind === "exact" && best.kind !== "exact")) {
      best = listRes;
    }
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
        var aArr = splitAnswerList_(correctRaw);
        if (aArr.length <= 1) {
          var spaceCorrect = String(correctRaw || "").normalize("NFKC").trim().split(/\s+/).filter(Boolean);
          if (spaceCorrect.length >= 2) aArr = spaceCorrect;
        }
        var pickedPunct = splitPickedByPunct_(picked);
        var pArr = pickedPunct;
        var hasInnerSpaces = aArr.some(function (item) { return /\s/.test(item); });
        if (!hasInnerSpaces && aArr.length >= 2 && pickedPunct.length !== aArr.length) {
          var pickedAll = splitPickedByAll_(picked);
          if (pickedAll.length === aArr.length) pArr = pickedAll;
        }
        var normSet = function (arr) {
          return arr.map(function (s) { return s.replace(/\s+/g, " ").trim().toLowerCase(); }).filter(Boolean).sort();
        };
        var pSorted = normSet(pArr), aSorted = normSet(aArr);
        isCorrect = pSorted.length > 0 && JSON.stringify(pSorted) === JSON.stringify(aSorted);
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
      if (!isCorrect && picked && correctRaw) {
        var flexRes = matchTextAnswer_(picked, correctRaw, {
          ignore_spaces: false,
          ignore_case: true,
          allow_typos: false,
          normalized_credit: 100
        });
        isCorrect = flexRes.ratio === 1;
      }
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

function readResultSheetSnapshot_(examId, sheetOpt) {
  var sh = sheetOpt || findResultSheetCached_(examId);
  if (!sh) return { sheet: null, headers: [], values: [] };
  var lastRow = sh.getLastRow();
  if (lastRow <= 0) return { sheet: sh, headers: [], values: [] };
  var lastCol = Math.max(1, sh.getLastColumn());
  var values = sh.getRange(1, 1, lastRow, lastCol).getValues();
  return {
    sheet: sh,
    headers: values[0].map(function (h) { return String(h); }),
    values: values
  };
}

function inspectSubmissionSnapshot_(snapshot, grade, classNum, studentNum, submissionId, subDigest, checkIdentityDuplicate) {
  var values = (snapshot && snapshot.values) || [];
  var headers = (snapshot && snapshot.headers) || [];
  if (values.length <= 1 || !headers.length) return { status: "new" };

  var idIdx = headers.indexOf("_제출ID");
  var hashIdx = headers.indexOf("_답안해시");
  var respIdx = headers.indexOf("_응답JSON");
  var timeIdx = headers.indexOf("제출시각");
  var gIdx = headers.indexOf("학년");
  var cIdx = headers.indexOf("반");
  var nIdx = headers.indexOf("번호");

  if (submissionId && idIdx >= 0) {
    for (var r = 1; r < values.length; r++) {
      if (String(values[r][idIdx] || "") === submissionId) {
        var existingHash = hashIdx >= 0 ? String(values[r][hashIdx] || "") : "";
        if (existingHash && subDigest && existingHash === subDigest) {
          var tz = Session.getScriptTimeZone();
          var rawTime = timeIdx >= 0 ? values[r][timeIdx] : "";
          var fmtTime = (rawTime instanceof Date) ? Utilities.formatDate(rawTime, tz, "yyyy-MM-dd HH:mm:ss") : String(rawTime || "");
          return {
            status: "replay",
            respJson: respIdx >= 0 ? String(values[r][respIdx] || "") : "",
            submittedAt: fmtTime
          };
        }
        return { status: "conflict" };
      }
    }
  }

  if (checkIdentityDuplicate && grade && classNum && studentNum && gIdx >= 0 && cIdx >= 0 && nIdx >= 0) {
    for (var r2 = 1; r2 < values.length; r2++) {
      if (
        String(values[r2][gIdx]).trim() === grade &&
        String(values[r2][cIdx]).trim() === classNum &&
        String(values[r2][nIdx]).trim() === studentNum
      ) {
        return { status: "duplicate" };
      }
    }
  }
  return { status: "new" };
}

function hasDuplicateSubmission_(examId, grade, classNum, studentNum, sheetOpt) {
  if (!grade || !classNum || !studentNum) return false;
  var snap = readResultSheetSnapshot_(examId, sheetOpt);
  return inspectSubmissionSnapshot_(snap, grade, classNum, studentNum, "", "", true).status === "duplicate";
}

function formatDurationText_(secInput) {
  var sec = Math.max(0, Math.round(Number(secInput || 0)));
  if (sec <= 0) return "-";
  var m = Math.floor(sec / 60);
  var s = sec % 60;
  return m > 0 ? (m + "분 " + s + "초") : (s + "초");
}

function buildResultSheetName_(exam) {
  var ownerPart = String(exam.owner_name || exam.owner_username || "")
    .replace(/[\\/?*\[\]:]/g, "")
    .trim()
    .substring(0, 8);
  var cleanTitle = String(exam.title || "시험")
    .replace(/[\\/?*\[\]:]/g, " ")
    .trim()
    .substring(0, 14);
  return ownerPart
    ? ("결과_" + ownerPart + "_" + cleanTitle + "_" + exam.id)
    : ("결과_" + cleanTitle + "_" + exam.id);
}

function buildResultRowData_(exam, payload, gradeRes, submittedAt, submissionId, subDigest, respObj) {
  var qs = exam.questions || [];
  var awayCount = Math.max(0, Number(payload.away_count || 0));
  var awaySec = Math.max(0, Number(payload.away_seconds || 0));
  var awayText = awayCount > 0 ? (awayCount + "회 (" + awaySec + "초)") : "0회";
  var elapsedText = formatDurationText_(payload.elapsed_seconds);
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
  var extraCols = [];
  if (submissionId) {
    cellByName["_제출ID"] = submissionId;
    extraCols.push("_제출ID");
  }
  if (subDigest) {
    cellByName["_답안해시"] = subDigest;
    extraCols.push("_답안해시");
  }
  if (respObj) {
    var respStr = JSON.stringify(respObj);
    if (respStr.length <= 45000) {
      cellByName["_응답JSON"] = respStr;
      extraCols.push("_응답JSON");
    }
  }
  if (payload && payload.answers && typeof payload.answers === "object") {
    var origAnsStr = JSON.stringify(payload.answers);
    if (origAnsStr.length <= 45000) {
      cellByName["_원본답안JSON"] = origAnsStr;
      extraCols.push("_원본답안JSON");
    }
  }
  if (gradeRes.pending_count) {
    var record = reviewRecordCells_(gradeRes, submissionId || Utilities.getUuid());
    Object.keys(record).forEach(function (key) {
      cellByName[key] = record[key];
      if (extraCols.indexOf(key) < 0) extraCols.push(key);
    });
  }
  for (var j = 0; j < gradeRes.details.length; j++) {
    var d = gradeRes.details[j];
    cellByName[d.num + "번"] = resultQuestionCell_(d);
  }
  return { cellByName: cellByName, extraCols: extraCols, questionCount: qs.length };
}

function appendResultRowSnapshot_(exam, payload, gradeRes, submittedAt, snapshot, submissionId, subDigest, respObj) {
  var sh = (snapshot && snapshot.sheet) || null;
  if (!sh) {
    sh = getOrCreateSheet_(buildResultSheetName_(exam));
    writeResultSheetNameCache_(exam.id, sh.getName());
  }
  var rowData = buildResultRowData_(exam, payload, gradeRes, submittedAt, submissionId, subDigest, respObj);
  var qs = exam.questions || [];
  var existingValues = (snapshot && snapshot.sheet === sh && Array.isArray(snapshot.values)) ? snapshot.values : [];
  var headers;
  var isNewSheet = existingValues.length === 0 && sh.getLastRow() === 0;
  if (isNewSheet) {
    headers = ["제출시각", "학년", "반", "번호", "풀이시간", "화면이탈", "득점", "만점", "100점환산", "채점상태"];
    for (var i = 0; i < qs.length; i++) headers.push(qs[i].num + "번");
    ["_제출ID", "_답안해시", "_응답JSON", "_원본답안JSON"].concat(rowData.extraCols).forEach(function (col) {
      if (headers.indexOf(col) < 0) headers.push(col);
    });
    if (headers.length > sh.getMaxColumns()) {
      sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
    }
    var newRow = headers.map(function (colName) {
      return rowData.cellByName.hasOwnProperty(colName) ? rowData.cellByName[colName] : "";
    });
    sh.getRange(1, 1, 2, headers.length).setValues([headers, newRow]);
    sh.getRange(1, 1, 1, headers.length).setFontWeight("bold").setBackground("#1E3A5F").setFontColor("#FFFFFF");
    sh.setFrozenRows(1);
    return;
  }

  headers = (snapshot && snapshot.headers && snapshot.headers.length)
    ? snapshot.headers.slice()
    : sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(function (h) { return String(h); });
  var neededCols = ["풀이시간", "화면이탈", "채점상태"].concat(rowData.extraCols);
  for (var qi = 0; qi < qs.length; qi++) neededCols.push(qs[qi].num + "번");
  headers = ensureResultColumns_(sh, neededCols, headers);
  var nextRowNum = existingValues.length > 0 ? existingValues.length + 1 : sh.getLastRow() + 1;
  var row = headers.map(function (colName) {
    return rowData.cellByName.hasOwnProperty(colName) ? rowData.cellByName[colName] : "";
  });
  sh.getRange(nextRowNum, 1, 1, headers.length).setValues([row]);
}

function appendResultRow_(exam, payload, gradeRes, submittedAt, sheetOpt) {
  var snap = readResultSheetSnapshot_(exam.id, sheetOpt || null);
  appendResultRowSnapshot_(exam, payload, gradeRes, submittedAt, snap, sanitizeSubmissionId_(payload && payload.submission_id), "", null);
}

function resultQuestionCell_(d) {
  return (d.pending ? "보류" : d.is_correct ? "O" : d.earned > 0 ? "△" : "X") + " (" + (d.picked || "미응답") + ")" +
    (!d.pending && d.review_required ? " · " + d.earned + "/" + d.points + "점 (교사 확정)" : d.earned > 0 && !d.is_correct ? " · " + d.earned + "/" + d.points + "점" : "");
}
function ensureResultColumns_(sh, names, existingHeaders) {
  var headers = Array.isArray(existingHeaders)
    ? existingHeaders.slice()
    : sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  var missing = [];
  names.forEach(function (name) {
    if (headers.indexOf(name) < 0 && missing.indexOf(name) < 0) missing.push(name);
  });
  if (!missing.length) return headers;
  var startCol = headers.length + 1;
  var needMax = headers.length + missing.length;
  if (needMax > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), needMax - sh.getMaxColumns());
  headers = headers.concat(missing);
  sh.getRange(1, startCol, 1, missing.length).setValues([missing]);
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
  var jsonCols = [];
  for (var ci = 0; ci < headers.length; ci++) {
    if (/^_검토JSON\d+$/.test(String(headers[ci]))) jsonCols.push(ci);
  }
  if (!jsonCols.length) return [];
  return values.slice(1).filter(function (row) {
    if (!row[idIndex]) return false;
    for (var k = 0; k < jsonCols.length; k++) {
      if (String(row[jsonCols[k]] || "").trim()) return true;
    }
    return false;
  }).map(function (row) {
    var student = ["학년", "반", "번호"].map(function (name) { return String(row[headers.indexOf(name)] || ""); }).join(" / ");
    try {
      var grade = readReviewRecord_(headers, row);
      return { submission_id: String(row[idIndex]), student: student, revision: grade.revision || 0,
        details: grade.details.filter(function (d) { return d.review_required; }) };
    } catch (error) { return { submission_id: String(row[idIndex]), student: student, details: [], error: "문장형 검토 기록을 읽지 못했습니다. 시트의 검토 기록을 확인해 주세요." }; }
  });
}

function deleteSubmissionRecord_(exam, payload) {
  var sh = findResultSheetCached_(exam.id);
  if (!sh || sh.getLastRow() <= 1) return { ok: false, error: "삭제할 제출 기록을 찾지 못했습니다." };
  var tz = Session.getScriptTimeZone();
  var values = sh.getDataRange().getValues();
  var headers = values[0].map(function (h) { return String(h); });
  var idIdx = headers.indexOf("_제출ID");
  var timeIdx = headers.indexOf("제출시각");
  var gIdx = headers.indexOf("학년");
  var cIdx = headers.indexOf("반");
  var nIdx = headers.indexOf("번호");

  var targetSubId = String(payload.submission_id || "").trim();
  var targetTime = String(payload.submitted_at || "").trim();
  var targetGrade = String(payload.grade || "").trim();
  var targetClass = String(payload.class_num || "").trim();
  var targetNum = String(payload.student_num || "").trim();

  var fmtTime = function (cell) {
    return (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd HH:mm:ss") : String(cell || "").trim();
  };

  var matches = [];
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var rowSubId = idIdx >= 0 ? String(row[idIdx] || "").trim() : "";
    var rowTime = timeIdx >= 0 ? fmtTime(row[timeIdx]) : "";
    var rowGrade = gIdx >= 0 ? String(row[gIdx] || "").trim() : "";
    var rowClass = cIdx >= 0 ? String(row[cIdx] || "").trim() : "";
    var rowNum = nIdx >= 0 ? String(row[nIdx] || "").trim() : "";

    if (targetSubId && idIdx >= 0) {
      if (rowSubId === targetSubId) {
        if (targetGrade && rowGrade !== targetGrade) continue;
        if (targetClass && rowClass !== targetClass) continue;
        if (targetNum && rowNum !== targetNum) continue;
        matches.push({ rowIndex: r, submission_id: rowSubId, submitted_at: rowTime, grade: rowGrade, class_num: rowClass, student_num: rowNum });
      }
    } else if (targetTime && targetGrade && targetClass && targetNum) {
      if (rowTime === targetTime && rowGrade === targetGrade && rowClass === targetClass && rowNum === targetNum) {
        matches.push({ rowIndex: r, submission_id: rowSubId, submitted_at: rowTime, grade: rowGrade, class_num: rowClass, student_num: rowNum });
      }
    }
  }

  if (!matches.length) {
    return { ok: false, error: "일치하는 학생 제출 기록을 찾을 수 없습니다. (이미 삭제되었을 수 있습니다.)" };
  }
  if (matches.length > 1) {
    return { ok: false, error: "동일한 제출 기록이 여러 건 확인되어 자동 삭제를 중단했습니다. 스프레드시트에서 직접 확인해 주세요." };
  }

  var target = matches[0];
  sh.deleteRow(target.rowIndex + 1);
  if (target.submission_id) invalidateSubmissionCache_(exam.id, target.submission_id);
  return {
    ok: true,
    deleted_student: {
      submission_id: target.submission_id,
      submitted_at: target.submitted_at,
      grade: target.grade,
      class_num: target.class_num,
      student_num: target.student_num
    }
  };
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

function extractPickedFromResultCell_(cellText) {
  var s = String(cellText == null ? "" : cellText).trim();
  if (!s) return "";
  var openIdx = s.indexOf(" (");
  if (openIdx < 0) return "";
  var stripped = s.replace(/\s*·\s*[\d.]+(?:\/[\d.]+)?점(?:\s*\(교사 확정\))?$/, "");
  if (stripped.charAt(stripped.length - 1) !== ")") return "";
  var inner = stripped.substring(openIdx + 2, stripped.length - 1);
  return inner === "미응답" ? "" : inner;
}

function extractStructuredFromFormatted_(q, rawText) {
  var items = q.response_items || [];
  var s = String(rawText == null ? "" : rawText).trim();
  if (!items.length || !s) return items.map(function () { return ""; });
  var segs = s.split(" / ");
  if (segs.length !== items.length) {
    return answerParts_(s);
  }
  return items.map(function (item, idx) {
    var seg = String(segs[idx] || "").trim();
    var prefix = String(item.label || "답 " + (idx + 1)) + " ";
    if (seg.indexOf(prefix) === 0) {
      seg = seg.substring(prefix.length).trim();
    }
    if (!seg || seg === "미응답") return "";
    if (q.type === "matching") {
      var colonIdx = seg.indexOf(": ");
      if (colonIdx > 0) {
        var optList = (item.choices && item.choices.length) ? item.choices : (q.choices || []);
        var optText = seg.substring(colonIdx + 2).trim();
        var optIdx = optList.map(function (v) { return String(v).normalize("NFKC").trim().toLowerCase(); }).indexOf(optText.normalize("NFKC").toLowerCase());
        if (optIdx >= 0) return String(optIdx + 1);
        return optText;
      }
    }
    return seg;
  });
}

function extractRowAnswersForRegrade_(exam, headers, row) {
  var oldReview = null;
  var hasReviewCell = headers.some(function (h, ci) {
    return /^_검토JSON\d+$/.test(String(h)) && String(row[ci] || "").trim() !== "";
  });
  if (hasReviewCell) {
    try { oldReview = readReviewRecord_(headers, row); } catch (ignore) {}
  }

  var oldResp = null;
  var respIdx = headers.indexOf("_응답JSON");
  if (respIdx >= 0 && String(row[respIdx] || "").trim()) {
    try { oldResp = JSON.parse(String(row[respIdx])); } catch (ignore) {}
  }

  var origAnswers = null;
  var origIdx = headers.indexOf("_원본답안JSON");
  if (origIdx >= 0 && String(row[origIdx] || "").trim()) {
    try {
      var parsedOrig = JSON.parse(String(row[origIdx]));
      if (parsedOrig && typeof parsedOrig === "object" && !Array.isArray(parsedOrig)) {
        origAnswers = parsedOrig;
      }
    } catch (ignore) {}
  }

  var respByNum = {};
  if (oldResp && Array.isArray(oldResp.details)) {
    oldResp.details.forEach(function (d) {
      if (d && d.num != null) respByNum[String(d.num)] = d;
    });
  }
  var reviewByNum = {};
  if (oldReview && Array.isArray(oldReview.details)) {
    oldReview.details.forEach(function (d) {
      if (d && d.num != null) reviewByNum[String(d.num)] = d;
    });
  }

  var answers = {};
  var hasAnySource = Boolean(origAnswers || oldResp || oldReview);
  var qs = exam.questions || [];
  for (var i = 0; i < qs.length; i++) {
    var q = qs[i];
    var key = String(q.num);
    if (origAnswers && Object.prototype.hasOwnProperty.call(origAnswers, key)) {
      answers[key] = origAnswers[key];
      continue;
    }
    var detail = respByNum[key] || reviewByNum[key] || null;
    var colIdx = headers.indexOf(key + "번");
    var cellRaw = colIdx >= 0 ? String(row[colIdx] || "") : "";
    if (colIdx >= 0 && cellRaw.trim()) hasAnySource = true;

    var isCompoundSentence = q.type !== "sentence" && (q.response_items || []).some(function (item) { return item.type === "sentence"; });
    if (structuredQuestion_(q) || isCompoundSentence) {
      if (detail && Array.isArray(detail.parts)) {
        answers[key] = detail.parts.map(function (pt) { return String(pt && pt.picked != null ? pt.picked : ""); });
      } else {
        var rawFmt = (detail && detail.picked != null) ? String(detail.picked) : extractPickedFromResultCell_(cellRaw);
        answers[key] = extractStructuredFromFormatted_(q, rawFmt);
      }
    } else if (detail && detail.picked != null) {
      answers[key] = String(detail.picked);
    } else if (colIdx >= 0) {
      answers[key] = extractPickedFromResultCell_(cellRaw);
    } else {
      answers[key] = "";
    }
  }

  return {
    hasAnySource: hasAnySource,
    answers: answers,
    oldReview: oldReview,
    oldResp: oldResp
  };
}

function regradeExamSheet_(exam) {
  if (!exam || !exam.id) return { ok: false, error: "시험 정보가 올바르지 않습니다." };
  var sh = findResultSheetByExamId_(exam.id);
  if (!sh || sh.getLastRow() <= 1) {
    return { ok: true, exam_id: exam.id, title: exam.title || "", total: 0, updated: 0, unchanged: 0, skipped: 0 };
  }
  var tz = Session.getScriptTimeZone();
  var values = sh.getDataRange().getValues();
  var headers = values[0].map(function (h) { return String(h); });
  var qs = exam.questions || [];
  var neededCols = ["득점", "만점", "100점환산", "채점상태"];
  for (var qi = 0; qi < qs.length; qi++) neededCols.push(qs[qi].num + "번");
  var hasSentence = qs.some(function (q) {
    return q.type === "sentence" || (q.response_items || []).some(function (it) { return it.type === "sentence"; });
  });
  headers = ensureResultColumns_(sh, neededCols, headers);

  var idIdx = headers.indexOf("_제출ID");
  var timeIdx = headers.indexOf("제출시각");
  var respIdx = headers.indexOf("_응답JSON");
  var scoreColIdx = headers.indexOf("득점");
  var possibleColIdx = headers.indexOf("만점");
  var pctColIdx = headers.indexOf("100점환산");
  var statusColIdx = headers.indexOf("채점상태");

  var total = Math.max(0, values.length - 1);
  var updated = 0;
  var unchanged = 0;
  var skipped = 0;

  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var extracted = extractRowAnswersForRegrade_(exam, headers, row);
    if (!extracted.hasAnySource) {
      skipped++;
      continue;
    }

    var newGrade = gradeSubmission_(exam, extracted.answers);
    var oldReview = extracted.oldReview;
    if (oldReview && Array.isArray(oldReview.details)) {
      var oldRevMap = {};
      oldReview.details.forEach(function (od) {
        if (od && od.num != null) oldRevMap[String(od.num)] = od;
      });
      newGrade.details.forEach(function (d) {
        var od = oldRevMap[String(d.num)];
        if (d.review_required && od && od.review_required && od.pending === false) {
          var preservedScore = Number(od.earned || 0);
          if (!isFinite(preservedScore) || preservedScore < 0) preservedScore = 0;
          if (preservedScore > d.points) preservedScore = d.points;
          d.earned = Math.round(preservedScore * 1000000) / 1000000;
          d.is_correct = d.earned === d.points;
          d.pending = false;
          d.review_comment = od.review_comment || "";
        }
      });
      newGrade.pending_count = newGrade.details.filter(function (item) { return Boolean(item.pending); }).length;
      newGrade.total_earned = Math.round(newGrade.details.reduce(function (sum, item) {
        return sum + (item.pending ? 0 : Number(item.earned || 0));
      }, 0) * 1000000) / 1000000;
      if (typeof oldReview.revision === "number") {
        newGrade.revision = oldReview.revision;
      }
    }

    var rowSubId = idIdx >= 0 ? String(row[idIdx] || "").trim() : "";
    var reviewRec = null;
    if (hasSentence || newGrade.details.some(function (d) { return d.review_required; })) {
      reviewRec = reviewRecordCells_(newGrade, rowSubId || Utilities.getUuid());
      var revCols = Object.keys(reviewRec).filter(function (k) { return /^_검토JSON\d+$/.test(k); });
      if (revCols.length) headers = ensureResultColumns_(sh, revCols, headers);
    }

    var newRow = row.slice();
    while (newRow.length < headers.length) newRow.push("");
    var oldPadded = row.slice();
    while (oldPadded.length < headers.length) oldPadded.push("");

    var pct = newGrade.total_possible > 0
      ? Math.round((newGrade.total_earned / newGrade.total_possible) * 1000) / 10
      : 0;
    newRow[scoreColIdx] = newGrade.pending_count ? "미확정 (확정분 " + newGrade.total_earned + "점)" : newGrade.total_earned;
    newRow[possibleColIdx] = newGrade.total_possible;
    newRow[pctColIdx] = newGrade.pending_count ? "" : pct;
    newRow[statusColIdx] = newGrade.pending_count ? "검토 대기 " + newGrade.pending_count + "문항" : "채점 완료";

    newGrade.details.forEach(function (d) {
      var ci = headers.indexOf(d.num + "번");
      if (ci >= 0) newRow[ci] = resultQuestionCell_(d);
    });

    if (reviewRec) {
      headers.forEach(function (h, hi) {
        if (/^_검토JSON\d+$/.test(h)) newRow[hi] = reviewRec[h] || "";
      });
    }

    if (respIdx >= 0) {
      var subTime = timeIdx >= 0 ? row[timeIdx] : "";
      var subTimeStr = (Object.prototype.toString.call(subTime) === "[object Date]")
        ? Utilities.formatDate(subTime, tz, "yyyy-MM-dd HH:mm:ss")
        : String(subTime || (extracted.oldResp && extracted.oldResp.submitted_at) || "");
      var updatedResp = buildSubmitResponse_(exam, newGrade, subTimeStr, rowSubId);
      var updatedRespStr = JSON.stringify(updatedResp);
      if (updatedRespStr.length <= 45000) {
        newRow[respIdx] = updatedRespStr;
      }
    }

    var changed = false;
    for (var ci = 0; ci < headers.length; ci++) {
      if (String(oldPadded[ci] == null ? "" : oldPadded[ci]) !== String(newRow[ci] == null ? "" : newRow[ci])) {
        changed = true;
        break;
      }
    }

    if (changed) {
      if (reviewRec && oldReview && typeof oldReview.revision === "number") {
        newGrade.revision = oldReview.revision + 1;
        reviewRec = reviewRecordCells_(newGrade, rowSubId || Utilities.getUuid());
        var bumpCols = Object.keys(reviewRec).filter(function (k) { return /^_검토JSON\d+$/.test(k); });
        if (bumpCols.length) {
          headers = ensureResultColumns_(sh, bumpCols, headers);
          while (newRow.length < headers.length) newRow.push("");
        }
        headers.forEach(function (h, hi) {
          if (/^_검토JSON\d+$/.test(h)) newRow[hi] = reviewRec[h] || "";
        });
      }
      sh.getRange(r + 1, 1, 1, headers.length).setValues([newRow]);
      if (rowSubId) invalidateSubmissionCache_(exam.id, rowSubId);
      updated++;
    } else {
      unchanged++;
    }
  }

  return {
    ok: true,
    exam_id: exam.id,
    title: exam.title || "",
    total: total,
    updated: updated,
    unchanged: unchanged,
    skipped: skipped
  };
}

function regradeAllExamSheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName("Exams");
  if (!sh || sh.getLastRow() <= 1) {
    var emptySummary = { ok: true, exam_count: 0, total: 0, updated: 0, unchanged: 0, skipped: 0, exams: [] };
    Logger.log(JSON.stringify(emptySummary));
    return emptySummary;
  }
  var data = sh.getDataRange().getValues();
  var summary = { ok: true, exam_count: 0, total: 0, updated: 0, unchanged: 0, skipped: 0, exams: [] };
  for (var r = 1; r < data.length; r++) {
    var chunkStart = findJsonStartCol_(data[r]);
    if (chunkStart === -1) continue;
    var raw = "";
    for (var c = chunkStart; c < data[r].length; c++) {
      if (data[r][c]) raw += String(data[r][c]);
    }
    try {
      var ex = JSON.parse(raw);
      if (!ex || !ex.id) continue;
      if (!findResultSheetByExamId_(ex.id)) continue;
      var res = regradeExamSheet_(ex);
      summary.exam_count++;
      summary.total += Number(res.total || 0);
      summary.updated += Number(res.updated || 0);
      summary.unchanged += Number(res.unchanged || 0);
      summary.skipped += Number(res.skipped || 0);
      summary.exams.push(res);
    } catch (err) {
      summary.exams.push({ ok: false, row: r + 1, error: String(err && err.message ? err.message : err) });
    }
  }
  Logger.log(JSON.stringify(summary));
  return summary;
}

function migrateExamsToMetaAndDrive() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName("Exams");
  if (!sh || sh.getLastRow() <= 1) {
    var emptyRes = { ok: true, total: 0, migrated: 0, skipped: 0 };
    Logger.log(JSON.stringify(emptyRes));
    return emptyRes;
  }
  var lastRow = sh.getLastRow();
  var maxCols = Math.max(1, sh.getLastColumn());
  var folderAvailable = Boolean(getExamImageFolder_());
  var total = Math.max(0, lastRow - 1);
  var migrated = 0;
  var skipped = 0;

  for (var r = 2; r <= lastRow; r++) {
    var row = sh.getRange(r, 1, 1, maxCols).getValues()[0];
    var col6 = row.length >= 6 ? String(row[5] || "").trim() : "";
    var hasMeta = col6.indexOf("META:") === 0;
    var chunkStart = findJsonStartCol_(row);
    if (chunkStart === -1) {
      skipped++;
      continue;
    }
    var raw = "";
    for (var c = chunkStart; c < row.length; c++) {
      if (row[c]) raw += String(row[c]);
    }
    try {
      var ex = JSON.parse(raw);
      if (!ex || !ex.id) {
        skipped++;
        continue;
      }
      if (!ex.owner_username && row.length >= 2 && row[1]) {
        ex.owner_username = String(row[1]);
      }
      if (!ex.owner_name && row.length >= 3 && row[2]) {
        ex.owner_name = String(row[2]);
      }
      var needsDrive = folderAvailable && examHasInlineOffloadableImage_(ex);
      if (hasMeta && !needsDrive) {
        skipped++;
        continue;
      }
      saveExamToSheet_(ex);
      migrated++;
    } catch (ignore) {
      skipped++;
    }
  }

  var summary = { ok: true, total: total, migrated: migrated, skipped: skipped };
  Logger.log(JSON.stringify(summary));
  return summary;
}

function cleanMatchingLayout_(layout) {
  if(!layout || typeof layout!=="object")return null;
  function point(p) {return p && typeof p.x==="number" && isFinite(p.x) && typeof p.y==="number" && isFinite(p.y)?{x:Math.max(13,Math.min(87,p.x)),y:Math.max(8,Math.min(92,p.y))}:null;}
  return {chain:layout.chain===true,direction:layout.direction==="vertical"?"vertical":"horizontal",sources:Array.isArray(layout.sources)?layout.sources.slice(0,30).map(point):[],targets:Array.isArray(layout.targets)?layout.targets.slice(0,30).map(function(items){return Array.isArray(items)?items.slice(0,30).map(point):[];}):[]};
}

function cleanOverlayLayout_(overlay) {
  if (!overlay || typeof overlay !== "object") return null;
  var clamp = function (v, lo, hi, fallback) {
    var n = Number(v);
    return isFinite(n) ? Math.round(Math.max(lo, Math.min(hi, n)) * 100) / 100 : fallback;
  };
  var allowedKinds = ["text", "textarea", "select", "choice", "ox", "ox_option"];
  var slots = Array.isArray(overlay.slots) ? overlay.slots.slice(0, 60).map(function (s) {
    if (!s || typeof s !== "object") return null;
    var kind = allowedKinds.indexOf(s.kind) >= 0 ? s.kind : "text";
    var partNum = Number(s.part);
    var optNum = Number(s.option);
    return {
      page: Math.max(1, Math.min(50, Math.round(Number(s.page) || 1))),
      x: clamp(s.x, 0, 99, 10),
      y: clamp(s.y, 0, 99, 10),
      w: clamp(s.w, 1.5, 100, 12),
      h: clamp(s.h, 1.5, 100, 4),
      kind: kind,
      part: (isFinite(partNum) && partNum >= 0) ? Math.floor(partNum) : 0,
      option: isFinite(optNum) ? Math.max(-1, Math.min(30, Math.floor(optNum))) : -1
    };
  }).filter(Boolean) : [];
  var matching = null;
  if (overlay.matching && typeof overlay.matching === "object") {
    var pt = function (p) {
      if (!p || typeof p.x !== "number" || !isFinite(p.x) || typeof p.y !== "number" || !isFinite(p.y)) return null;
      return { x: clamp(p.x, 1, 99, 50), y: clamp(p.y, 1, 99, 50) };
    };
    var ptOut = function (p) {
      var base = pt(p);
      if (!base) return null;
      if (typeof p.outX === "number" && isFinite(p.outX) && typeof p.outY === "number" && isFinite(p.outY)) {
        base.outX = clamp(p.outX, 1, 99, base.x);
        base.outY = clamp(p.outY, 1, 99, base.y);
      }
      return base;
    };
    matching = {
      page: Math.max(1, Math.min(50, Math.round(Number(overlay.matching.page) || 1))),
      source: pt(overlay.matching.source),
      targets: Array.isArray(overlay.matching.targets) ? overlay.matching.targets.slice(0, 10).map(function (stage) {
        return Array.isArray(stage) ? stage.slice(0, 30).map(ptOut) : [];
      }) : []
    };
  }
  if (!slots.length && !matching) return null;
  var res = { slots: slots, matching: matching };
  if (overlay.choice_grid && typeof overlay.choice_grid === "object") {
    res.choice_grid = {
      rows: Math.max(1, Math.min(10, Math.round(Number(overlay.choice_grid.rows) || 1))),
      cols: Math.max(1, Math.min(10, Math.round(Number(overlay.choice_grid.cols) || 5))),
      gapX: clamp(overlay.choice_grid.gapX, 0, 40, 4),
      gapY: clamp(overlay.choice_grid.gapY, 0, 40, 2.5),
      free_move: overlay.choice_grid.free_move === true
    };
  }
  return res;
}
