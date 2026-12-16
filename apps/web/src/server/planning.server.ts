import { MAX_ISSUE_BODY_LENGTH, MAX_ISSUE_TITLE_LENGTH } from "@gitlib/core";
import type { IssueLimits } from "./planning";

// Server-only (`.server.ts`) so the runtime import of @gitlib/core never reaches a client bundle.
export const issueLimits = (): IssueLimits => ({ title: MAX_ISSUE_TITLE_LENGTH, body: MAX_ISSUE_BODY_LENGTH });
