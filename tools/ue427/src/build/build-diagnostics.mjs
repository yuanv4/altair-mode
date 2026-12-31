import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { sameFileIdentity } from '../fs-safety.mjs';

const DEFAULT_MAX_DIAGNOSTICS = 100;
const DEFAULT_MAX_LOG_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const SUCCESS_MARKER_RE = /Total execution time:|BUILD SUCCESS(?:FUL)?\b|AutomationTool exiting with ExitCode=0\b|Build succeeded/i;

// Trailing wrapper lines that report an exit status rather than the root cause.
const SUMMARY_ONLY_PATTERNS = [
  /^AutomationTool exiting with ExitCode=(?!0\b)/i,
  /^UnrealHeaderTool failed\b/i,
  /^BUILD FAILED\b/i,
  /^RunUAT\.bat ERROR:/i,
  /^LogInit: Display: Failure - /i,
  /^LINK : fatal error LNK1120:/i,
];

const MSVC_COMPILE_RE = /^(.+?)\((\d+)(?:,(\d+))?\)\s*:\s*(fatal error|error|warning)\s+([A-Z]+\d+)\s*:\s*(.+)$/;
const UHT_FILE_ERROR_RE = /^(.+?\.h(?:pp)?)\((\d+)\)\s*:\s*(Error|Warning)\s*:\s*(.+)$/;
const CLANG_COMPILE_RE = /^([A-Za-z]:[^:]+|[^:\s][^:]*\.(?:h|hpp|c|cc|cpp|cxx|mm|m)):(\d+):(\d+):\s*(fatal error|error|warning)\s*:\s*(.+)$/;
const MSVC_LINK_RE = /^(.+?)\s*:\s*(fatal error|error|warning)\s+(LNK\d+)\s*:\s*(.+)$/;
const LLD_LINK_RE = /^ld(?:\.lld)?\s*:\s*(error|warning)\s*:\s*(.+)$/i;
const UE_LOG_RE = /^(?:\[[^\]]+\]\s*)*(Log[A-Za-z0-9_]+)\s*:\s*(Error|Warning)\s*:\s*(.+)$/;
const UBT_ERROR_RE = /^(?:ERROR|Error)\s*:\s*(.+)$/;
const GRADLE_TASK_FAIL_RE = /^>\s*Task\s+(:[^\s]+)\s+FAILED\b/;
const GRADLE_FAILURE_RE = /^FAILURE:\s*Build failed with an exception\./;
const KOTLIN_GRADLE_RE = /^e:\s*(.+?):\s*\((\d+),\s*(\d+)\):\s*(.+)$/;

function isSummaryOnly(line) {
  return SUMMARY_ONLY_PATTERNS.some((re) => re.test(line));
}

function classifyLogCategoryStage(category) {
  if (/^LogCook/i.test(category) || /^LogPackage/i.test(category) || /^LogAsset/i.test(category)) return 'cook';
  if (/^LogLiveCoding/i.test(category)) return 'live_coding';
  if (/^LogBlueprint/i.test(category) || /^LogKismet/i.test(category)) return 'cook';
  return 'uat';
}

