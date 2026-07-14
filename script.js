/* ==========================================================================
   Log Incident Formatter — parsing + generation logic
   Everything here runs entirely client-side. No network calls, no storage,
   no console logging of the pasted log (see comments where relevant).
   ========================================================================== */

// Fields we display in the status strip and in "Additional data", in order.
const OUTPUT_FIELDS = [
  "ExceptionStackTraceHash",
  "Code",
  "CreateDate",
  "Action",
  "ClassName",
  "MethodName",
  "Application",
  "Message",
];

/**
 * Escape a string for safe use inside a RegExp.
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract the value of a "FieldName:value" style line from raw, unstructured
 * log text. Handles:
 *   - optional leading indentation
 *   - zero or more spaces after the colon
 *   - values containing colons, equals signs, slashes, etc. (we simply take
 *     the rest of the line, so nothing after the first colon is lost)
 * Anchors on line start and requires the field name not be immediately
 * followed by another identifier character, so "Code:" won't match inside
 * something like "CodeVersion:".
 * Returns the trimmed value, or "" if the field isn't present.
 */
function extractSingleLineField(logText, fieldName) {
  const pattern = new RegExp(
    "^[ \\t]*" + escapeRegExp(fieldName) + "(?![A-Za-z0-9_])[ \\t]*:[ \\t]*(.*)$",
    "m"
  );
  const match = pattern.exec(logText);
  if (!match) return "";
  // Strip stray \r (Windows line endings) and trailing whitespace.
  return match[1].replace(/\r$/, "").trim();
}

/**
 * From a starting index that must point at "{", walk forward counting
 * brace depth while respecting (best-effort) quoted strings, so braces
 * inside string values don't throw off the count. Returns the balanced
 * substring including both outer braces, or null if never balanced
 * (e.g. the JSON is cut off).
 */
function extractBalancedBraces(text, startIdx) {
  if (text[startIdx] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else {
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          return text.slice(startIdx, i + 1);
        }
      }
    }
  }
  return null; // unterminated
}

/**
 * Find the index of the closing quote for a JSON string value that starts
 * right after `startIdx` (i.e. `startIdx` is the first character of the
 * string's content). A quote only counts as the real terminator when,
 * after skipping any whitespace, the next character is a comma or a
 * closing brace — i.e. it actually looks like the end of a JSON string
 * followed by the next key or the end of the object. Any other quote is
 * treated as embedded content (this is what real .NET exception text
 * often contains — quoted parameter names, SQL literals, etc.) and
 * scanning continues past it instead of cutting the value short.
 * Returns -1 if no such terminator is found.
 */
