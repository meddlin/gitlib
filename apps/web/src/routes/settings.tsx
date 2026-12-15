import { Link, createFileRoute, useLoaderData, useRouter } from "@tanstack/react-router";
import { ArrowRight, Check } from "lucide-react";
import { useState } from "react";
import { CloneDirectorySettings } from "#/components/clone-directory-settings";
import { CommunityScoreSettings } from "#/components/community-score-settings";
import { OllamaSettings } from "#/components/ollama-settings";
import { ScanRunnerStatus } from "#/components/scan-runner-status";
import { cn } from "#/lib/utils";
import { OPTIONAL_REPO_TABS, useRepoTabs } from "#/lib/repo-tabs";
import { THEMES, useTheme, type ThemeId } from "#/lib/themes";
import { saveAiSettings } from "#/server/ai";
import { saveAppsecSettings } from "#/server/appsec";

export const Route = createFileRoute("/settings")({
  head: () => ({ meta: [{ title: "Settings · Gitlib" }] }),
  component: Settings,
});

function Settings() {
  const [theme, setTheme] = useTheme();
  const [repoTabs, setRepoTabVisible] = useRepoTabs();
  const { ai } = useLoaderData({ from: "__root__" });

  return (
    <div className="mx-auto flex w-full flex-1 max-w-3xl flex-col gap-8 px-4 py-8 sm:px-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      </header>

      <section aria-labelledby="color-scheme-heading" className="flex flex-col gap-4">
        <div>
          <h2 id="color-scheme-heading" className="text-lg font-medium">
            Color scheme
          </h2>
          <p className="text-sm text-muted-foreground">
            Saved in this browser. System follows your operating system and updates when it changes.
          </p>
        </div>
        <div role="radiogroup" aria-labelledby="color-scheme-heading" className="grid gap-3 sm:grid-cols-2">
          {THEMES.map((option) => (
            <SchemeOption key={option.id} option={option} selected={theme === option.id} onSelect={setTheme} />
          ))}
        </div>
      </section>

      <section aria-labelledby="repo-tabs-heading" className="flex flex-col gap-4">
        <div>
          <h2 id="repo-tabs-heading" className="text-lg font-medium">
            Repository tabs
          </h2>
          <p className="text-sm text-muted-foreground">
            Choose which GitHub tabs appear on a repository's page. Saved in this browser.
          </p>
        </div>
        <ul className="divide-y rounded-xl border bg-card text-card-foreground">
          {OPTIONAL_REPO_TABS.map((tab) => (
            <li key={tab.id} className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="min-w-0">
                <div id={`repo-tab-${tab.id}-label`} className="text-sm font-medium">
                  {tab.label}
                </div>
                <div className="text-xs text-muted-foreground">{tab.description}</div>
              </div>
              <Switch
                labelledBy={`repo-tab-${tab.id}-label`}
                checked={repoTabs[tab.id]}
                onChange={(checked) => setRepoTabVisible(tab.id, checked)}
              />
            </li>
          ))}
        </ul>
      </section>

      <CommunityScoreSettings />

      <CloneDirectorySettings />

      <section aria-labelledby="github-usage-heading" className="flex flex-col gap-4">
        <div>
          <h2 id="github-usage-heading" className="text-lg font-medium">
            GitHub account usage
          </h2>
          <p className="text-sm text-muted-foreground">
            Actions artifact storage, caches and billing across every repository your GitHub account owns, on a page of its own.
          </p>
        </div>
        <Link
          to="/github-usage"
          className="inline-flex w-fit items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          Open GitHub usage
          <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      </section>

      <AiSettings />

      {/* Everything AI below the main switch exists only while it is on. */}
      {ai.enabled ? <OllamaSettings /> : null}

      <AppsecSettings />
    </div>
  );
}

