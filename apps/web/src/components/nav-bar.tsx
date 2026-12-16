import { Link, useRouterState } from "@tanstack/react-router";
import {
  Ellipsis,
  FolderKanban,
  GitBranch,
  GitPullRequest,
  ListTodo,
  MessageSquare,
  Settings,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "#/components/ui/dialog";
import { BUCKET_LABELS, BUCKET_ORDER } from "#/lib/dependabot";
import { useLibraryState, type LibraryTableState } from "#/lib/library-state";
import { useDependabotBadge } from "#/lib/use-dependabot-badge";
import { cn } from "#/lib/utils";
import type { DependabotBadge } from "#/server/dependabot";

interface NavLink {
  to: "/" | "/projects" | "/planning" | "/dependabot" | "/security" | "/settings";
  label: string;
  icon: LucideIcon;
  /** Exists only while the appsec switch is on. */
  appsec: boolean;
  /** On a phone, one of the tab bar's own tabs rather than a row under More. */
  tab: boolean;
}

const LINKS: readonly NavLink[] = [
  { to: "/", label: "Repositories", icon: GitBranch, appsec: false, tab: true },
  { to: "/projects", label: "Projects", icon: FolderKanban, appsec: false, tab: true },
  { to: "/planning", label: "Planning", icon: ListTodo, appsec: false, tab: true },
  { to: "/dependabot", label: "Dependabot", icon: GitPullRequest, appsec: false, tab: false },
  { to: "/security", label: "Security", icon: ShieldCheck, appsec: true, tab: false },
  { to: "/settings", label: "Settings", icon: Settings, appsec: false, tab: false },
];

/** "/" matches every URL, so only it must match exactly; Planning stays active on an issue's page. */
const isActive = (to: NavLink["to"], pathname: string) =>
  to === "/" ? pathname === "/" || pathname.startsWith("/repos/") || pathname.startsWith("/remotes/") : pathname === to || pathname.startsWith(`${to}/`);

/**
 * The main navigation. From the `sm` breakpoint up (a phone held sideways, tablets, desktops) it is one bar along
 * the top. On a phone held upright the top bar keeps only the name and the Ask button, and the sections move to a
 * tab bar along the bottom edge, in thumb reach: Repositories, Projects and Planning, with the rest under More.
 *
 * `chat` is null while AI is off: there is no Ask button then. `security` is false while appsec is off: no Security link.
 */
export function NavBar({ chat, security }: { chat: { open: boolean; onToggle: () => void } | null; security: boolean }) {
  // Links back to Repositories bring the table's filters and sort with them.
  const library = useLibraryState();
  const dependabot = useDependabotBadge();
  const links = LINKS.filter((link) => security || !link.appsec);
  return (
    <>
      <nav aria-label="Main" className="sticky top-0 z-30 min-w-0 shrink-0 border-b bg-background/90 pt-[env(safe-area-inset-top)] backdrop-blur">
        <div className="mx-auto flex h-12 max-w-6xl items-center gap-6 px-4 sm:px-6">
          <Link to="/" search={library} className="shrink-0 text-sm font-semibold tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Gitlib
          </Link>
          {/* Phones get the bottom tab bar instead. Should the links still not fit, they scroll sideways rather than push the Ask button off screen. */}
          <ul className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] max-sm:hidden">
            {links.map(({ to, label, icon: Icon }) => (
              <li key={to}>
                <Link
                  to={to}
                  search={to === "/" ? library : undefined}
                  activeOptions={{ exact: to === "/", includeSearch: false }}
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm whitespace-nowrap text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-9",
                  )}
                  activeProps={{ className: "bg-accent text-accent-foreground font-medium", "aria-current": "page" }}
                >
                  {/* Six labelled links fit a tablet held upright only without their icons. */}
                  <Icon className="size-3.5 max-lg:hidden" aria-hidden />
                  {label}
                  {to === "/dependabot" ? <DependabotCount badge={dependabot} /> : null}
                </Link>
              </li>
            ))}
          </ul>
          {chat ? (
            <button
              type="button"
              aria-pressed={chat.open}
              onClick={chat.onToggle}
              className={cn(
                "ml-auto inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-10 pointer-coarse:px-3",
                chat.open && "bg-accent font-medium text-accent-foreground",
              )}
            >
              <MessageSquare className="size-3.5" aria-hidden />
              Ask
            </button>
          ) : null}
        </div>
      </nav>
      <TabBar links={links} library={library} dependabot={dependabot} />
    </>
  );
}

