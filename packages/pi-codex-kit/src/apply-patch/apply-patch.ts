import {
  generateDiffString,
  generateUnifiedPatch,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const BEGIN_PATCH = "*** Begin Patch";
const END_PATCH = "*** End Patch";
const ENVIRONMENT_ID = "*** Environment ID:";
const ADD_FILE = "*** Add File: ";
const DELETE_FILE = "*** Delete File: ";
const UPDATE_FILE = "*** Update File: ";
const MOVE_TO = "*** Move to: ";
const END_OF_FILE = "*** End of File";
const EMPTY_CONTEXT = "@@";
const CONTEXT_PREFIX = "@@ ";

type LineEnding = "\n" | "\r\n" | "\r";

interface SourceLine {
  text: string;
  ending?: LineEnding;
}

interface UpdateChunk {
  changeContext?: string;
  oldLines: string[];
  newLines: string[];
  contextLineIndices: Array<[number, number]>;
  isEndOfFile: boolean;
}

export type PatchHunk =
  | { kind: "add"; path: string; contents: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; movePath?: string; chunks: UpdateChunk[] };

export interface PatchDocument {
  hunks: PatchHunk[];
  environmentId?: string;
}

export interface AppliedPatchChange {
  readonly operation: "add" | "delete" | "update" | "move";
  readonly path: string;
  readonly destination?: string;
  readonly before: string;
  readonly after: string;
}

export interface ApplyPatchDetails {
  readonly diff: string;
  readonly patch: string;
  readonly firstChangedLine?: number;
  readonly changes: readonly AppliedPatchChange[];
}

export interface ApplyPatchResult {
  readonly summary: string;
  readonly details: ApplyPatchDetails;
}

export class ApplyPatchError extends Error {
  readonly lineNumber?: number;

  constructor(message: string, lineNumber?: number) {
    super(message);
    this.name = "ApplyPatchError";
    this.lineNumber = lineNumber;
  }
}

function parseError(message: string, lineNumber?: number): ApplyPatchError {
  return new ApplyPatchError(
    lineNumber === undefined
      ? `apply_patch: ${message}`
      : `apply_patch: ${message} (line ${lineNumber})`,
    lineNumber,
  );
}

function normalizePatchText(input: string): string {
  const lines = input.trim().split(/\r?\n/u);
  const first = lines[0]?.trim() ?? "";
  const last = lines.at(-1)?.trimEnd() ?? "";
  if (
    (first === "<<EOF" || first === "<<'EOF'" || first === '<<"EOF"') &&
    last.endsWith("EOF") &&
    lines.length >= 4
  ) {
    return lines.slice(1, -1).join("\n").trim();
  }
  if (/^```[a-zA-Z0-9_-]*$/u.test(first) && last.trim() === "```" && lines.length >= 4) {
    return lines.slice(1, -1).join("\n").trim();
  }
  return input.trim();
}

function lineHeaderPath(line: string, marker: string, lineNumber: number): string {
  const path = line.slice(marker.length).trim();
  if (path.length === 0) throw parseError(`${marker.trim()} needs a path`, lineNumber);
  if (path.includes("\0")) throw parseError("paths cannot contain NUL bytes", lineNumber);
  return path;
}

function parseBoundary(
  line: string,
  lineNumber: number,
):
  | { kind: "end" }
  | { kind: "add"; path: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string }
  | undefined {
  if (line === END_PATCH) return { kind: "end" };
  if (line.startsWith(ADD_FILE)) {
    return { kind: "add", path: lineHeaderPath(line, ADD_FILE, lineNumber) };
  }
  if (line.startsWith(DELETE_FILE)) {
    return { kind: "delete", path: lineHeaderPath(line, DELETE_FILE, lineNumber) };
  }
  if (line.startsWith(UPDATE_FILE)) {
    return { kind: "update", path: lineHeaderPath(line, UPDATE_FILE, lineNumber) };
  }
  return undefined;
}

function updateHunkIsEmpty(hunk: PatchHunk, lineNumber: number): void {
  if (hunk.kind !== "update") return;
  if (hunk.chunks.length === 0) {
    throw parseError(`Update file hunk for path '${hunk.path}' is empty`, lineNumber);
  }
  const lastChunk = hunk.chunks.at(-1);
  if (lastChunk?.oldLines.length === 0 && lastChunk.newLines.length === 0) {
    throw parseError("Update hunk does not contain any lines", lineNumber);
  }
}

function lastChunk(hunk: Extract<PatchHunk, { kind: "update" }>): UpdateChunk | undefined {
  return hunk.chunks.at(-1);
}

function addContextLine(chunk: UpdateChunk, text: string): void {
  chunk.contextLineIndices.push([chunk.oldLines.length, chunk.newLines.length]);
  chunk.oldLines.push(text);
  chunk.newLines.push(text);
}

function requireCurrentChunk(
  hunk: Extract<PatchHunk, { kind: "update" }>,
  lineNumber: number,
): UpdateChunk {
  const chunk = hunk.chunks.at(-1);
  if (chunk === undefined) throw parseError("update hunk has no current chunk", lineNumber);
  return chunk;
}

function invalidUpdateLine(line: string, lineNumber: number): ApplyPatchError {
  return parseError(
    `unexpected line '${line}'. Every update line must start with ' ', '+', or '-'`,
    lineNumber,
  );
}

export function parseApplyPatch(input: string): PatchDocument {
  const patch = normalizePatchText(input);
  if (patch.length === 0) throw parseError("patch is empty");

  const lines = patch.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines[0]?.trim() !== BEGIN_PATCH) {
    throw parseError(`the first line must be '${BEGIN_PATCH}'`);
  }

  const hunks: PatchHunk[] = [];
  let environmentId: string | undefined;
  let mode: "started" | "add" | "delete" | "update" | "ended" = "started";
  let current: PatchHunk | undefined;

  for (let index = 1; index < lines.length; index++) {
    const lineNumber = index + 1;
    const line = lines[index];
    const trimmed = line.trim();

    if (mode === "ended") {
      if (trimmed.length > 0) throw parseError(`the last line must be '${END_PATCH}'`);
      continue;
    }

    if (mode === "started") {
      if (trimmed.startsWith(ENVIRONMENT_ID)) {
        if (environmentId !== undefined) {
          throw parseError("environment ID cannot be specified more than once", lineNumber);
        }
        const value = trimmed.slice(ENVIRONMENT_ID.length).trim();
        if (value.length === 0) throw parseError("environment ID cannot be empty", lineNumber);
        environmentId = value;
        continue;
      }
      const boundary = parseBoundary(trimmed, lineNumber);
      if (boundary?.kind === "end") {
        mode = "ended";
        continue;
      }
      if (boundary?.kind === "add") {
        current = { kind: "add", path: boundary.path, contents: "" };
        hunks.push(current);
        mode = "add";
        continue;
      }
      if (boundary?.kind === "delete") {
        current = { kind: "delete", path: boundary.path };
        hunks.push(current);
        mode = "delete";
        continue;
      }
      if (boundary?.kind === "update") {
        current = { kind: "update", path: boundary.path, chunks: [] };
        hunks.push(current);
        mode = "update";
        continue;
      }
      throw parseError(
        `'${trimmed}' is not a valid hunk header. Use Add File, Delete File, or Update File`,
        lineNumber,
      );
    }

    if (mode === "add") {
      const boundary = parseBoundary(trimmed, lineNumber);
      if (boundary?.kind === "end") {
        mode = "ended";
        continue;
      }
      if (boundary?.kind === "add") {
        current = { kind: "add", path: boundary.path, contents: "" };
        hunks.push(current);
        mode = "add";
        continue;
      }
      if (boundary?.kind === "delete") {
        current = { kind: "delete", path: boundary.path };
        hunks.push(current);
        mode = "delete";
        continue;
      }
      if (boundary?.kind === "update") {
        current = { kind: "update", path: boundary.path, chunks: [] };
        hunks.push(current);
        mode = "update";
        continue;
      }
      if (line.startsWith("+") && current?.kind === "add") {
        current.contents += `${line.slice(1)}\n`;
        continue;
      }
      throw parseError(`'${trimmed}' is not a valid add-file line`, lineNumber);
    }

    if (mode === "delete") {
      const boundary = parseBoundary(trimmed, lineNumber);
      if (boundary?.kind === "end") {
        mode = "ended";
        continue;
      }
      if (boundary?.kind === "add") {
        current = { kind: "add", path: boundary.path, contents: "" };
        hunks.push(current);
        mode = "add";
        continue;
      }
      if (boundary?.kind === "delete") {
        current = { kind: "delete", path: boundary.path };
        hunks.push(current);
        mode = "delete";
        continue;
      }
      if (boundary?.kind === "update") {
        current = { kind: "update", path: boundary.path, chunks: [] };
        hunks.push(current);
        mode = "update";
        continue;
      }
      throw parseError(`'${trimmed}' is not a valid hunk header`, lineNumber);
    }

    if (mode !== "update" || current?.kind !== "update") {
      throw parseError("internal parser state is invalid", lineNumber);
    }

    const updateLine = line.replace(/\s+$/u, "");
    const boundary = parseBoundary(updateLine, lineNumber);
    if (boundary?.kind === "end") {
      updateHunkIsEmpty(current, lineNumber);
      mode = "ended";
      continue;
    }
    if (boundary?.kind === "add") {
      updateHunkIsEmpty(current, lineNumber);
      current = { kind: "add", path: boundary.path, contents: "" };
      hunks.push(current);
      mode = "add";
      continue;
    }
    if (boundary?.kind === "delete") {
      updateHunkIsEmpty(current, lineNumber);
      current = { kind: "delete", path: boundary.path };
      hunks.push(current);
      mode = "delete";
      continue;
    }
    if (boundary?.kind === "update") {
      updateHunkIsEmpty(current, lineNumber);
      current = { kind: "update", path: boundary.path, chunks: [] };
      hunks.push(current);
      mode = "update";
      continue;
    }

    const previous = lastChunk(current);
    if (previous?.isEndOfFile) {
      if (updateLine.length === 0) continue;
      throw parseError(`unexpected line '${line}' after '${END_OF_FILE}'`, lineNumber);
    }

    if (
      current.chunks.length === 0 &&
      current.movePath === undefined &&
      updateLine.startsWith(MOVE_TO)
    ) {
      current.movePath = lineHeaderPath(updateLine, MOVE_TO, lineNumber);
      continue;
    }

    if (updateLine === EMPTY_CONTEXT || updateLine.startsWith(CONTEXT_PREFIX)) {
      if (previous?.oldLines.length === 0 && previous.newLines.length === 0) {
        throw parseError("unexpected repeated context marker in update hunk", lineNumber);
      }
      current.chunks.push({
        changeContext: updateLine.startsWith(CONTEXT_PREFIX)
          ? updateLine.slice(CONTEXT_PREFIX.length)
          : undefined,
        oldLines: [],
        newLines: [],
        contextLineIndices: [],
        isEndOfFile: false,
      });
      continue;
    }

    if (updateLine === END_OF_FILE) {
      if (previous?.oldLines.length === 0 && previous?.newLines.length === 0) {
        throw parseError("update hunk does not contain any lines", lineNumber);
      }
      if (!previous) throw parseError("update hunk does not contain any lines", lineNumber);
      previous.isEndOfFile = true;
      continue;
    }

    if (line.length === 0) {
      if (current.chunks.length === 0) {
        current.chunks.push({
          oldLines: [],
          newLines: [],
          contextLineIndices: [],
          isEndOfFile: false,
        });
      }
      addContextLine(requireCurrentChunk(current, lineNumber), "");
      continue;
    }

    if (line.startsWith(" ")) {
      if (current.chunks.length === 0) {
        current.chunks.push({
          oldLines: [],
          newLines: [],
          contextLineIndices: [],
          isEndOfFile: false,
        });
      }
      addContextLine(requireCurrentChunk(current, lineNumber), line.slice(1));
      continue;
    }

    if (line.startsWith("+")) {
      if (current.chunks.length === 0) {
        current.chunks.push({
          oldLines: [],
          newLines: [],
          contextLineIndices: [],
          isEndOfFile: false,
        });
      }
      requireCurrentChunk(current, lineNumber).newLines.push(line.slice(1));
      continue;
    }

    if (line.startsWith("-")) {
      if (current.chunks.length === 0) {
        current.chunks.push({
          oldLines: [],
          newLines: [],
          contextLineIndices: [],
          isEndOfFile: false,
        });
      }
      requireCurrentChunk(current, lineNumber).oldLines.push(line.slice(1));
      continue;
    }

    if (previous && (previous.oldLines.length > 0 || previous.newLines.length > 0)) {
      throw parseError(`expected a @@ context marker, got '${line}'`, lineNumber);
    }
    throw invalidUpdateLine(line, lineNumber);
  }

  if (mode !== "ended") throw parseError(`the last line must be '${END_PATCH}'`);
  return { hunks, environmentId };
}