/** The AI main switch. It stays on the page when off: it is the way to turn AI back on. */
function AiSettings() {
  const router = useRouter();
  const { ai } = useLoaderData({ from: "__root__" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const result = await saveAiSettings({ data: { enabled } });
      if (!result.ok) setError(result.error);
      // Reloads the root loader, so the Ask button and the sections below appear or go at once.
      await router.invalidate();
    } catch {
      setError("Could not save. See the server log.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="ai-heading" className="flex flex-col gap-4">
      <div>
        <h2 id="ai-heading" className="text-lg font-medium">
          AI
        </h2>
        <p className="text-sm text-muted-foreground">
          The Ask panel and the Dependabot notes written by a local model. Saved on the server, so it applies in every browser.
        </p>
      </div>
      <div className="flex items-center justify-between gap-4 rounded-xl border bg-card px-4 py-3 text-card-foreground">
        <div className="min-w-0">
          <div id="ai-enabled-label" className="text-sm font-medium">
            Turn on AI features
          </div>
          <div className="text-xs text-muted-foreground">
            {ai.fromEnv
              ? `GITLIB_AI_ENABLED is set to ${ai.enabled ? "true" : "false"}, so it can only be changed there.`
              : ai.enabled
                ? "On. Turning it off hides every AI feature and stops the local model's background work."
                : "Off. No AI feature is shown and the local model is never contacted."}
          </div>
        </div>
        <Switch labelledBy="ai-enabled-label" checked={ai.enabled} disabled={ai.fromEnv || saving} onChange={(checked) => void save(checked)} />
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** The appsec switch, independent of AI. It stays on the page when off: it is the way to turn appsec back on. */
function AppsecSettings() {
  const router = useRouter();
  const { appsec } = useLoaderData({ from: "__root__" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const result = await saveAppsecSettings({ data: { enabled } });
      if (!result.ok) setError(result.error);
      // Reloads the root loader, so the Security link and tab appear or go at once.
      await router.invalidate();
    } catch {
      setError("Could not save. See the server log.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="appsec-heading" className="flex flex-col gap-4">
      <div>
        <h2 id="appsec-heading" className="text-lg font-medium">
          Application security
        </h2>
        <p className="text-sm text-muted-foreground">
          The Security page and each repository's Security tab. Saved on the server, so it applies in every browser.
        </p>
      </div>
      <div className="flex items-center justify-between gap-4 rounded-xl border bg-card px-4 py-3 text-card-foreground">
        <div className="min-w-0">
          <div id="appsec-enabled-label" className="text-sm font-medium">
            Turn on application security
          </div>
          <div className="text-xs text-muted-foreground">
            {appsec.fromEnv
              ? `GITLIB_APPSEC_ENABLED is set to ${appsec.enabled ? "true" : "false"}, so it can only be changed there.`
              : appsec.enabled
                ? "On. Turning it off hides every appsec page and tab; anything appsec has saved stays."
                : "Off. No appsec page or tab is shown and nothing appsec runs."}
          </div>
        </div>
        <Switch
          labelledBy="appsec-enabled-label"
          checked={appsec.enabled}
          disabled={appsec.fromEnv || saving}
          onChange={(checked) => void save(checked)}
        />
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {/* Only while appsec is on: with it off nothing is sent to the runner, and its server function answers 404. */}
      {appsec.enabled ? <ScanRunnerStatus /> : null}
    </section>
  );
}

function Switch({
  checked,
  onChange,
  labelledBy,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  labelledBy: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-transparent outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-60",
        checked ? "bg-primary" : "bg-input",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none block size-5 rounded-full bg-background shadow transition-transform",
          checked ? "translate-x-[22px]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

function SchemeOption({
  option,
  selected,
  onSelect,
}: {
  option: (typeof THEMES)[number];
  selected: boolean;
  onSelect: (id: ThemeId) => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={() => onSelect(option.id)}
      className={cn(
        "flex flex-col gap-3 rounded-xl border bg-card p-3 text-left text-card-foreground transition-colors outline-none hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50",
        selected && "border-primary ring-2 ring-primary/40",
      )}
    >
      {option.id === "system" ? (
        <div className="grid grid-cols-2 overflow-hidden rounded-md border">
          <Preview scheme="light" dark={false} className="rounded-none border-0" />
          <Preview scheme="dark" dark className="rounded-none border-0" />
        </div>
      ) : (
        <Preview scheme={option.id} dark={option.mode === "dark"} />
      )}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium">{option.label}</div>
          <div className="text-xs text-muted-foreground">{option.description}</div>
        </div>
        {selected ? <Check className="size-4 shrink-0 text-primary" aria-label="Selected" /> : null}
      </div>
    </button>
  );
}

/** A miniature card rendered with the scheme's real palette (palettes are scoped by [data-scheme]). */
function Preview({ scheme, dark, className }: { scheme: string; dark: boolean; className?: string }) {
  return (
    <div
      data-scheme={scheme}
      className={cn(
        "flex flex-col gap-1.5 rounded-md border bg-background p-2.5 text-foreground",
        dark && "dark",
        className,
      )}
      aria-hidden
    >
      <div className="h-2 w-2/3 rounded-full bg-foreground/80" />
      <div className="h-1.5 w-full rounded-full bg-muted-foreground/40" />
      <div className="flex items-center gap-1.5 pt-1">
        <div className="h-4 w-10 rounded-sm bg-primary" />
        <div className="h-4 w-8 rounded-sm border bg-secondary" />
        <div className="size-2.5 rounded-full bg-accent" />
      </div>
    </div>
  );
}
