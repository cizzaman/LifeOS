"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ObserverModeProvider } from "@/contexts/ObserverModeContext";
import { PageSectionsProvider } from "@/contexts/PageSectionsContext";
import { AskProvider } from "@/contexts/AskContext";
import { VizTooltipProvider } from "@/components/viz/VizTooltipProvider";
import { KeyboardProvider } from "@/components/KeyboardProvider";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ObserverModeProvider>
        <VizTooltipProvider>
          <PageSectionsProvider>
            <AskProvider>
              <KeyboardProvider>{children}</KeyboardProvider>
            </AskProvider>
          </PageSectionsProvider>
        </VizTooltipProvider>
      </ObserverModeProvider>
    </QueryClientProvider>
  );
}
