// A commit nobody matched is not clean: the repository tab must say its open issues are not known, never "no open
// dependency issues". Found by the first run against the real scan runner, where OSV-Scanner crashed on every SBOM of a
// repository whose workflows use an action with an advisory, and the tab still said there were none.

import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CommitState, CopyIssues } from "@gitlib/appsec";
import { RepoIssues } from "../src/components/appsec-issues";

const NO_ISSUES: CopyIssues = { copy: "local:alpha", lineage: "a".repeat(40), issues: [], gone: [], unsorted: 0, log: [] };

const render = (tipState: CommitState | null) =>
  renderToString(createElement(RepoIssues, { view: NO_ISSUES, copy: NO_ISSUES.copy, tipState, onChanged: () => {} }));

describe("RepoIssues with no open issues", () => {
  it("says the tip is clean only when it was matched", () => {
    expect(render("clean")).toContain("No open dependency issues at the default-branch tip.");
    expect(render(null)).toContain("No open dependency issues at the default-branch tip.");
  });

  it.each([
    ["match-failed", "Not known: matching the default-branch tip against advisories failed. See Scans below."],
    ["not-matched", "Not known: the default-branch tip has not been matched against advisories yet. See Scans below."],
    ["scan-failed", "Not known: scanning the default-branch tip failed. See Scans below."],
    ["not-scanned", "Not known: the default-branch tip has not been scanned yet. See Scans below."],
  ] as const)("says it is not known when the tip is %s", (state, words) => {
    const html = render(state);
    expect(html).toContain(words);
    expect(html).not.toContain("No open dependency issues");
  });
});
