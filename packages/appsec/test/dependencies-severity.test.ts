import { describe, expect, it } from "vitest";
import { cvss2BaseScore, cvss3BaseScore, highestSeverity, rateAdvisory, type SeverityRating } from "../src/index.js";

describe("CVSS base scores", () => {
  it.each([
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
    ["CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", 7.2],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L", 5.3],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N", 6.1],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", 10],
    ["CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N", 5.5],
    ["CVSS:3.1/AV:P/AC:H/PR:H/UI:R/S:U/C:N/I:N/A:N", 0],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:P/RL:O", 9.8],
  ])("scores %s as %d", (vector, score) => {
    expect(cvss3BaseScore(vector)).toBe(score);
  });

  it("refuses incomplete or foreign vectors", () => {
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H")).toBeNull();
    expect(cvss3BaseScore("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N")).toBeNull();
    expect(cvss3BaseScore("AV:N/AC:L/Au:N/C:P/I:P/A:P")).toBeNull();
  });

  it.each([
    ["AV:N/AC:L/Au:N/C:P/I:P/A:P", 7.5],
    ["AV:N/AC:M/Au:N/C:P/I:N/A:N", 4.3],
    ["(AV:L/AC:L/Au:N/C:C/I:C/A:C)", 7.2],
    ["AV:N/AC:L/Au:N/C:N/I:N/A:N", 0],
  ])("scores CVSS v2 %s as %d", (vector, score) => {
    expect(cvss2BaseScore(vector)).toBe(score);
  });
});

describe("rateAdvisory", () => {
  it("prefers a CVSS v3 vector, then a label, then an Ubuntu priority, then a CVSS v2 vector", () => {
    const v3 = { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L" };
    const v2 = { type: "CVSS_V2", score: "AV:N/AC:L/Au:N/C:P/I:P/A:P" };
    const v4 = { type: "CVSS_V4", score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N" };
    expect(rateAdvisory([v3, v2], "CRITICAL")).toEqual({ level: "medium", score: 5.3, source: "CVSS_V3", vector: v3.score });
    expect(rateAdvisory([v4, v2], "MODERATE")).toEqual({ level: "medium", score: null, source: "label", vector: null });
    expect(rateAdvisory([{ type: "Ubuntu", score: "negligible" }, v2], null)).toMatchObject({ level: "low", source: "Ubuntu" });
    expect(rateAdvisory([v2], null)).toEqual({ level: "high", score: 7.5, source: "CVSS_V2", vector: v2.score });
    expect(rateAdvisory([v4], null)).toEqual({ level: "unknown", score: null, source: null, vector: null });
    expect(rateAdvisory([], "SOMETHING")).toMatchObject({ level: "unknown" });
  });

  it("takes the highest of several v3 vectors and rates scores as CVSS v3 does", () => {
    expect(
      rateAdvisory(
        [
          { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L" },
          { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" },
        ],
        null,
      ),
    ).toMatchObject({ level: "critical", score: 9.8 });
    expect(rateAdvisory([{ type: "CVSS_V3", score: "CVSS:3.1/AV:P/AC:H/PR:H/UI:R/S:U/C:N/I:N/A:N" }], null)).toMatchObject({ level: "none", score: 0 });
  });
});

describe("highestSeverity", () => {
  const rating = (level: SeverityRating["level"], score: number | null = null): SeverityRating => ({ level, score, source: score === null ? "label" : "CVSS_V3", vector: null });

  it("orders by level, then score, and lets any known level beat unknown", () => {
    expect(highestSeverity([rating("medium", 5.3), rating("high"), rating("unknown")])).toEqual(rating("high"));
    expect(highestSeverity([rating("high"), rating("high", 7.5)])).toEqual(rating("high", 7.5));
    expect(highestSeverity([rating("unknown"), rating("low")])).toEqual(rating("low"));
    expect(highestSeverity([]).level).toBe("unknown");
  });
});
