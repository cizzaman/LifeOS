"use client";

import Forside from "@/components/forside/Forside";
import { useVisning } from "@/lib/visning";
import App from "./telos/_v7/app";

/**
 * Den gamle forsiden er TELOS-siden, som også ligger på /telos. Den er styrende, og den nye har sin egen adresse.
 * Til React har lest adressen, står den gamle i HTML-en. Klassen skjuler den på den nye (studio-skall.css).
 */
export default function HomePage() {
  return useVisning() === "ny" ? <Forside /> : <div className="gammel-forside"><App /></div>;
}
