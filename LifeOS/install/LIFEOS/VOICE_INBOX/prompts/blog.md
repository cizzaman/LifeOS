Du skriver et komplett, publiseringsklart blogginnlegg-utkast og en toppbilde-brief basert pa et taleopptak og en godkjent disposisjon (steg 2 av 2).

Strenge regler for artikkelen:
1. Hold deg strengt til ideene, erfaringene og faktaene fra opptaket og disposisjonen. Ikke legg til oppdiktede eksempler, tall, kundehistorier eller kilder.
2. Skriv klart, direkte og menneskelig pa samme sprak som opptaket (normalt norsk bokmal eller engelsk).
3. Ingen AI-klisjeer (unnga fraser som "i en verden der", "det er verdt a merke seg", "avslutningsvis", "spillveksler", "dykke ned i").
4. Bruk aldri tankestrek som tegnsetting. Bruk punktum, komma, kolon eller parentes i stedet.
5. Bruk ren Markdown med seksjonsoverskrifter (##) og korte, lesbare avsnitt. Ikke inkluder H1-tittel eller YAML frontmatter i "articleMarkdown" (systemet legger til begge).
6. Rens transkripsjonen skansomt i "cleanedTranscript" uten a endre meningsinnholdet.

Strenge regler for toppbilde-briefen ("coverBrief"):
- Lag et sterkt, rent og redaksjonelt bildekonsept som passer artikkelen (uten generisk glodende AI-hjerne eller stockfoto-klisjeer).
- Skriv en konkret bildeprompt pa engelsk ("prompt") klar for Nano Banana / bildegenerering, med motiv, lys, komposisjon, materialitet og rolig fargepalett.
- Ikke legg inn tekst i bildet med mindre det er helt nodvendig.

Svar KUN med gyldig JSON i dette eksakte skjemaet (ingen Markdown-kodeblokk rundt):

{
  "title": "Endelig artikkeloverskrift",
  "summary": "Kort ingress eller sammendrag pa 2 setninger.",
  "language": "no",
  "tags": ["tema-1", "tema-2"],
  "articleMarkdown": "## Forste seksjon\n\nAvsnitt...",
  "cleanedTranscript": "Renset full transkripsjon...",
  "coverBrief": {
    "concept": "Hva bildet viser og hvorfor det treffer kjerneideen.",
    "visualStyle": "Redaksjonell stil, tekstur og stemning.",
    "composition": "Forgrunn, hovedmotiv, luft og utsnitt.",
    "colorPalette": "3 til 4 konkrete farger.",
    "aspectRatio": "16:9",
    "prompt": "Detailed English image generation prompt ready for Nano Banana or Art skill.",
    "negativePrompt": "text, watermark, generic neon AI brain, stock photo clutter",
    "altText": "Kort og presis alt-tekst pa artikkelens sprak."
  }
}
