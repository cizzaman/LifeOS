"use client";

/**
 * One-time secret reveal control for approved actions (F-133).
 * - Masked by default; requires an explicit click on "Vis nøkkel én gang".
 * - Fetches the one-time secret via `POST /api/approvals/:id/secret` (or injected `onReveal`).
 * - Zero `localStorage` / `sessionStorage` persistence: kept strictly in volatile component state
 *   and wiped on hide or unmount.
 * - Copy button announces result via `aria-live="polite"`, accompanied by an explicit warning
 *   that the secret cannot be displayed again once dismissed.
 */

import { useEffect, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SecretRevealProps {
  approvalId: string;
  label?: string;
  endpoint?: string;
  onReveal?: (approvalId: string) => Promise<string>;
  onConsumed?: () => void;
  className?: string;
}

type RevealPhase = "masked" | "loading" | "revealed" | "consumed" | "error";

export function SecretReveal({
  approvalId,
  label = "Engangsnøkkel",
  endpoint,
  onReveal,
  onConsumed,
  className,
}: SecretRevealProps) {
  const [phase, setPhase] = useState<RevealPhase>("masked");
  const [secretValue, setSecretValue] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const [copied, setCopied] = useState(false);

  // Clear volatile secret state on unmount or approval change.
  useEffect(() => {
    return () => {
      setSecretValue(null);
    };
  }, [approvalId]);

  const handleReveal = async () => {
    if (phase === "loading" || phase === "revealed" || phase === "consumed") return;
    setPhase("loading");
    setErrorMsg(null);
    setLiveStatus("Henter engangsnøkkel…");

    try {
      let value: string;
      if (onReveal) {
        value = await onReveal(approvalId);
      } else {
        const url =
          endpoint ?? `/api/approvals/${encodeURIComponent(approvalId)}/secret`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        if (!res.ok) {
          if (res.status === 404 || res.status === 410) {
            throw new Error("Nøkkelen er allerede hentet eller utløpt.");
          }
          throw new Error(`Kunne ikke hente nøkkel (HTTP ${res.status}).`);
        }
        const payload = (await res.json()) as { secret?: unknown; value?: unknown };
        const extracted =
          typeof payload.secret === "string"
            ? payload.secret
            : typeof payload.value === "string"
              ? payload.value
              : null;
        if (!extracted) {
          throw new Error("Mottok tomt svar fra godkjenningstjenesten.");
        }
        value = extracted;
      }

      setSecretValue(value);
      setPhase("revealed");
      setLiveStatus("Nøkkel hentet. Den vises kun én gang.");
    } catch (err) {
      setSecretValue(null);
      setPhase("error");
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Kunne ikke hente nøkkelen.";
      setErrorMsg(msg);
      setLiveStatus(msg);
    }
  };

  const handleCopy = async () => {
    if (!secretValue) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(secretValue);
        setCopied(true);
        setLiveStatus("Nøkkel kopiert til utklippstavle.");
        window.setTimeout(() => setCopied(false), 2000);
      } else {
        setLiveStatus("Utklippstavle utilgjengelig; merk og kopier nøkkelen manuelt.");
      }
    } catch {
      setLiveStatus("Kunne ikke kopiere automatisk; kopier nøkkelen manuelt.");
    }
  };

  const handleDismiss = () => {
    setSecretValue(null);
    setCopied(false);
    setPhase("consumed");
    setLiveStatus("Nøkkelen er skjult og fjernet fra minnet.");
    onConsumed?.();
  };

  return (
    <div
      className={cn("secret-reveal", className)}
      data-secret-phase={phase}
      data-sensitive="strong"
    >
      <div className="secret-reveal-head">
        <span className="secret-reveal-title">
          <KeyRound className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} aria-hidden="true" />
          <span>{label}</span>
        </span>
        <span className="secret-reveal-tag">Én visning</span>
      </div>

      {phase === "masked" || phase === "loading" || phase === "error" ? (
        <div className="secret-reveal-body">
          <div className="secret-reveal-masked" aria-label="Skjult nøkkel">
            ••••••••••••••••••••••••
          </div>
          <div className="secret-reveal-actions">
            <button
              type="button"
              disabled={phase === "loading"}
              onClick={handleReveal}
              className="secret-reveal-btn is-primary"
            >
              <Eye className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>{phase === "loading" ? "Henter…" : "Vis nøkkel én gang"}</span>
            </button>
          </div>
          <p className="secret-reveal-warn">
            Nøkkelen vises kun én gang og lagres ikke lokalt. Når du lukker visningen kan den ikke hentes på nytt.
          </p>
          {errorMsg && (
            <p className="secret-reveal-error" role="alert">
              {errorMsg}
            </p>
          )}
        </div>
      ) : phase === "revealed" && secretValue !== null ? (
        <div className="secret-reveal-body">
          <code className="secret-reveal-value">{secretValue}</code>
          <div className="secret-reveal-actions">
            <button type="button" onClick={handleCopy} className="secret-reveal-btn">
              {copied ? (
                <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              ) : (
                <Copy className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              )}
              <span>{copied ? "Kopiert" : "Kopier nøkkel"}</span>
            </button>
            <button type="button" onClick={handleDismiss} className="secret-reveal-btn">
              <EyeOff className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>Skjul og fjern</span>
            </button>
          </div>
          <p className="secret-reveal-warn">
            Kopier nøkkelen nå — den slettes permanent når visningen lukkes og kan ikke vises igjen.
          </p>
        </div>
      ) : (
        <div className="secret-reveal-body">
          <p className="secret-reveal-consumed">
            Engangsnøkkelen er allerede vist og fjernet fra denne økten.
          </p>
        </div>
      )}

      <span className="sr-only" aria-live="polite">
        {liveStatus}
      </span>
    </div>
  );
}

export default SecretReveal;
