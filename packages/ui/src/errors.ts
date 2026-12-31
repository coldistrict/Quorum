import { MAX_DOCUMENT_CHARACTERS, MIN_COMBINED_PLANNING_CALLS, MIN_PLANNING_CALLS_PER_PROVIDER, PLANNING_FILE_BUDGET_BYTES, PLANNING_PROFILES } from "@collab/contracts";
import { desktop } from "./desktop.ts";

const ERROR_MESSAGES: Record<string, string> = {
  SESSION_MISSING: desktop
    ? "Your session ended before this was sent. It has been renewed. Check history, then try again."
    : "Reopen Duet to restore your browser session, then try again.",
  SESSION_INVALID_OR_EXPIRED: desktop
    ? "Your session expired before this was sent. It has been renewed. Check history, then try again."
    : "Your session has expired. Reopen Duet to sign in again.",
  CSRF_REJECTED: "The browser session changed in another tab. Try again.",
  STALE_COUNCIL_DISCLOSURE: "Council limits changed. Reload and review the current limits before starting.",
  INVALID_PLANNING_PROFILE: "Choose Quick, Standard or Deep review.",
  INVALID_WORK_BUDGET: `Choose whole numbers up to ${PLANNING_PROFILES.deep.perProvider} calls each and ${PLANNING_PROFILES.deep.maxCalls} combined.`,
  INVALID_MAX_DURATION_MINUTES: `Choose a whole number from 1 to ${PLANNING_PROFILES.deep.maxDurationMinutes} minutes.`,
  PLANNING_BUDGET_TOO_SMALL: `Allow at least ${MIN_PLANNING_CALLS_PER_PROVIDER} calls per provider and ${MIN_COMBINED_PLANNING_CALLS} combined for the first document and both reviews.`,
  ATTACHMENT_TOO_LARGE: `A selected file exceeds the shared ${PLANNING_FILE_BUDGET_BYTES / 1000} KB limit. Choose a smaller file or paste an excerpt into your brief.`,
  ATTACHMENT_PROJECT_REQUIRED: "Choose the project folder containing your selected files.",
  CONTEXT_SYMLINK_OR_NOT_FILE: "Select the original text file inside this folder. Links are excluded.",
  CONTEXT_PATH_FORBIDDEN: "Remove credential files and private keys from your selection. Choose a text file without secrets.",
  PLANNING_PROJECT_UNAVAILABLE: "This project folder has moved or is unavailable. Restore the folder or choose another project.",
  PROJECT_ANSWER_UNAVAILABLE: "The earlier answer could not be loaded. Choose another project or remove the earlier answer.",
  INVALID_PROJECT_SELECTION: "Choose a saved project or provide a different folder.",
  WORKSPACE_MUST_BE_ABSOLUTE: "Enter the full project path, choose a folder, or leave it blank.",
  WORKSPACE_NOT_DIRECTORY: "The project path must point to a folder. Choose a folder or leave it blank.",
  ENOENT: "A selected folder or file could not be found. Check the project path and selected files, or remove them to continue without that context.",
  ATTACHMENT_OUTSIDE_WORKSPACE: "Selected files must be inside the project folder. Check the paths under Context and limits.",
  TASK_GRANT_OUTSIDE_WORKSPACE:
    "A task-wide grant cannot cover paths outside the workspace, so the decision was not applied. Choose “Allow once” instead.",
  ACTION_DETAILS_REQUIRED:
    "This action needs the details field filled in before it can be applied.",
  ACTION_CARD_NOT_FOUND: "This card is no longer active. It may already have been decided.",
  ACTION_RUN_MISMATCH: "This card belongs to a different collaboration run.",
  INVALID_PLANNING_LENGTH: "Choose a brief answer or a full plan.",
  INVALID_DOCUMENT: "Paste your document or choose a text file.",
  INVALID_DOCUMENT_REVIEW: "A document review has one mode of its own. Start again with “A document I have”.",
  DOCUMENT_EMPTY: "Paste your document or choose a text file. It is empty now.",
  DOCUMENT_NOT_TEXT: "This is not plain text. Copy the text out of your document and paste it instead.",
  DOCUMENT_TOO_LONG: `This document is too long. It can have up to ${MAX_DOCUMENT_CHARACTERS.toLocaleString()} characters.`,
  FOLDER_MUST_BE_ABSOLUTE: "Enter the full folder path, or choose the folder.",
  FOLDER_NAME_UNSUPPORTED: "The folder’s path has characters that other apps cannot open. Choose another folder.",
  FOLDER_UNAVAILABLE: "This folder has moved or is unavailable. Choose another one.",
  FILE_MOVED: "The file is no longer where it was saved.",
  ANSWER_FILE_EXISTS: "The folder already has too many files with this name. Choose another folder.",
  EACCES: "This folder does not allow new files. Choose another one.",
  EPERM: "This folder does not allow new files. Choose another one.",
  EROFS: "This folder does not allow new files. Choose another one.",
  ENOSPC: "The disk is full. Free some space, then try again.",
  PLAN_NOT_FINISHED: "This review has no finished plan yet.",
  RUN_NOT_FOUND: "The collaboration run could not be found.",
  RUN_ALREADY_TERMINAL: "The collaboration has already ended.",
};

/**
 * Server errors arrive as terse machine codes (possibly with a `:detail`
 * suffix). Translate the known ones and keep the raw code visible for the
 * rest — an unexplained failure must never render as a bare code, and it
 * must never take down the whole dashboard.
 */
export function describeError(code: unknown, fallback: string): string {
  const raw = typeof code === "string" ? code : "";
  const key = raw.split(":")[0] ?? "";
  if (key && ERROR_MESSAGES[key]) return ERROR_MESSAGES[key];
  if (key === "ACTION_NOT_SUPPORTED") {
    return `The service does not support this action on this card (${raw}).`;
  }
  if (key === "UNKNOWN_PERMISSION_REQUEST") {
    return "This permission card is no longer pending — the service may have restarted. Reload the page to fetch the current state.";
  }
  return raw ? `${fallback} The service reported: ${raw}` : fallback;
}