function normalizeMatchLine(line: string): string {
  return line
    .trim()
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/gu, "-")
    .replace(/[\u2018\u2019\u201A\u201B]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, " ");
}

function findSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  endOfFile: boolean,
): number {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return -1;

  const searchStart = endOfFile
    ? Math.max(lines.length - pattern.length, start)
    : Math.max(0, start);
  const lastStart = lines.length - pattern.length;
  const matches = (compare: (line: string, patternLine: string) => boolean): number => {
    for (let index = searchStart; index <= lastStart; index++) {
      let matched = true;
      for (let offset = 0; offset < pattern.length; offset++) {
        if (!compare(lines[index + offset], pattern[offset])) {
          matched = false;
          break;
        }
      }
      if (matched) return index;
    }
    return -1;
  };

  const exact = matches((line, patternLine) => line === patternLine);
  if (exact !== -1) return exact;
  const trailingWhitespace = matches(
    (line, patternLine) => line.trimEnd() === patternLine.trimEnd(),
  );
  if (trailingWhitespace !== -1) return trailingWhitespace;
  const surroundingWhitespace = matches((line, patternLine) => line.trim() === patternLine.trim());
  if (surroundingWhitespace !== -1) return surroundingWhitespace;
  return matches(
    (line, patternLine) => normalizeMatchLine(line) === normalizeMatchLine(patternLine),
  );
}