export function createBuildDiagnosticsParser({ exitCode = null, maxDiagnostics = DEFAULT_MAX_DIAGNOSTICS } = {}) {
  const diagnostics = [];
  let truncated = false;
  let firstCausalError = null;
  let errorCount = 0;
  let warningCount = 0;
  let inUhtSection = false;
  let sawLiveCoding = false;
  let liveCodingSucceeded = false;
  let sawSuccessMarker = false;
  let lineNumber = 0;

  const pushDiag = (entry) => {
    if (entry.severity === 'error') {
      errorCount++;
      if (!firstCausalError || (firstCausalError.summaryOnly && !entry.summaryOnly)) firstCausalError = entry;
    } else if (entry.severity === 'warning') warningCount++;
    if (diagnostics.length >= maxDiagnostics) {
      truncated = true;
      return;
    }
    diagnostics.push(entry);
  };

  function feedLine(raw) {
    lineNumber += 1;
    if (!sawSuccessMarker && SUCCESS_MARKER_RE.test(raw)) sawSuccessMarker = true;
    const line = raw.trim();
    if (!line) return;

    if (/Parsing headers for\b|UnrealHeaderTool/i.test(line)) inUhtSection = true;
    if (/Reflection code generated for\b|Building \d+ actions with/i.test(line)) inUhtSection = false;
    if (/\bLive coding\b|LogLiveCoding/i.test(line)) {
      sawLiveCoding = true;
      if (/Live coding succeeded/i.test(line)) liveCodingSucceeded = true;
    }

    const summaryOnly = isSummaryOnly(line);
    let m;

    if ((m = MSVC_LINK_RE.exec(line))) {
      pushDiag({
        stage: 'link',
        severity: m[2].includes('warning') ? 'warning' : 'error',
        file: m[1].trim(),
        line: null,
        column: null,
        code: m[3],
        message: m[4].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = MSVC_COMPILE_RE.exec(line))) {
      pushDiag({
        stage: inUhtSection ? 'uht' : 'compile',
        severity: m[4].includes('warning') ? 'warning' : 'error',
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: m[3] ? Number.parseInt(m[3], 10) : null,
        code: m[5],
        message: m[6].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = UHT_FILE_ERROR_RE.exec(line))) {
      pushDiag({
        stage: 'uht',
        severity: m[3].toLowerCase() === 'warning' ? 'warning' : 'error',
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: null,
        code: 'UHT',
        message: m[4].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = CLANG_COMPILE_RE.exec(line))) {
      pushDiag({
        stage: 'compile',
        severity: m[4].includes('warning') ? 'warning' : 'error',
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: Number.parseInt(m[3], 10),
        code: null,
        message: m[5].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = LLD_LINK_RE.exec(line))) {
      pushDiag({
        stage: 'link',
        severity: m[1].toLowerCase() === 'warning' ? 'warning' : 'error',
        file: null,
        line: null,
        column: null,
        code: 'LLD',
        message: m[2].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = KOTLIN_GRADLE_RE.exec(line))) {
      pushDiag({
        stage: 'gradle',
        severity: 'error',
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: Number.parseInt(m[3], 10),
        code: 'GRADLE',
        message: m[4].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = GRADLE_TASK_FAIL_RE.exec(line))) {
      pushDiag({
        stage: 'gradle',
        severity: 'error',
        file: null,
        line: null,
        column: null,
        code: 'GRADLE_TASK',
        message: `Task ${m[1]} FAILED`,
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if (GRADLE_FAILURE_RE.test(line)) {
      pushDiag({
        stage: 'gradle',
        severity: 'error',
        file: null,
        line: null,
        column: null,
        code: 'GRADLE',
        message: line,
        rawLineNumber: lineNumber,
        summaryOnly: true,
      });
      return;
    }

    if ((m = UE_LOG_RE.exec(line))) {
      pushDiag({
        stage: classifyLogCategoryStage(m[1]),
        severity: m[2].toLowerCase() === 'warning' ? 'warning' : 'error',
        file: null,
        line: null,
        column: null,
        code: m[1],
        message: m[3].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if ((m = UBT_ERROR_RE.exec(line))) {
      const stage = sawLiveCoding && /Live coding/i.test(line)
        ? 'live_coding'
        : inUhtSection ? 'uht' : 'ubt';
      pushDiag({
        stage,
        severity: 'error',
        file: null,
        line: null,
        column: null,
        code: stage.toUpperCase(),
        message: m[1].trim(),
        rawLineNumber: lineNumber,
        summaryOnly,
      });
      return;
    }

    if (summaryOnly || /Live coding failed/i.test(line)) {
      pushDiag({
        stage: summaryOnly ? (inUhtSection ? 'uht' : 'uat') : 'live_coding',
        severity: 'error',
        file: null,
        line: null,
        column: null,
        code: summaryOnly ? null : 'LIVE_CODING',
        message: line,
        rawLineNumber: lineNumber,
        summaryOnly: true,
      });
    }
  }

  function finish() {
    const successMarker = liveCodingSucceeded || sawSuccessMarker;
    const succeeded = errorCount === 0 && (exitCode == null ? successMarker : exitCode === 0);

    const stage = firstCausalError
      ? firstCausalError.stage
      : succeeded
        ? 'succeeded'
        : sawLiveCoding ? 'live_coding' : 'unknown';

    const stripInternal = (d) => ({
      stage: d.stage,
      severity: d.severity,
      file: d.file,
      line: d.line,
      column: d.column,
      code: d.code,
      message: d.message,
      rawLineNumber: d.rawLineNumber,
    });

    return {
      stage,
      succeeded,
      exitCode,
      firstCausalError: firstCausalError ? stripInternal(firstCausalError) : null,
      errorCount,
      warningCount,
      diagnostics: diagnostics.map(stripInternal),
      truncated,
    };
  }

  return { feedLine, finish };
}

export function parseBuildDiagnostics(text, { exitCode = null, maxDiagnostics = DEFAULT_MAX_DIAGNOSTICS } = {}) {
  const input = typeof text === 'string' ? text : String(text ?? '');
  const parser = createBuildDiagnosticsParser({ exitCode, maxDiagnostics });
  for (const raw of input.split(/\r?\n/)) parser.feedLine(raw);
  return parser.finish();
}

export function diagnoseBuildLogFile(logPath, { maxDiagnostics = DEFAULT_MAX_DIAGNOSTICS, maxBytes = DEFAULT_MAX_LOG_BYTES, exitCode = null } = {}) {
  if (typeof logPath !== 'string' || !logPath || !isAbsolute(logPath)) {
    throw new TypeError('logPath must be an absolute file path');
  }
  const resolved = resolve(logPath);
  const pre = lstatSync(resolved, { bigint: true });
  if (pre.isSymbolicLink() || !pre.isFile()) {
    throw new Error(`Log path is not a regular file: ${resolved}`);
  }
  const openFlags = fsConstants.O_RDONLY | (process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(resolved, openFlags);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || !sameFileIdentity(pre, st)) {
      throw new Error(`Log path is not a regular file: ${resolved}`);
    }
    const logBytes = Number(st.size);
    const limit = Math.min(logBytes, maxBytes);
    const parser = createBuildDiagnosticsParser({ exitCode, maxDiagnostics });
    const decoder = new StringDecoder('utf8');
    const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, limit)));
    let remaining = limit;
    let carry = '';
    while (remaining > 0) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
      if (!n) break;
      remaining -= n;
      const text = carry + decoder.write(chunk.subarray(0, n));
      const parts = text.split(/\r?\n/);
      carry = parts.pop() ?? '';
      for (const line of parts) parser.feedLine(line);
    }
    const tail = carry + decoder.end();
    if (tail) parser.feedLine(tail);
    const logTruncated = (limit - remaining) < logBytes;
    const result = parser.finish();
    if (logTruncated && result.succeeded) { result.succeeded = false; result.stage = 'unknown'; }
    return { logPath: resolved, logBytes, logTruncated, ...result };
  } finally { closeSync(fd); }
}
