import { describe, expect, it } from "vitest";

describe("@gitlib/appsec", () => {
  it("resolves by its package name, as the apps will import it", async () => {
    const appsec = await import("@gitlib/appsec");
    expect(appsec.APPSEC_PACKAGE_NAME).toBe("@gitlib/appsec");
  });
});