function parseSourceFile(contents: string): { lines: SourceLine[]; preferredEnding: LineEnding } {
  const lines: SourceLine[] = [];
  let preferredEnding: LineEnding | undefined;
  let lineStart = 0;
  let cursor = 0;

  while (cursor < contents.length) {
    const character = contents[cursor];
    let ending: LineEnding | undefined;
    let endingLength = 0;
    if (character === "\r" && contents[cursor + 1] === "\n") {
      ending = "\r\n";
      endingLength = 2;
    } else if (character === "\r") {
      ending = "\r";
      endingLength = 1;
    } else if (character === "\n") {
      ending = "\n";
      endingLength = 1;
    }

    if (ending === undefined) {
      cursor++;
      continue;
    }
    preferredEnding ??= ending;
    lines.push({ text: contents.slice(lineStart, cursor), ending });
    cursor += endingLength;
    lineStart = cursor;
  }

  if (lineStart < contents.length) {
    lines.push({ text: contents.slice(lineStart), ending: undefined });
  }
  return { lines, preferredEnding: preferredEnding ?? "\n" };
}

function renderSourceFile(lines: SourceLine[], preferredEnding: LineEnding): string {
  return lines
    .map((line, index) => {
      const ending = line.ending ?? (index < lines.length - 1 ? preferredEnding : "");
      return `${line.text}${ending}`;
    })
    .join("");
}