/** How many Dependabot pull requests need a look, as a pill; nothing when there are none. */
function DependabotCount({ badge }: { badge: DependabotBadge | null }) {
  if (!badge || badge.actionable === 0) return null;
  return (
    <span
      className="rounded-full bg-primary px-1.5 text-[0.7rem] font-medium leading-5 text-primary-foreground"
      title={BUCKET_ORDER.filter((bucket) => badge.counts[bucket] > 0)
        .map((bucket) => `${badge.counts[bucket]} ${BUCKET_LABELS[bucket].toLowerCase()}`)
        .join(", ")}
    >
      <span className="sr-only">{badge.actionable} pull requests to look at: </span>
      {badge.actionable}
    </span>
  );
}

const TAB_CLASS =
  "relative flex h-full flex-col items-center justify-center gap-0.5 text-[0.7rem] leading-none text-muted-foreground outline-none transition-colors focus-visible:bg-accent aria-[current=page]:font-medium aria-[current=page]:text-foreground";

/** The phone tab bar (below `sm`), fixed to the bottom edge above the home indicator. */
function TabBar({
  links,
  library,
  dependabot,
}: {
  links: readonly NavLink[];
  library: LibraryTableState;
  dependabot: DependabotBadge | null;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [moreOpen, setMoreOpen] = useState(false);
  const tabs = links.filter((link) => link.tab);
  const more = links.filter((link) => !link.tab);
  const moreActive = more.some((link) => isActive(link.to, pathname));
  const needsLook = (dependabot?.actionable ?? 0) > 0;

  return (
    <nav
      aria-label="Sections"
      data-testid="tab-bar"
      className="fixed inset-x-0 bottom-0 z-30 border-t bg-background/95 pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] backdrop-blur sm:hidden"
    >
      <ul className="grid h-(--tab-bar-height) grid-cols-4">
        {tabs.map(({ to, label, icon: Icon }) => (
          <li key={to}>
            <Link
              to={to}
              search={to === "/" ? library : undefined}
              aria-current={isActive(to, pathname) ? "page" : undefined}
              className={TAB_CLASS}
            >
              <Icon className="size-5" aria-hidden />
              {label}
            </Link>
          </li>
        ))}
        <li>
          <Dialog open={moreOpen} onOpenChange={setMoreOpen}>
            <DialogTrigger asChild>
              <button type="button" className={cn(TAB_CLASS, "w-full")} aria-current={moreActive ? "page" : undefined}>
                <span className="relative">
                  <Ellipsis className="size-5" aria-hidden />
                  {needsLook ? (
                    <span className="absolute -top-0.5 -right-1 size-2 rounded-full bg-primary ring-2 ring-background" aria-hidden />
                  ) : null}
                </span>
                More
                {needsLook ? <span className="sr-only">, Dependabot pull requests to look at</span> : null}
              </button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>More</DialogTitle>
                <DialogDescription className="sr-only">The rest of gitlib's sections.</DialogDescription>
              </DialogHeader>
              <ul className="-mx-2 grid gap-1">
                {more.map(({ to, label, icon: Icon }) => (
                  <li key={to}>
                    <Link
                      to={to}
                      onClick={() => setMoreOpen(false)}
                      aria-current={isActive(to, pathname) ? "page" : undefined}
                      className="flex h-12 items-center gap-3 rounded-md px-3 text-base outline-none transition-colors hover:bg-accent focus-visible:bg-accent aria-[current=page]:bg-accent aria-[current=page]:font-medium"
                    >
                      <Icon className="size-5 text-muted-foreground" aria-hidden />
                      {label}
                      {to === "/dependabot" ? (
                        <span className="ml-auto">
                          <DependabotCount badge={dependabot} />
                        </span>
                      ) : null}
                    </Link>
                  </li>
                ))}
              </ul>
            </DialogContent>
          </Dialog>
        </li>
      </ul>
    </nav>
  );
}
