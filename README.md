# JPG Mini

JPG-Bilder im Browser so klein wie möglich machen, z. B. für den E-Mail-Versand.
Läuft komplett clientseitig (WebAssembly) und lässt sich direkt auf GitHub Pages hosten.
Es werden keine Bilder hochgeladen.

## Funktionen

- **Verlustfrei (JPG):** mozjpeg-`jpegtran`-Verfahren. Die DCT-Koeffizienten bleiben unverändert,
  nur Huffman-Tabellen, progressive Scans und Metadaten werden optimiert. Jedes Pixel bleibt gleich,
  typisch 5–20 % kleiner. Die kleinere Variante (progressiv oder baseline) wird automatisch gewählt.
- **Verlustbehaftet (JPG):** mozjpeg mit Trellis-Quantisierung, Qualitätsregler, optional 4:4:4.
- **JPEG XL verlustfrei:** libjxl-JPEG-Transkodierung. Ca. 20–35 % kleiner, und die `.jxl`-Datei lässt
  sich bitgenau in das JPG zurückverwandeln (z. B. `djxl bild.jxl bild.jpg`).
- **JPEG XL verlustbehaftet:** starke Kompression mit Qualitätsregler und Aufwandsstufe.
- **Für E-Mail:** Voreinstellungen, maximale Kantenlänge, „höchstens X KB pro Bild“
  (Qualität wird automatisch gesucht), Gesamtgröße mit Hinweis auf übliche Mail-Limits,
  „Teilen“ direkt an die Mail-App (Handy).
- Mehrere Bilder gleichzeitig (Worker-Pool), Download einzeln oder als ZIP.
- Metadaten (Kamera, GPS …) werden standardmäßig entfernt, Farbprofil und Bilddrehung bleiben erhalten.

## Veröffentlichen auf GitHub Pages

1. Im Repository unter **Settings → Pages → Build and deployment → Source** „**GitHub Actions**“ wählen.
2. Auf `main` pushen. Der Workflow `.github/workflows/pages.yml` veröffentlicht den Ordner `site/`.

Lokal testen: `cd site && python3 -m http.server` und http://localhost:8000 öffnen
(direkt als Datei geöffnet funktionieren Web-Worker nicht).

## Aufbau

| Pfad | Inhalt |
| --- | --- |
| `site/index.html`, `app.js`, `style.css` | Oberfläche |
| `site/worker.js` | Verarbeitung im Hintergrund |
| `site/zip.js` | kleiner ZIP-Schreiber |
| `site/codecs/` | vorkompilierte WebAssembly-Codecs |
| `wasm/jpegopt.c` | Schnittstelle zu mozjpeg |
| `wasm/jxlenc.cc` | Schnittstelle zu libjxl |
| `wasm/build.sh` | baut die Codecs neu (Emscripten, mozjpeg, libjxl v0.13.0) |

Die Codecs in `site/codecs/` sind eingecheckt, damit die Seite ohne Build-Schritt läuft.
`wasm/build.sh` erzeugt sie reproduzierbar neu.

## Lizenzen der Codecs

- mozjpeg: IJG-Lizenz, BSD-3-Clause, zlib
- libjxl: BSD-3-Clause (inkl. Highway: Apache-2.0/BSD-3-Clause, Brotli: MIT)