function deriveUpdatedContent(
  originalContents: string,
  chunks: readonly UpdateChunk[],
  path: string,
): string {
  const source = parseSourceFile(originalContents);
  const workingLines = [...source.lines];
  let lineIndex = 0;
  let previousChunkStart: number | undefined;

  const findFromCurrentPosition = (pattern: readonly string[], endOfFile: boolean): number => {
    const sourceTexts = workingLines.map((line) => line.text);
    let found = findSequence(sourceTexts, pattern, lineIndex, endOfFile);
    if (found === -1 && previousChunkStart !== undefined && previousChunkStart < lineIndex) {
      found = findSequence(sourceTexts, pattern, previousChunkStart, endOfFile);
    }
    return found;
  };

  for (const chunk of chunks) {
    if (chunk.changeContext !== undefined) {
      const contextIndex = findFromCurrentPosition(
        [chunk.changeContext],
        chunk.oldLines.length === 0 && chunk.isEndOfFile,
      );
      if (contextIndex === -1) {
        throw new Error(`Failed to find context '${chunk.changeContext}' in ${path}`);
      }
      lineIndex = contextIndex + 1;
    }

    if (chunk.oldLines.length === 0) {
      const insertionStart = chunk.changeContext === undefined ? workingLines.length : lineIndex;
      const newLines = chunk.newLines.map((text) => ({
        text,
        ending: source.preferredEnding,
      }));
      if (newLines.length > 0 && insertionStart > 0) {
        workingLines[insertionStart - 1].ending ??= source.preferredEnding;
      }
      workingLines.splice(insertionStart, 0, ...newLines);
      previousChunkStart = insertionStart;
      lineIndex = insertionStart + newLines.length;
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = findFromCurrentPosition(pattern, chunk.isEndOfFile);
    if (found === -1 && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1);
      if (newSlice.at(-1) === "") newSlice = newSlice.slice(0, -1);
      found = findFromCurrentPosition(pattern, chunk.isEndOfFile);
    }
    if (found === -1) {
      throw new Error(`Failed to find expected lines in ${path}:\n${chunk.oldLines.join("\n")}`);
    }

    const contextByNewIndex = new Map<number, number>();
    for (const [oldIndex, newIndex] of chunk.contextLineIndices) {
      if (oldIndex < pattern.length && newIndex < newSlice.length) {
        contextByNewIndex.set(newIndex, oldIndex);
      }
    }
    const newLines = newSlice.map((text, newIndex) => {
      const oldIndex = contextByNewIndex.get(newIndex);
      if (oldIndex !== undefined) return { ...workingLines[found + oldIndex] };
      return { text, ending: source.preferredEnding };
    });
    if (
      !chunk.isEndOfFile &&
      newLines.length > 0 &&
      pattern.length > 0 &&
      found + pattern.length === workingLines.length
    ) {
      const lastReplacedLine = workingLines[found + pattern.length - 1];
      const lastNewLine = newLines.at(-1);
      if (lastReplacedLine !== undefined && lastNewLine !== undefined) {
        lastNewLine.ending = lastReplacedLine.ending;
      }
    }
    workingLines.splice(found, pattern.length, ...newLines);
    previousChunkStart = found;
    lineIndex = found + newLines.length;
  }

  return renderSourceFile(workingLines, source.preferredEnding);
}

