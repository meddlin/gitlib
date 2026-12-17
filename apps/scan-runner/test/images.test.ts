import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCKERFILE, imageReference, parseDockerfile, substitute } from "../src/dockerfile.js";
import { runImageJob } from "../src/image.js";
import { bearerChallenge, isPublicRegistryHost, RegistryAuthError, RegistryClient, RegistryError } from "../src/registry.js";
import { Git } from "../src/repo.js";
import { ToolVersions } from "../src/tools.js";
import { BASE_ENV, cleanTemps, context, fake, FAKE_SYFT, tempDir } from "./helpers.js";

afterEach(cleanTemps);

describe("parseDockerfile", () => {
  it("names each FROM's image, filling in build arguments with defaults and skipping scratch and earlier stages", () => {
    const text = [
      "# syntax=docker/dockerfile:1",
      "ARG NODE=24.24.0",
      "ARG REGISTRY=ghcr.io \\",
      "    OWNER=acme",
      "FROM node:${NODE}-slim AS build",
      "RUN npm ci",
      "FROM --platform=$BUILDPLATFORM golang:1.25@sha256:" + "a".repeat(64) + " AS tools",
      "FROM ${REGISTRY}/${OWNER}/base:${TAG:-stable}",
      "COPY --from=build /app /app",
      "FROM build AS test",
      "FROM scratch",
      "from --platform=linux/arm64 python",
    ].join("\n");
    const { images, unresolved } = parseDockerfile(text, "deploy/Dockerfile");
    expect(unresolved).toEqual([]);
    expect(images.map((image) => [image.line, image.stage, image.alias, image.image, image.tag, image.digest, image.platform, image.final])).toEqual([
      [5, 0, "build", "docker.io/library/node", "24.24.0-slim", null, null, false],
      [7, 1, "tools", "docker.io/library/golang", "1.25", `sha256:${"a".repeat(64)}`, null, false],
      [8, 2, null, "ghcr.io/acme/base", "stable", null, null, false],
      [12, 5, null, "docker.io/library/python", "latest", null, "linux/arm64", true],
    ]);
    expect(images.every((image) => image.file === "deploy/Dockerfile")).toBe(true);
  });

  it("reports a FROM that needs a build argument with no default", () => {
    const { images, unresolved } = parseDockerfile("ARG BASE\nFROM $BASE\nFROM alpine:3.20\n", "Dockerfile");
    expect(unresolved).toEqual([{ file: "Dockerfile", line: 2, reason: "$BASE needs a build argument that has no default" }]);
    expect(images).toEqual([expect.objectContaining({ image: "docker.io/library/alpine", tag: "3.20", final: true })]);
  });

  it("reads image references as Docker does", () => {
    expect(imageReference("node")).toEqual({ image: "docker.io/library/node", tag: "latest", digest: null });
    expect(imageReference("bitnami/redis:7")).toEqual({ image: "docker.io/bitnami/redis", tag: "7", digest: null });
    expect(imageReference("index.docker.io/library/node:22")).toEqual({ image: "docker.io/library/node", tag: "22", digest: null });
    expect(imageReference("registry.example.com:5000/team/app:1.2")).toEqual({ image: "registry.example.com:5000/team/app", tag: "1.2", digest: null });
    expect(imageReference(`ghcr.io/anchore/syft:v1@sha256:${"b".repeat(64)}`)).toEqual({ image: "ghcr.io/anchore/syft", tag: "v1", digest: `sha256:${"b".repeat(64)}` });
    expect(imageReference("Node:22")).toBeNull();
    expect(imageReference("node@sha256:short")).toBeNull();
    expect(substitute("${A:-x}-${B:+y}-$C", new Map([["B", "1"], ["C", "c"]]))).toBe("x-y-c");
    expect(substitute("$MISSING", new Map())).toBeNull();
  });

  it("finds Dockerfiles by the names Docker, Podman and Trivy use", () => {
    for (const path of ["Dockerfile", "deploy/Dockerfile.prod", "Containerfile", "web.Dockerfile", "a/b/api.containerfile"]) expect(DOCKERFILE.test(path)).toBe(true);
    for (const path of ["Dockerfile/README.md", "docs/dockerfile.md", "notDockerfile"]) expect(DOCKERFILE.test(path)).toBe(false);
  });
});

