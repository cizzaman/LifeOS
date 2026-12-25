"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, ChevronDown, ChevronRight, Printer } from "lucide-react";
import WikiSidebar from "@/components/wiki/WikiSidebar";
import { openPalette } from "@/lib/palette/events";
import { cn } from "@/lib/utils";

interface TreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: TreeNode[];
  count?: number;
}

function filterDocsTree(tree: TreeNode[]): TreeNode[] {
  return tree.filter((node) => {
    const label = node.label?.toLowerCase() ?? "";
    return label === "documentation";
  });
}

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/docs";
  const isPrintRoute = pathname === "/docs/print" || pathname.startsWith("/docs/print/");
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);

  const { data } = useQuery<{ tree: TreeNode[] }>({
    queryKey: ["wiki-tree"],
    queryFn: async () => {
      const res = await fetch("/api/wiki");
      if (!res.ok) throw new Error("Failed to fetch wiki index");
      return res.json();
    },
    staleTime: 30_000,
    enabled: !isPrintRoute,
  });

  // Dedicated A4 print/PDF view renders full-bleed without WikiSidebar chrome.
  if (isPrintRoute) {
    return <>{children}</>;
  }

  const docsTree = data?.tree ? filterDocsTree(data.tree) : [];

  return (
    <div className="flex items-start gap-6 min-w-0 max-lg:flex-col max-lg:gap-4">
      {/* Mobile collapsible trigger for raw Markdown Wiki tree */}
      <div className="hidden max-lg:flex items-center justify-between gap-2 w-full print-hidden">
        <button
          type="button"
          onClick={() => setMobileTreeOpen((v) => !v)}
          aria-expanded={mobileTreeOpen}
          className="inline-flex items-center gap-2 px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 cursor-pointer"
        >
          {mobileTreeOpen ? (
            <ChevronDown className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
          )}
          <span>Wiki-bibliotek</span>
        </button>

        <div className="flex items-center gap-2">
          <Link
            href="/docs"
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:text-ink-1 no-underline"
          >
            <BookOpen className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>Portal</span>
          </Link>
          <Link
            href="/docs/print"
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:text-ink-1 no-underline"
          >
            <Printer className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>A4</span>
          </Link>
        </div>
      </div>

      {/* Persistent WikiSidebar for raw Markdown lookup alongside Living Portal */}
      <div
        className={cn(
          "print-hidden shrink-0 w-64 max-lg:w-full rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] overflow-hidden lg:sticky lg:top-4 lg:max-h-[calc(100vh-104px)] flex flex-col",
          !mobileTreeOpen && "max-lg:hidden",
        )}
      >
        <div className="px-3 py-2.5 border-b border-[color:var(--border)] flex items-center justify-between gap-2">
          <Link
            href="/docs"
            className="inline-flex items-center gap-2 mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:underline no-underline"
          >
            <BookOpen className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
            <span>Dokumentasjonsportal</span>
          </Link>
        </div>
        <WikiSidebar
          tree={docsTree}
          onSearchClick={() => openPalette("wiki")}
          className="w-full border-r-0 bg-transparent flex-1 min-h-0"
        />
      </div>

      {/* Natural window-scrolling main content (required for PageSectionsContext scrollspy & print) */}
      <div className="flex-1 min-w-0 w-full">{children}</div>
    </div>
  );
}