type VirtualState =
  | { kind: "missing" }
  | { kind: "file"; content: string }
  | { kind: "directory" }
  | { kind: "other" };

interface PlannedWrite {
  readonly operation: "add" | "update";
  readonly path: string;
  readonly before: VirtualState;
  readonly after: string;
}

interface PlannedDelete {
  readonly operation: "delete";
  readonly path: string;
  readonly before: VirtualState;
}

interface PlannedMove {
  readonly operation: "move";
  readonly path: string;
  readonly destination: string;
  readonly sourceBefore: VirtualState;
  readonly destinationBefore: VirtualState;
  readonly after: string;
}

type PlannedOperation = PlannedWrite | PlannedDelete | PlannedMove;

function stateDescription(state: VirtualState): string {
  if (state.kind === "missing") return "missing";
  if (state.kind === "directory") return "a directory";
  if (state.kind === "other") return "a non-regular file";
  return "a file";
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function canonicalizePath(path: string): Promise<string> {
  const absolutePath = resolve(path);
  try {
    return await realpath(absolutePath);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    const parent = dirname(absolutePath);
    if (parent === absolutePath) return absolutePath;
    return join(await canonicalizePath(parent), basename(absolutePath));
  }
}

function swapAsciiCase(value: string): string {
  return value.replace(/[a-zA-Z]/gu, (character) =>
    character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase(),
  );
}

async function detectCaseInsensitivePath(path: string): Promise<boolean> {
  let current = resolve(path);
  while (true) {
    const parent = dirname(current);
    if (parent === current) break;
    const variant = swapAsciiCase(basename(current));
    if (variant !== basename(current)) {
      let originalMetadata: Awaited<ReturnType<typeof stat>>;
      try {
        originalMetadata = await stat(current);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
        current = parent;
        continue;
      }
      try {
        const variantMetadata = await stat(join(parent, variant));
        return (
          originalMetadata.dev === variantMetadata.dev &&
          originalMetadata.ino === variantMetadata.ino
        );
      } catch (error) {
        if (isMissingPathError(error)) return false;
        throw error;
      }
    }
    current = parent;
  }

  // Windows paths are case-insensitive by default. A macOS volume is usually
  // case-insensitive too when no existing path component was available to probe.
  return process.platform === "win32" || process.platform === "darwin";
}

async function readState(path: string): Promise<VirtualState> {
  try {
    const metadata = await stat(path);
    if (metadata.isDirectory()) return { kind: "directory" };
    if (!metadata.isFile()) return { kind: "other" };
    return { kind: "file", content: await readFile(path, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw error;
  }
}

async function withMutationQueues<T>(
  paths: readonly string[],
  action: () => Promise<T>,
): Promise<T> {
  const uniquePaths = [...new Set(paths)].sort();
  const acquire = async (index: number): Promise<T> => {
    if (index === uniquePaths.length) return action();
    return withFileMutationQueue(uniquePaths[index], () => acquire(index + 1));
  };
  return acquire(0);
}

function assertSameState(actual: VirtualState, expected: VirtualState, path: string): void {
  if (actual.kind !== expected.kind) {
    throw new Error(
      `${path} changed while applying the patch: expected ${stateDescription(expected)}, found ${stateDescription(actual)}`,
    );
  }
  if (actual.kind === "file" && expected.kind === "file" && actual.content !== expected.content) {
    throw new Error(`${path} changed while applying the patch`);
  }
}

async function pathsReferToSameFile(left: string, right: string): Promise<boolean> {
  try {
    const [leftMetadata, rightMetadata] = await Promise.all([stat(left), stat(right)]);
    return (
      leftMetadata.isFile() &&
      rightMetadata.isFile() &&
      leftMetadata.dev === rightMetadata.dev &&
      leftMetadata.ino === rightMetadata.ino
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function commitOperation(
  operation: PlannedOperation,
  caseInsensitivePaths: boolean,
  signal: AbortSignal | undefined,
): Promise<void> {
  const throwIfAborted = () => {
    if (signal?.aborted) throw new Error("Operation aborted");
  };
  throwIfAborted();

  if (operation.operation === "move") {
    assertSameState(await readState(operation.path), operation.sourceBefore, operation.path);
    assertSameState(
      await readState(operation.destination),
      operation.destinationBefore,
      operation.destination,
    );
    const sameFile = await pathsReferToSameFile(operation.path, operation.destination);
    const destinationIsSymlink = sameFile
      ? await lstat(operation.destination)
          .then((metadata) => metadata.isSymbolicLink())
          .catch(() => false)
      : false;
    const isCaseOnlyAlias =
      sameFile &&
      caseInsensitivePaths &&
      (await canonicalizePath(operation.path)).toLowerCase() ===
        (await canonicalizePath(operation.destination)).toLowerCase();
    if (isCaseOnlyAlias || destinationIsSymlink) {
      await writeFile(operation.path, operation.after, "utf8");
      await rename(operation.path, operation.destination);
    } else {
      await mkdir(dirname(operation.destination), { recursive: true });
      await writeFile(operation.destination, operation.after, "utf8");
      await unlink(operation.path);
    }
    throwIfAborted();
    return;
  }

  assertSameState(await readState(operation.path), operation.before, operation.path);
  if (operation.operation === "add" || operation.operation === "update") {
    await mkdir(dirname(operation.path), { recursive: true });
    await writeFile(operation.path, operation.after, "utf8");
  } else {
    await unlink(operation.path);
  }
  throwIfAborted();
}

function relativeOrOriginal(path: string, cwd: string): string {
  const absoluteCwd = resolve(cwd);
  const absolutePath = resolve(path);
  const relativePath = relative(absoluteCwd, absolutePath);
  if (relativePath === "") return ".";
  if (!relativePath.startsWith("..") && !isAbsolute(relativePath)) return relativePath;
  return absolutePath;
}

function operationDiff(operation: PlannedOperation): AppliedPatchChange {
  if (operation.operation === "move") {
    return {
      operation: "move",
      path: operation.path,
      destination: operation.destination,
      before: operation.sourceBefore.kind === "file" ? operation.sourceBefore.content : "",
      after: operation.after,
    };
  }
  return {
    operation: operation.operation,
    path: operation.path,
    before: operation.before.kind === "file" ? operation.before.content : "",
    after: operation.operation === "delete" ? "" : operation.after,
  };
}

function statusForOperation(operation: PlannedOperation): "A" | "M" | "D" {
  if (operation.operation === "add") return "A";
  if (operation.operation === "delete") return "D";
  return "M";
}

function displayPath(operation: PlannedOperation): string {
  return operation.operation === "move" ? operation.destination : operation.path;
}

export async function applyPatch(
  input: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<ApplyPatchResult> {
  const document = parseApplyPatch(input);
  if (document.hunks.length === 0) throw new Error("apply_patch: no files were modified");

  const caseInsensitivePaths = await detectCaseInsensitivePath(cwd);
  const virtualStates = new Map<string, VirtualState>();
  const getStateKey = async (path: string): Promise<string> => {
    const canonicalPath = await canonicalizePath(path);
    return caseInsensitivePaths ? canonicalPath.toLowerCase() : canonicalPath;
  };
  const getState = async (path: string): Promise<VirtualState> => {
    const key = await getStateKey(path);
    const cached = virtualStates.get(key);
    if (cached !== undefined) return cached;
    const state = await readState(path);
    virtualStates.set(key, state);
    return state;
  };
  const setState = async (path: string, state: VirtualState) => {
    virtualStates.set(await getStateKey(path), state);
  };
  const ensureParentAvailable = async (path: string): Promise<void> => {
    let parent = dirname(path);
    const missingParents: string[] = [];
    while (true) {
      const state = await getState(parent);
      if (state.kind === "directory") {
        for (const missingParent of missingParents) {
          await setState(missingParent, { kind: "directory" });
        }
        return;
      }
      if (state.kind === "file" || state.kind === "other") {
        throw new Error(`cannot create ${path}: parent ${parent} is ${stateDescription(state)}`);
      }
      missingParents.push(parent);
      const next = dirname(parent);
      if (next === parent) {
        for (const missingParent of missingParents) {
          await setState(missingParent, { kind: "directory" });
        }
        return;
      }
      parent = next;
    }
  };
  const operations: PlannedOperation[] = [];

  for (const hunk of document.hunks) {
    if (signal?.aborted) throw new Error("Operation aborted");
    const sourcePath = resolve(cwd, hunk.path);
    if (hunk.kind === "add") {
      const before = await getState(sourcePath);
      if (before.kind === "directory" || before.kind === "other") {
        throw new Error(`cannot add ${hunk.path}: path is ${stateDescription(before)}`);
      }
      await ensureParentAvailable(sourcePath);
      operations.push({ operation: "add", path: sourcePath, before, after: hunk.contents });
      await setState(sourcePath, { kind: "file", content: hunk.contents });
      continue;
    }

    if (hunk.kind === "delete") {
      const before = await getState(sourcePath);
      if (before.kind !== "file") {
        throw new Error(`cannot delete ${hunk.path}: path is ${stateDescription(before)}`);
      }
      operations.push({ operation: "delete", path: sourcePath, before });
      await setState(sourcePath, { kind: "missing" });
      continue;
    }

    const before = await getState(sourcePath);
    if (before.kind !== "file") {
      throw new Error(`cannot update ${hunk.path}: path is ${stateDescription(before)}`);
    }
    const after = deriveUpdatedContent(before.content, hunk.chunks, hunk.path);
    if (hunk.movePath === undefined) {
      operations.push({ operation: "update", path: sourcePath, before, after });
      await setState(sourcePath, { kind: "file", content: after });
      continue;
    }

    const destinationPath = resolve(cwd, hunk.movePath);
    if (destinationPath === sourcePath) {
      throw new Error(`cannot move ${hunk.path} to itself`);
    }
    const destinationBefore = await getState(destinationPath);
    if (destinationBefore.kind === "directory" || destinationBefore.kind === "other") {
      throw new Error(
        `cannot move to ${hunk.movePath}: path is ${stateDescription(destinationBefore)}`,
      );
    }
    await ensureParentAvailable(destinationPath);
    operations.push({
      operation: "move",
      path: sourcePath,
      destination: destinationPath,
      sourceBefore: before,
      destinationBefore,
      after,
    });
    await setState(sourcePath, { kind: "missing" });
    await setState(destinationPath, { kind: "file", content: after });
  }

  const lockedPathsByKey = new Map<string, string>();
  for (const operation of operations) {
    const sourceKey = await getStateKey(operation.path);
    if (!lockedPathsByKey.has(sourceKey)) lockedPathsByKey.set(sourceKey, operation.path);
    if (operation.operation === "move") {
      const destinationKey = await getStateKey(operation.destination);
      if (!lockedPathsByKey.has(destinationKey)) {
        lockedPathsByKey.set(destinationKey, operation.destination);
      }
    }
  }
  await withMutationQueues([...lockedPathsByKey.values()], async () => {
    for (const operation of operations) {
      await commitOperation(operation, caseInsensitivePaths, signal);
    }
  });

  const changes = operations.map(operationDiff);
  const diffParts: string[] = [];
  const patchParts: string[] = [];
  let firstChangedLine: number | undefined;
  for (const operation of operations) {
    const change = operationDiff(operation);
    const diff = generateDiffString(change.before, change.after);
    if (diff.diff.length > 0) diffParts.push(`${displayPath(operation)}\n${diff.diff}`);
    if (diff.firstChangedLine !== undefined) {
      firstChangedLine =
        firstChangedLine === undefined
          ? diff.firstChangedLine
          : Math.min(firstChangedLine, diff.firstChangedLine);
    }
    patchParts.push(
      generateUnifiedPatch(
        relativeOrOriginal(displayPath(operation), cwd),
        change.before,
        change.after,
      ),
    );
  }

  const summaryChanges = operations
    .map(
      (operation) =>
        `${statusForOperation(operation)} ${relativeOrOriginal(displayPath(operation), cwd)}`,
    )
    .join("\n");
  return {
    summary: `Success. Updated the following files:\n${summaryChanges}`,
    details: {
      diff: diffParts.join("\n\n"),
      patch: patchParts.join("\n"),
      firstChangedLine,
      changes,
    },
  };
}