/** A registry on localhost speaking the OCI distribution API, with a token server, as Docker Hub does. */
class FakeRegistry {
  server!: Server;
  readonly requests: string[] = [];
  readonly manifests = new Map<string, { type: string; body: string }>();
  token = "t0ken";
  requireToken = true;
  wrongDigestFor: string | null = null;

  digestOf(body: string): string {
    return `sha256:${createHash("sha256").update(body).digest("hex")}`;
  }

  /** Adds a manifest under its digest (and `tag`, if given); returns the digest. */
  add(repository: string, type: string, value: unknown, tag?: string): string {
    const body = JSON.stringify(value);
    const digest = this.digestOf(body);
    this.manifests.set(`${repository}@${digest}`, { type, body });
    if (tag) this.manifests.set(`${repository}:${tag}`, { type, body });
    return digest;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://registry");
      this.requests.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/token") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: this.token }));
        return;
      }
      const match = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(url.pathname);
      if (!match) return void res.writeHead(404).end();
      if (this.requireToken && req.headers.authorization !== `Bearer ${this.token}`) {
        const port = (this.server.address() as AddressInfo).port;
        res.writeHead(401, { "www-authenticate": `Bearer realm="http://127.0.0.1:${port}/token",service="registry.test",scope="repository:${match[1]}:pull"` }).end();
        return;
      }
      const reference = match[2]!;
      const entry = this.manifests.get(`${match[1]}${reference.startsWith("sha256:") ? "@" : ":"}${reference}`);
      if (!entry) return void res.writeHead(404).end();
      const body = this.wrongDigestFor === reference ? `${entry.body} ` : entry.body;
      res.writeHead(200, { "content-type": entry.type }).end(body);
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

describe("RegistryClient", () => {
  let registry: FakeRegistry;
  let client: RegistryClient;
  let amd64: string;
  let arm64: string;
  let index: string;

  beforeEach(async () => {
    registry = new FakeRegistry();
    const base = await registry.start();
    client = new RegistryClient({ baseUrl: () => base, realmAllowed: (realm) => realm.hostname === "127.0.0.1" });
    const manifest = (layers: number[]) => ({ schemaVersion: 2, mediaType: OCI_MANIFEST, config: { size: 1000 }, layers: layers.map((size) => ({ size })) });
    amd64 = registry.add("library/node", OCI_MANIFEST, manifest([50_000_000, 20_000_000]));
    arm64 = registry.add("library/node", OCI_MANIFEST, manifest([40_000_000]));
    index = registry.add(
      "library/node",
      OCI_INDEX,
      {
        schemaVersion: 2,
        mediaType: OCI_INDEX,
        manifests: [
          { mediaType: OCI_MANIFEST, digest: amd64, platform: { os: "linux", architecture: "amd64" } },
          { mediaType: OCI_MANIFEST, digest: arm64, platform: { os: "linux", architecture: "arm64", variant: "v8" } },
          { mediaType: OCI_MANIFEST, digest: amd64, platform: { os: "unknown", architecture: "unknown" } },
        ],
      },
      "24-slim",
    );
  });
  afterEach(() => registry.stop());

  it("resolves a tag through the image index to the platform's manifest, with a token from the registry's token server", async () => {
    expect(await client.resolve("docker.io/library/node", "24-slim", "linux/amd64")).toEqual({ digest: amd64, indexDigest: index, sizeBytes: 70_001_000 });
    expect(await client.resolve("docker.io/library/node", "24-slim", "linux/arm64")).toEqual({ digest: arm64, indexDigest: index, sizeBytes: 40_001_000 });
    expect(registry.requests[0]).toBe("GET /v2/library/node/manifests/24-slim");
    expect(registry.requests).toContain("GET /token?service=registry.test&scope=repository%3Alibrary%2Fnode%3Apull");
    // The token is kept for the repository.
    expect(registry.requests.filter((request) => request.startsWith("GET /token"))).toHaveLength(1);
  });

  it("refuses a manifest whose content is not the digest it was asked for", async () => {
    registry.wrongDigestFor = amd64;
    await expect(client.resolve("docker.io/library/node", "24-slim", "linux/amd64")).rejects.toThrow("refusing it");
  });

  it("says what is wrong: no image for the platform, not found, a login needed", async () => {
    await expect(client.resolve("docker.io/library/node", "24-slim", "linux/s390x")).rejects.toThrow("has no image for linux/s390x");
    await expect(client.resolve("docker.io/library/node", "99", "linux/amd64")).rejects.toThrow(RegistryError);
    registry.token = "other";
    const noLogin = new RegistryClient({ baseUrl: () => `http://127.0.0.1:${(registry.server.address() as AddressInfo).port}` });
    // The token server is on 127.0.0.1, which only tests allow: without that, it is not asked.
    await expect(noLogin.resolve("docker.io/library/node", "24-slim", "linux/amd64")).rejects.toThrow(RegistryAuthError);
  });

  it("only goes to public registries, never to an address on the runner's own network", async () => {
    for (const host of ["web:4000", "localhost:5000", "10.0.0.5", "meilisearch", "registry.local", "[::1]:5000"]) {
      expect(isPublicRegistryHost(host)).toBe(false);
      await expect(client.resolve(`${host}/x/y`, "1", "linux/amd64")).rejects.toThrow("is not a public registry");
    }
    for (const host of ["docker.io", "ghcr.io", "registry.example.com:5000", "quay.io"]) expect(isPublicRegistryHost(host)).toBe(true);
    expect(bearerChallenge('Bearer realm="https://auth.docker.io/token",service="registry.docker.io"')).toEqual({ realm: "https://auth.docker.io/token", service: "registry.docker.io", scope: null });
    expect(bearerChallenge('Bearer realm="http://auth.docker.io/token"')).toBeNull();
    expect(bearerChallenge('Bearer realm="https://169.254.169.254/latest"')).toBeNull();
    expect(bearerChallenge('Basic realm="x"')).toBeNull();
  });
});

describe("runImageJob", () => {
  const request = (overrides: Record<string, unknown> = {}) => ({
    jobId: "image-1",
    type: "image" as const,
    image: "docker.io/library/node",
    reference: "24-slim",
    platform: "linux/amd64",
    maxBytes: 1024 * 1024 * 1024,
    knownDigests: [] as string[],
    ...overrides,
  });
  const resolved = { digest: `sha256:${"1".repeat(64)}`, indexDigest: `sha256:${"2".repeat(64)}`, sizeBytes: 80_000_000 };
  const registry = { resolve: async () => resolved } as unknown as RegistryClient;

  async function deps(script: Record<string, unknown>) {
    const scripts = await tempDir("scripts");
    const syft = await fake(FAKE_SYFT, scripts, script);
    return { registry, syft, versions: new ToolVersions({ syft, osvScanner: [], gitleaks: [], opengrep: [], trivy: [] }, new Git({ baseEnv: BASE_ENV }), BASE_ENV), maxOutputBytes: 1024 * 1024, baseEnv: BASE_ENV };
  }

  it("pulls an image gitlib has no SBOM of, by digest, with Syft's own registry client", async () => {
    const jobDir = join(await tempDir("job"), "image-1");
    await mkdir(jobDir);
    const seenFile = join(await tempDir("seen"), "seen.json");
    const result = await runImageJob(request(), context(jobDir), await deps({ seenFile, components: [{ type: "library", name: "libc6", version: "2.36", purl: "pkg:deb/debian/libc6@2.36?distro=debian-12" }] }));
    expect(result).toMatchObject({ outcome: "sbom", ...resolved, tool: { name: "syft" }, sbom: { bomFormat: "CycloneDX", components: [expect.objectContaining({ name: "libc6" })] } });
    const seen = JSON.parse(await (await import("node:fs/promises")).readFile(seenFile, "utf8")) as { args: string[]; env: Record<string, string> };
    expect(seen.args[0]).toBe(`registry:docker.io/library/node@${resolved.digest}`);
    expect(seen.env.TMPDIR?.startsWith(jobDir)).toBe(true);
    expect(seen.env).not.toHaveProperty("SECRET_TOKEN");
  });

  it("makes no SBOM of an image it already has, or one over the size limit", async () => {
    const jobDir = await tempDir("job");
    const known = await runImageJob(request({ knownDigests: [resolved.digest] }), context(jobDir), await deps({ exitCode: 9 }));
    expect(known).toMatchObject({ outcome: "known", digest: resolved.digest, sbom: null, tool: null });
    const large = await runImageJob(request({ maxBytes: 1_000 }), context(jobDir), await deps({ exitCode: 9 }));
    expect(large).toMatchObject({ outcome: "too-large", sizeBytes: 80_000_000, sbom: null });
  });
});
