import { Link } from "@tanstack/react-router";

const PAGES = [
  { to: "/security", label: "Overview" },
  { to: "/security/cve", label: "CVE search" },
  { to: "/security/releases", label: "Release reports" },
] as const;

/** The Security pages: the overview, the CVE exposure search and the release reports. Shown only while appsec is on. */
export function SecuritySubnav() {
  return (
    <nav aria-label="Security pages" className="flex flex-wrap gap-1 text-sm">
      {PAGES.map((page) => (
        <Link
          key={page.to}
          to={page.to}
          activeOptions={{ exact: true, includeSearch: false }}
          className="rounded-md px-2 py-1 text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
          activeProps={{ className: "bg-accent text-accent-foreground font-medium", "aria-current": "page" }}
        >
          {page.label}
        </Link>
      ))}
    </nav>
  );
}
