import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Route as RootRoute } from "../src/routes/__root";

const publicDir = path.resolve(import.meta.dirname, "../public");
const served = (url: string) => path.join(publicDir, url.replace(/^\//, ""));

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

const manifest = JSON.parse(fs.readFileSync(served("/manifest.webmanifest"), "utf-8")) as {
  start_url: string;
  scope: string;
  display: string;
  icons: ManifestIcon[];
  shortcuts: { url: string; icons: { src: string }[] }[];
};

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): string {
  const header = fs.readFileSync(file).subarray(0, 24);
  expect(header.subarray(1, 4).toString("ascii")).toBe("PNG");
  return `${header.readUInt32BE(16)}x${header.readUInt32BE(20)}`;
}

describe("web app manifest", () => {
  it("opens standalone on the projects list, within the whole site", () => {
    expect(manifest).toMatchObject({ display: "standalone", start_url: "/projects", scope: "/" });
  });

  it("lists icons that exist at the sizes it claims, a maskable one among them", () => {
    for (const icon of manifest.icons) {
      expect(fs.existsSync(served(icon.src)), icon.src).toBe(true);
      if (icon.type === "image/png") expect(pngSize(served(icon.src))).toBe(icon.sizes);
    }
    expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);
    expect(manifest.icons.some((icon) => icon.sizes === "512x512")).toBe(true);
    for (const shortcut of manifest.shortcuts) for (const icon of shortcut.icons) expect(fs.existsSync(served(icon.src))).toBe(true);
  });

  it("has an apple-touch-icon iOS can use: 180px and without transparency", () => {
    const file = served("/icons/apple-touch-icon.png");
    expect(pngSize(file)).toBe("180x180");
    // IHDR colour type 2 is RGB, no alpha channel: iOS fills transparent pixels with black.
    expect(fs.readFileSync(file)[25]).toBe(2);
  });
});

describe("service worker", () => {
  const worker = fs.readFileSync(served("/sw.js"), "utf-8");

  it("caches only files that exist", () => {
    const list = /const SHELL_FILES = (\[[^\]]*\]);/.exec(worker)?.[1];
    expect(list).toBeDefined();
    for (const file of JSON.parse(list!) as string[]) expect(fs.existsSync(served(file)), file).toBe(true);
  });

  it("never answers server calls or pages from a cache", () => {
    // Pages go to the network and fall back only to the offline page; fingerprinted assets are the only cache hits.
    expect(worker).toContain('request.mode === "navigate"');
    expect(worker).toContain("event.respondWith(fetch(request).catch(() => offlinePage()))");
    expect(worker).toMatch(/url\.pathname\.startsWith\("\/assets\/"\)\) event\.respondWith\(cacheFirst/);
    // Those two are the only requests it answers; everything else falls through to the network.
    expect(worker.match(/event\.respondWith\(/g)).toHaveLength(2);
  });
});

describe("document head", () => {
  const head = RootRoute.options.head!({} as never) as {
    meta: Record<string, string>[];
    links: Record<string, string>[];
  };

  it("lets the page reach the screen's edges so it can pad for the notch and home indicator", () => {
    expect(head.meta.find((tag) => tag.name === "viewport")?.content).toContain("viewport-fit=cover");
  });

  it("links the manifest and the icons", () => {
    const links = head.links.map((link) => `${link.rel} ${link.href}`);
    expect(links).toContain("manifest /manifest.webmanifest");
    expect(links).toContain("apple-touch-icon /icons/apple-touch-icon.png");
    for (const link of head.links.filter((entry) => entry.rel !== "stylesheet")) {
      expect(fs.existsSync(served(link.href!)), link.href).toBe(true);
    }
  });

  it("marks the page as an installable app on iOS", () => {
    const names = head.meta.map((tag) => tag.name);
    expect(names).toEqual(expect.arrayContaining(["apple-mobile-web-app-capable", "apple-mobile-web-app-title"]));
  });
});