function findJsonStringEnd(text, startIdx) {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2; // skip the escaped character, whatever it is
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (j >= text.length || text[j] === "," || text[j] === "}") {
        return i;
      }
      // Embedded quote inside the value — keep scanning past it.
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Extract the raw (still-escaped) string value of `"keyName":"..."` from a
 * chunk of JSON-like text, using findJsonStringEnd so embedded quotes in
 * the value don't cause an early cutoff. Returns null if the key isn't
 * present or its value never terminates.
 */
function extractJsonStringField(scopeText, keyName) {
  const keyPattern = new RegExp('"' + escapeRegExp(keyName) + '"\\s*:\\s*"');
  const match = keyPattern.exec(scopeText);
  if (!match) return null;
  const valueStart = match.index + match[0].length;
  const endIdx = findJsonStringEnd(scopeText, valueStart);
  if (endIdx === -1) return null;
  return scopeText.slice(valueStart, endIdx);
}
function unescapeJsonLikeString(str) {
  return str
    .replace(/\\"/g, '"')
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
}

/**
 * Extract the Message content: the short human-readable summary ("text")
 * together with the full Exception (including its stack trace), since a
 * useful incident description needs both — the quick one-line summary
 * and the technical root cause.
 *
 * Strategy:
 *  1. Find "Message:" and the "{" that follows it, grab the balanced JSON
 *     object.
 *  2. Look for "text" and "Exception" string values inside it using
 *     extractJsonStringField, which tolerates embedded quotes, real
 *     newlines, and other things that make this JSON technically
 *     malformed. Combine whichever of the two are present as
 *     "<text>\n\n<Exception>"; if only one is present, use that one.
 *  3. If there's no Message object at all (or step 2 finds nothing), fall
 *     back to a top-level "text:" field elsewhere in the log.
 */
function extractMessageText(logText) {
  const fieldMatch = /Message(?![A-Za-z0-9_])[ \t]*:[ \t]*/.exec(logText);

  if (fieldMatch) {
    const afterField = fieldMatch.index + fieldMatch[0].length;
    // Skip whitespace to find the first meaningful character.
    let idx = afterField;
    while (idx < logText.length && /\s/.test(logText[idx])) idx++;

    if (logText[idx] === "{") {
      const jsonSlice = extractBalancedBraces(logText, idx);
      const searchScope = jsonSlice || logText.slice(idx); // fall back to remainder if braces never balanced

      const rawText = extractJsonStringField(searchScope, "text");
      const rawException = extractJsonStringField(searchScope, "Exception");
      const textValue = rawText ? unescapeJsonLikeString(rawText).trim() : "";
      const exceptionValue = rawException ? unescapeJsonLikeString(rawException).trim() : "";

      if (textValue && exceptionValue) {
        return `${textValue}\n\n${exceptionValue}`;
      }
      if (textValue) return textValue;
      if (exceptionValue) return exceptionValue;
    }
  }

  // Final fallback: a standalone top-level "text:" field.
  const topLevelText = extractSingleLineField(logText, "text");
  return topLevelText;
}


/**
 * Strip a trailing build/version suffix from an application name, e.g.
 * "Sazka.RestGateway.Web.Api.2026.6.39693.0" -> "Sazka.RestGateway.Web.Api".
 * Only purely numeric trailing dot-segments are removed, and at least one
 * non-numeric segment is always preserved, so real name parts are never
 * mistaken for a version number.
 */
function stripVersionSuffix(name) {
  const parts = name.split(".");
  let end = parts.length;
  while (end > 1 && /^\d+$/.test(parts[end - 1])) {
    end--;
  }
  if (end === parts.length) return name; // nothing to strip
  return parts.slice(0, end).join(".");
}

/**
 * Resolve the Application field using the required priority order:
 * application_name, then NG_Application, then InitiatingApplication.
 * Whichever is found first has any trailing version suffix stripped.
 */
function extractApplication(logText) {
  const candidates = ["application_name", "NG_Application", "InitiatingApplication"];
  for (const fieldName of candidates) {
    const value = extractSingleLineField(logText, fieldName);
    if (value) {
      return stripVersionSuffix(value);
    }
  }
  return "";
}

/**
 * Parse the raw pasted log into the fields we need. Never throws — any
 * field that can't be found is returned as an empty string, and the
 * caller decides how to present "Not found".
 */
function parseLog(logText) {
  return {
    ExceptionStackTraceHash: extractSingleLineField(logText, "ExceptionStackTraceHash"),
    Code: extractSingleLineField(logText, "Code"),
    CreateDate: extractSingleLineField(logText, "CreateDate"),
    Action: extractSingleLineField(logText, "Action"),
    ClassName: extractSingleLineField(logText, "ClassName"),
    MethodName: extractSingleLineField(logText, "MethodName"),
    Application: extractApplication(logText),
    Message: extractMessageText(logText),
  };
}

/**
 * Normalize a user-entered time period so "the" never doubles up, e.g.
 * a user typing "the last 2 days" still produces "in the last 2 days".
 * An empty period becomes the literal placeholder "[TIME PERIOD]".
 */
function normalizePeriod(rawPeriod) {
  const trimmed = (rawPeriod || "").trim();
  if (trimmed === "") return "[TIME PERIOD]";
  return trimmed.replace(/^the\s+/i, "");
}

/**
 * Normalize the occurrence count into a display string plus the correctly
 * pluralized unit word ("time" vs "times"). An empty count becomes the
 * literal placeholder "[COUNT]" paired with "times".
 */
function normalizeCount(rawCount) {
  const trimmed = (rawCount || "").toString().trim();
  if (trimmed === "") return { display: "[COUNT]", unit: "times" };
  const asNumber = Number(trimmed);
  const unit = Number.isFinite(asNumber) && Math.abs(asNumber) === 1 ? "time" : "times";
  return { display: trimmed, unit };
}

/**
 * Normalize the user-entered Coralogix link. An empty value becomes the
 * literal placeholder "[CORALOGIX LINK]", matching the [COUNT] /
 * [TIME PERIOD] placeholder style already used for the other two
 * manually-entered fields.
 */
function normalizeCoralogixLink(rawLink) {
  const trimmed = (rawLink || "").trim();
  return trimmed === "" ? "[CORALOGIX LINK]" : trimmed;
}

/**
 * Build the final incident description plus a list of any fields that
 * were not found, from already-parsed field values and the two user
 * inputs (occurrence count, time period).
 */
function generateDescription(fields, rawCount, rawPeriod) {
  const missingFields = [];
  const resolved = {};

  for (const key of OUTPUT_FIELDS) {
    const value = fields[key];
    if (!value) {
      missingFields.push(key);
      resolved[key] = "Not found";
    } else {
      resolved[key] = value;
    }
  }

  const { display: countDisplay, unit } = normalizeCount(rawCount);
  const period = normalizePeriod(rawPeriod);
  const hash = resolved.ExceptionStackTraceHash;

  const occurrenceSentence = `${hash} Fatal exception has occurred ${countDisplay} ${unit} in the ${period}.`;

  const description =
    `Scenario: ${occurrenceSentence}\n\n` +
    `Expected result: No Error ${hash}\n\n` +
    `Actual result: ${occurrenceSentence}\n\n` +
    `Additional data:\n\n` +
    `ExceptionStackTraceHash: ${resolved.ExceptionStackTraceHash}\n` +
    `Code: ${resolved.Code}\n` +
    `CreateDate: ${resolved.CreateDate}\n` +
    `Action: ${resolved.Action}\n` +
    `ClassName: ${resolved.ClassName}\n` +
    `MethodName: ${resolved.MethodName}\n` +
    `Application: ${resolved.Application}\n` +
    `Message: ${resolved.Message}`;

  return { description, missingFields, resolved };
}

/**
 * Escape a string for safe insertion into innerHTML.
 */
function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Build the rich HTML shown on screen and copied to the clipboard: bold
 * labels for Scenario / Expected result / Actual result / Additional
 * data, and the 8 fields as a bulleted list with bold field names —
 * matching how it should look once pasted into Word, Outlook, or Gmail.
 */
function buildRichOutputHtml(resolved, rawCount, rawPeriod, rawCoralogixLink) {
  const { display: countDisplay, unit } = normalizeCount(rawCount);
  const period = normalizePeriod(rawPeriod);
  const coralogixLink = normalizeCoralogixLink(rawCoralogixLink);
  const hash = resolved.ExceptionStackTraceHash;
  const sentence = `${hash} Fatal exception has occurred ${countDisplay} ${unit} in the ${period}.`;

  const escapedSentence = escapeHtml(sentence);
  const escapedHash = escapeHtml(hash);

  const listItem = (label, value) =>
    `<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value).replace(/\n/g, "<br>")}</li>`;

  const coralogixItem = /^https?:\/\//i.test(coralogixLink)
    ? `<li><strong>Coralogix:</strong> <a href="${escapeHtml(coralogixLink)}" target="_blank" rel="noopener noreferrer">${escapeHtml(coralogixLink)}</a></li>`
    : `<li><strong>Coralogix:</strong> ${escapeHtml(coralogixLink)}</li>`;

  return (
    `<p><strong>Scenario:</strong> ${escapedSentence}</p>` +
    `<p><strong>Expected result:</strong> No Error ${escapedHash}</p>` +
    `<p><strong>Actual result:</strong> ${escapedSentence}</p>` +
    `<p><strong>Additional data:</strong></p>` +
    `<ul>${OUTPUT_FIELDS.map((key) => listItem(key, resolved[key])).join("")}${coralogixItem}</ul>`
  );
}

/**
 * Build the plain-text fallback used when a paste target doesn't accept
 * rich HTML (e.g. a plain textarea). Uses a bullet character for the
 * field list so the structure still reads clearly without any bold.
 */
function buildPlainCopyText(resolved, rawCount, rawPeriod, rawCoralogixLink) {
  const { display: countDisplay, unit } = normalizeCount(rawCount);
  const period = normalizePeriod(rawPeriod);
  const coralogixLink = normalizeCoralogixLink(rawCoralogixLink);
  const hash = resolved.ExceptionStackTraceHash;
  const sentence = `${hash} Fatal exception has occurred ${countDisplay} ${unit} in the ${period}.`;

  const bulletLines =
    OUTPUT_FIELDS.map((key) => `• ${key}: ${resolved[key]}`).join("\n") + `\n• Coralogix: ${coralogixLink}`;

  return (
    `Scenario: ${sentence}\n\n` +
    `Expected result: No Error ${hash}\n\n` +
    `Actual result: ${sentence}\n\n` +
    `Additional data:\n\n` +
    bulletLines
  );
}

/* ==========================================================================
   UI wiring
   ========================================================================== */

(function () {
  const logInput = document.getElementById("log-input");
  const countInput = document.getElementById("count-input");
  const periodInput = document.getElementById("period-input");
  const coralogixInput = document.getElementById("coralogix-input");
  const generateBtn = document.getElementById("generate-btn");
  const clearBtn = document.getElementById("clear-btn");
  const copyBtn = document.getElementById("copy-btn");
  const outputArea = document.getElementById("output-area");
  const warningBanner = document.getElementById("warning-banner");
  const warningText = document.getElementById("warning-text");
  const copyToast = document.getElementById("copy-toast");
  const statusStrip = document.getElementById("status-strip");
  const resultPanel = document.getElementById("result-panel");
  const emptyHint = document.getElementById("empty-hint");

  let currentHtml = "";
  let currentPlainText = "";
  let toastTimer = null;

  function renderStatusStrip(resolved, missingFields) {
    statusStrip.innerHTML = "";
    OUTPUT_FIELDS.forEach((key) => {
      const chip = document.createElement("span");
      const isMissing = missingFields.includes(key);
      chip.className = "status-chip " + (isMissing ? "status-chip--missing" : "status-chip--found");
      chip.innerHTML = `<span class="status-dot"></span>${key}`;
      statusStrip.appendChild(chip);
    });
  }

  function handleGenerate() {
    const rawLog = logInput.value;
    const fields = parseLog(rawLog);
    const { missingFields, resolved } = generateDescription(fields, countInput.value, periodInput.value);

    currentHtml = buildRichOutputHtml(resolved, countInput.value, periodInput.value, coralogixInput.value);
    currentPlainText = buildPlainCopyText(resolved, countInput.value, periodInput.value, coralogixInput.value);

    outputArea.innerHTML = currentHtml;
    resultPanel.hidden = false;
    emptyHint.hidden = true;

    renderStatusStrip(resolved, missingFields);

    if (missingFields.length > 0) {
      warningText.textContent = `Missing fields: ${missingFields.join(", ")}`;
      warningBanner.hidden = false;
    } else {
      warningBanner.hidden = true;
    }
  }

  function handleClear() {
    logInput.value = "";
    countInput.value = "";
    periodInput.value = "";
    coralogixInput.value = "";
    currentHtml = "";
    currentPlainText = "";
    resultPanel.hidden = true;
    warningBanner.hidden = true;
    statusStrip.innerHTML = "";
    outputArea.innerHTML = "";
    emptyHint.hidden = false;
    logInput.focus();
  }

  function handleCopy() {
    if (!currentHtml) return;

    const showToast = () => {
      copyToast.hidden = false;
      copyToast.classList.add("copy-toast--visible");
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        copyToast.classList.remove("copy-toast--visible");
        // Wait for the fade-out transition before hiding from a11y tree.
        setTimeout(() => {
          copyToast.hidden = true;
        }, 200);
      }, 1800);
    };

    // Prefer writing both an HTML and a plain-text clipboard entry, so
    // pasting into Word/Outlook/Gmail keeps the bold labels and bullets,
    // while plain-text targets (e.g. a bare textarea) still get a clean
    // "• Field: value" fallback.
    if (navigator.clipboard && window.ClipboardItem) {
      try {
        const item = new ClipboardItem({
          "text/html": new Blob([currentHtml], { type: "text/html" }),
          "text/plain": new Blob([currentPlainText], { type: "text/plain" }),
        });
        navigator.clipboard
          .write([item])
          .then(showToast)
          .catch(() => {
            fallbackRichCopy(currentHtml);
            showToast();
          });
        return;
      } catch (e) {
        // ClipboardItem construction failed — fall through to the fallback.
      }
    }

    fallbackRichCopy(currentHtml);
    showToast();
  }

  /**
   * Copy rich HTML via a hidden, selected contenteditable element and
   * document.execCommand("copy"). This preserves bold/bullets in
   * browsers that don't support the async Clipboard/ClipboardItem API.
   */
  function fallbackRichCopy(html) {
    const tempDiv = document.createElement("div");
    tempDiv.innerHTML = html;
    tempDiv.setAttribute("contenteditable", "true");
    tempDiv.style.position = "fixed";
    tempDiv.style.opacity = "0";
    document.body.appendChild(tempDiv);

    const range = document.createRange();
    range.selectNodeContents(tempDiv);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);

    try {
      document.execCommand("copy");
    } catch (e) {
      // Clipboard access unavailable; nothing more we can do silently.
    }

    selection.removeAllRanges();
    document.body.removeChild(tempDiv);
  }

  generateBtn.addEventListener("click", handleGenerate);
  clearBtn.addEventListener("click", handleClear);
  copyBtn.addEventListener("click", handleCopy);

  // Note: intentionally no localStorage/sessionStorage/cookies, no
  // console logging of logInput.value, and no network requests anywhere
  // in this file — the pasted log never leaves the browser tab.
})();
