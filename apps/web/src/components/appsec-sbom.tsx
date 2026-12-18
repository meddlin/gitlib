import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "#/components/ui/button";
import { RelativeTime } from "#/components/relative-time";
import { shortCommit, shortDigest } from "#/components/appsec-findings";
import { exportHref, type ExportLink } from "#/lib/appsec-export";
import { getDiffChoices, getSbomDiff, type DiffChoiceView, type SbomDiffView } from "#/server/appsec-exports";

// The SBOM view's downloads and the difference between two commits (E7 step 5). Every download is a plain link to
// /api/appsec/export, which checks the export for secrets before it sends it.

/** A row of download links. */
export function ExportLinks({ label, links }: { label: string; links: { text: string; link: ExportLink; title?: string }[] }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" data-testid="export-links">
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <Download className="size-3.5" aria-hidden />
        {label}
      </span>
      {links.map((entry) => (
        <a key={entry.text} href={exportHref(entry.link)} download className="underline" title={entry.title}>
          {entry.text}
        </a>
      ))}
    </p>
  );
}

/** Downloads of one SBOM: a commit's, or (with `image`) one of its base images'. */
export function SbomExportLinks({ repo, commit, image }: { repo: string; commit: string; image?: string }) {
  const base = { what: "sbom" as const, repo, ref: commit, image: image ?? null };
  return (
    <ExportLinks
      label="Download SBOM"
      links={[
        { text: "CycloneDX", link: { ...base, format: "cyclonedx" }, title: "The CycloneDX document Syft made, as gitlib stored it" },
        { text: "SPDX", link: { ...base, format: "spdx" }, title: "SPDX 2.3, made from the same components" },
      ]}
    />
  );
}

/** Downloads of findings (every kind) and of triage, for one watched repository or (without `repo`) every one. */
export function FindingsExports({ repo }: { repo?: string }) {
  const scope = repo ? { repo } : {};
  return (
    <section className="grid gap-1" aria-label="Exports" data-testid="findings-exports">
      <ExportLinks
        label={repo ? "Download this repository's issues" : "Download every watched repository's issues"}
        links={[
          { text: "SARIF", link: { what: "findings", format: "sarif", ...scope } },
          { text: "JSON", link: { what: "findings", format: "json", ...scope } },
          { text: "CSV", link: { what: "findings", format: "csv", ...scope } },
          { text: "Triage (OpenVEX)", link: { what: "vex", ...scope }, title: "The suppressions in force on dependency issues, as OpenVEX statements" },
        ]}
      />
      <p className="text-xs text-muted-foreground">
        Secrets are exported by their issue id, where they were committed and their rotation status: never a value or the code around one.
      </p>
    </section>
  );
}

const SEVERITY_TEXT: Record<string, string> = { critical: "critical", high: "high", medium: "medium", low: "low", none: "none", unknown: "unknown" };
const KIND_TEXT: Record<string, string> = { dependency: "dependency", code: "code", infrastructure: "configuration", secret: "secret" };

