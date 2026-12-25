import { Suspense } from "react";
import type { Metadata } from "next";
import AppHeader from "@/components/AppHeader";
import FreshnessCorner from "@/components/FreshnessCorner";
import KeyboardShortcutsModal from "@/components/KeyboardShortcutsModal";
import ObserverScope from "@/components/ObserverScope";
import PrintThemeGuard from "@/components/PrintThemeGuard";
import ReadOnlyBanner from "@/components/ReadOnlyBanner";
import SecurityBanner from "@/components/SecurityBanner";
import StudioSkall from "@/components/StudioSkall";
import TabFreshnessPill from "@/components/TabFreshnessPill";
import TemplateOnboarding from "@/components/TemplateOnboarding";
import AskPanel from "@/components/ask/AskPanel";
import CommandPalette from "@/components/palette/CommandPalette";
import { observerScopeScript } from "@/lib/observer";
import { themeScript } from "@/lib/theme-script";
import { Providers } from "./providers";
import "./globals.css";
import "./telos/_v7/styles.css";

export const metadata: Metadata = {
  title: "LifeOS Pulse",
  description: "LifeOS Observability Dashboard",
  manifest: "/manifest.webmanifest",
  // Default theme is Light green (:root); pre-paint themeScript swaps -light for -dark on dark themes.
  icons: {
    icon: [
      { url: "/pulse-icon-light.svg", type: "image/svg+xml" },
      { url: "/pulse-icon-light.png", type: "image/png", sizes: "64x64" },
    ],
    apple: "/pulse-touch-light.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="nb" suppressHydrationWarning>
      <head>
        {/* Local variable font preloads (F-019) */}
        <link
          rel="preload"
          href="/fonts/albert-sans-latin-wght-normal.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <link
          rel="preload"
          href="/fonts/outfit-latin-wght-normal.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <link
          rel="preload"
          href="/fonts/fira-code-latin-wght-normal.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        {/* PWA manifest & default theme-color (updated pre-paint by themeScript, F-151) */}
        <link rel="manifest" href="/manifest.webmanifest" />
        <meta name="theme-color" content="#f0f5ec" />
        {/* Utseendene og «Innstillinger» fra settet. Må lastes før siden tegnes, og før themeScript, som leser data-stil og data-base. */}
        <script src="/studio/studio.js" />
        <link rel="stylesheet" href="/studio/studio.css" />
        {/* Pre-paint: applies observer class + route scope before first render so
            a reload with observer on never flashes personal data. */}
        <script dangerouslySetInnerHTML={{ __html: observerScopeScript() }} />
        {/* Pre-paint: applies stored 6-theme choice, motion toggle, sidebar collapse, and favicon polarity. */}
        <script dangerouslySetInnerHTML={{ __html: themeScript() }} />
      </head>
      <body className="font-sans">
        <a href="#innhold" className="skip-link">
          Hopp til innhold
        </a>
        {/* Settet legger panelet sitt i den første .studio på siden. Denne står alltid, også når visningen byttes. */}
        <div className="studio studio-vert" suppressHydrationWarning />
        <Providers>
          <StudioSkall />
          <div className="shell-root">
            <AppHeader />
            <div className="shell-content-col">
              <ReadOnlyBanner />
              <SecurityBanner />
              <TemplateOnboarding />
              <main id="innhold" tabIndex={-1} className="shell-main">
                <div className="shell-status-strip print-hidden">
                  <TabFreshnessPill />
                  <FreshnessCorner />
                </div>
                {/* Siden kan komme etter skallet. Uten en egen grense hydrerer React da <main> to ganger og feiler (#418). */}
                <Suspense>{children}</Suspense>
              </main>
            </div>
          </div>
          <ObserverScope />
          <CommandPalette />
          <AskPanel />
          <KeyboardShortcutsModal />
          <PrintThemeGuard />
        </Providers>
      </body>
    </html>
  );
}