/** Compare two commits of a repository (its tip and tags): packages, base images, and issues fixed and introduced. */
export function SbomCompare({ relativePath }: { relativePath: string }) {
  const [choices, setChoices] = useState<DiffChoiceView[] | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [diff, setDiff] = useState<SbomDiffView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    getDiffChoices({ data: { relativePath } }).then(
      (loaded) => {
        setChoices(loaded);
        // By default the newest tag against the tip, or the two newest tags.
        const tip = loaded.find((choice) => choice.spec === "tip");
        const tags = loaded.filter((choice) => choice.spec !== "tip");
        setTo(tip?.spec ?? tags[0]?.spec ?? "");
        setFrom((tip ? tags.find((tag) => tag.commit !== tip.commit) : tags[1])?.spec ?? "");
      },
      () => setError("Could not load this repository's tags."),
    );
  }, [relativePath]);

  async function compare() {
    setLoading(true);
    setError(null);
    try {
      const result = await getSbomDiff({ data: { relativePath, from, to } });
      if (result.ok) setDiff(result.diff);
      else setError(result.error);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not compare them.");
    } finally {
      setLoading(false);
    }
  }

  if (choices !== null && choices.length < 2) return null;
  const select = (label: string, value: string, set: (value: string) => void) => (
    <label className="grid gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <select className="h-8 border bg-background px-2 font-mono text-sm" value={value} onChange={(event) => set(event.target.value)} aria-label={label}>
        <option value="">Choose…</option>
        {(choices ?? []).map((choice) => (
          <option key={choice.spec} value={choice.spec}>
            {choice.label} ({shortCommit(choice.commit)})
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section className="grid gap-3" aria-labelledby="compare-heading" data-testid="sbom-compare">
      <h3 id="compare-heading" className="text-base font-semibold">
        Compare releases
      </h3>
      <p className="max-w-xl text-sm text-muted-foreground">
        What changed between two tags (or a tag and the tip): packages added, removed or upgraded, base images, and the issues fixed and introduced,
        as gitlib knows them now.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        {select("From", from, setFrom)}
        {select("To", to, setTo)}
        <Button type="button" variant="outline" size="sm" disabled={!from || !to || from === to || loading} onClick={() => void compare()}>
          {loading ? "Comparing…" : "Compare"}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {diff ? <SbomDiffDetails diff={diff} /> : null}
    </section>
  );
}

function Versions({ versions }: { versions: string[] }) {
  return <span className="font-mono text-muted-foreground">{versions.filter(Boolean).join(", ") || "no version"}</span>;
}

export function SbomDiffDetails({ diff }: { diff: SbomDiffView }) {
  const side = (entry: SbomDiffView["from"]) => (entry.refs.length > 0 ? entry.refs.map((ref) => ref.name).join(", ") : entry.spec);
  const { packages, images, issues } = diff;
  const nothing = packages.added.length + packages.removed.length + packages.changed.length === 0;
  return (
    <div className="grid gap-4 text-sm" data-testid="sbom-diff">
      <p className="text-xs text-muted-foreground">
        From <span className="font-mono">{side(diff.from)}</span> ({shortCommit(diff.from.commit)}) to <span className="font-mono">{side(diff.to)}</span> (
        {shortCommit(diff.to.commit)}), read <RelativeTime iso={diff.readAt} />.
      </p>
      {!diff.comparable ? (
        <p role="status" className="border bg-muted/40 px-3 py-2 text-xs">
          {!diff.from.sbom ? side(diff.from) : side(diff.to)} has no SBOM yet, so its packages can't be compared. Scan it first.
        </p>
      ) : (
        <div className="grid gap-2">
          <p className="font-medium">
            Packages: {packages.added.length} added, {packages.removed.length} removed, {packages.changed.length} changed, {packages.unchanged} unchanged
          </p>
          {nothing ? <p className="text-xs text-muted-foreground">The same packages at both.</p> : null}
          <ul className="grid gap-0.5 text-xs">
            {packages.added.map((pkg) => (
              <li key={`+${pkg.package}${pkg.manifest}`}>
                <span className="text-emerald-700 dark:text-emerald-400">added</span> <span className="font-mono">{pkg.name}</span> <Versions versions={pkg.versions} />{" "}
                <span className="text-muted-foreground">{pkg.manifest}</span>
              </li>
            ))}
            {packages.removed.map((pkg) => (
              <li key={`-${pkg.package}${pkg.manifest}`}>
                <span className="text-destructive">removed</span> <span className="font-mono">{pkg.name}</span> <Versions versions={pkg.versions} />{" "}
                <span className="text-muted-foreground">{pkg.manifest}</span>
              </li>
            ))}
            {packages.changed.map((pkg) => (
              <li key={`~${pkg.package}${pkg.manifest}`}>
                <span className="text-amber-700 dark:text-amber-400">changed</span> <span className="font-mono">{pkg.name}</span> <Versions versions={pkg.from} /> →{" "}
                <Versions versions={pkg.to} /> <span className="text-muted-foreground">{pkg.manifest}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {images.added.length + images.removed.length + images.changed.length > 0 ? (
        <div className="grid gap-1">
          <p className="font-medium">Base images</p>
          <ul className="grid gap-0.5 text-xs">
            {images.added.map((image) => (
              <li key={`+${image.file}${image.image}`}>
                added <span className="font-mono">{image.image}:{image.reference}</span> <span className="text-muted-foreground">in {image.file}</span>
              </li>
            ))}
            {images.removed.map((image) => (
              <li key={`-${image.file}${image.image}`}>
                removed <span className="font-mono">{image.image}:{image.reference}</span> <span className="text-muted-foreground">in {image.file}</span>
              </li>
            ))}
            {images.changed.map((image) => (
              <li key={`~${image.file}${image.image}`}>
                changed <span className="font-mono">{image.image}</span> {image.from.reference}
                {image.from.digest ? ` (${shortDigest(image.from.digest.replace(/^sha256:/, ""))})` : ""} → {image.to.reference}
                {image.to.digest ? ` (${shortDigest(image.to.digest.replace(/^sha256:/, ""))})` : ""} <span className="text-muted-foreground">in {image.file}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid gap-2">
        <p className="font-medium">
          Issues: {issues.fixed.length} fixed, {issues.introduced.length} introduced, {issues.unchanged} at both
        </p>
        {issues.compared.length < 3 ? (
          <p className="text-xs text-muted-foreground">
            Compared: {issues.compared.map((kind) => KIND_TEXT[kind]).join(", ") || "nothing"}. A kind not scanned at both commits is left out. Secrets are
            found in history, not in one commit: the Secrets section lists them.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">Secrets are found in history, not in one commit: the Secrets section lists them.</p>
        )}
        <IssueList title="Fixed" issues={issues.fixed} />
        <IssueList title="Introduced" issues={issues.introduced} />
      </div>
    </div>
  );
}

function IssueList({ title, issues }: { title: string; issues: SbomDiffView["issues"]["fixed"] }) {
  if (issues.length === 0) return null;
  return (
    <div className="grid gap-1">
      <p className="text-xs font-medium">
        {title} ({issues.length})
      </p>
      <ul className="grid gap-0.5 text-xs">
        {issues.map((issue) => (
          <li key={issue.issue} className="flex flex-wrap gap-x-2">
            <span className="font-mono text-muted-foreground">{issue.handle}</span>
            <span>{KIND_TEXT[issue.kind]}</span>
            <span className="text-muted-foreground">{SEVERITY_TEXT[issue.severity]}</span>
            <span className="font-medium">{issue.title}</span>
            <span className="text-muted-foreground">
              {issue.where}
              {issue.line !== null ? `:${issue.line}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
