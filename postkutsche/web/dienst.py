"""Der kleine Webdienst, auf dem der Kalender läuft.

`http.server` aus der Standardbibliothek statt Flask oder FastAPI. Für ein
Werkzeug mit einem einzigen Benutzer auf dem eigenen Rechner reicht das, und
es erspart eine Abhängigkeit, die in zwei Jahren eine andere Hauptfassung hat.

**Der Dienst hört nur auf localhost.** Er hat keine Anmeldung - wer ihn
erreicht, darf alles. Das ist vertretbar, solange er die Maschine nicht
verlässt; auf `0.0.0.0` gestellt wäre es ein offenes Scheunentor. Wer ihn
später doch von außen erreichen will, gehört hinter einen Vorschaltserver mit
Anmeldung, nicht direkt ins Netz.
"""

from __future__ import annotations

import json
import mimetypes
import threading
import time
import webbrowser
from datetime import datetime, timedelta
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from .. import ablage as ablage_modul
from .. import netzwerke, zeiten
from .. import wochenformat as wochenformat_modul

STATISCH = Path(__file__).parent / "static"


#: Wie lange eine Bestandsaufnahme gilt. Ein Shop stellt sein Sortiment nicht
#: stündlich um; zwölf Stunden heißt: einmal am Morgen wartet man zwanzig
#: Sekunden, den Rest des Tages nicht mehr. Ohne diesen Zwischenspeicher
#: kostete jedes Öffnen des Planungsfensters 130 Abrufe.
BESTAND_STUNDEN = 12

#: Nach so vielen Sekunden ohne Lebenszeichen gilt ein Kampagnenlauf als tot
#: und die Sperre als frei. Ein Produkt kostet etwa eine halbe Minute; wer
#: zehn Minuten nichts von sich hören lässt, läuft nicht mehr.
LAUF_VERFALL = 600

#: Wie lange die Auskunft »der Denker antwortet« gilt. Die Prüfung ist eine
#: echte kleine Anfrage - bei Claude Code ein Prozessstart, also Sekunden.
#: Sie bei jedem Aufruf des Kalenders zu wiederholen wäre albern; eine
#: Anmeldung läuft nicht zwischen zwei Klicks ab.
DENKER_STAND_GILT = 900

#: Je Weg der letzte Prüfstand: {"zeit": monotonic, "geht": bool}. Der Weg
#: ist der Schlüssel und nicht das Projekt, weil zwei Projekte mit demselben
#: Weg nicht zweimal geprüft werden müssen.
_denker_stand: dict[str, dict[str, Any]] = {}
_denker_sperre = threading.Lock()

#: Wie lange der Stand der Tipp-Seite gilt. Länger als beim Denker: Eine
#: Webseite ändert sich nicht im Minutentakt, und jeder Abruf geht ins Netz.
TIPPSEITE_GILT = 3600

_tippseite_stand: dict[str, dict[str, Any]] = {}
_tippseite_sperre = threading.Lock()


def tippseite_stand(kennung: str) -> dict[str, Any] | None:
    """Was zuletzt auf der Tipp-Seite stand – oder None, wenn unbekannt."""
    with _tippseite_sperre:
        stand = _tippseite_stand.get(kennung)
        if not stand or (time.monotonic() - stand["zeit"]) > TIPPSEITE_GILT:
            return None
        return dict(stand)


def tippseite_nachsehen(kennung: str) -> dict[str, Any] | None:
    """Die Seite abrufen und merken, welche Woche dort steht.

    Geprüft wird die Wirklichkeit, nicht ein Kalender: Steht dort eine
    ältere Woche, ist entweder kein Tipp geschrieben oder die Datei nicht
    hochgeladen worden. Von außen sieht beides gleich aus, und beides
    braucht denselben Hinweis.
    """
    from .. import konfiguration, tippseite as tippseite_modul
    from ..quellen import abrufen

    adresse = konfiguration.marke(kennung).get("tippseite")
    if not adresse:
        return None
    try:
        roh = abrufen.holen(adresse)
        if isinstance(roh, bytes):
            roh = roh.decode("utf-8", "replace")
        woche = tippseite_modul.woche_auf_der_seite(roh)
    except Exception:  # noqa: BLE001
        # Antwortet die Seite nicht, wird nicht gewarnt. Ein Hinweis, der
        # auch bei einer Netzstörung erscheint, wird bald übersehen.
        woche = None
    ergebnis = {"woche": woche, "adresse": adresse, "zeit": time.monotonic()}
    with _tippseite_sperre:
        _tippseite_stand[kennung] = ergebnis
    return ergebnis


def tippseite_vergessen() -> None:
    with _tippseite_sperre:
        _tippseite_stand.clear()


def denker_stand(weg: str) -> dict[str, Any] | None:
    """Der letzte Prüfstand dieses Weges – oder None, wenn er nichts taugt.

    Nichts taugt er, solange nie geprüft wurde und wenn die Auskunft zu alt
    ist. Beides sieht von außen gleich aus: »weiß ich nicht«. Ein »weiß ich
    nicht« als »geht nicht« auszugeben wäre der schlimmere Fehler - dann
    stünde beim Start jedes Mal eine rote Warnung, die sich Sekunden später
    selbst widerruft.
    """
    with _denker_sperre:
        stand = _denker_stand.get(weg)
    if stand is None:
        return None
    if (time.monotonic() - stand["zeit"]) > DENKER_STAND_GILT:
        return None
    return dict(stand)


def denker_nachsehen(weg: str, einstellungen: dict[str, Any]) -> bool:
    """Prüft den Weg wirklich und merkt sich Ergebnis *und* Grund."""
    from .. import denker

    try:
        denker.WEGE[weg].antwortet(einstellungen)
    except denker.DenkerFehler as fehler:
        geht, grund = False, str(fehler)
    else:
        geht, grund = True, ""
    with _denker_sperre:
        _denker_stand[weg] = {"zeit": time.monotonic(), "geht": geht,
                              "grund": grund}
    return geht


def denker_vergessen() -> None:
    """Wirft den Prüfstand weg – für Tests und nach einem Wegwechsel."""
    with _denker_sperre:
        _denker_stand.clear()


def kategorien_des_projekts(projekt: Any,
                            bereich: str | None = None,
                            melden=None,
                            speicher: Path | None = None,
                            stunden: float = BESTAND_STUNDEN,
                            ) -> tuple[list[dict[str, Any]], str | None]:
    """Die Gliederung eines Shops – aus der Navigation oder von Hand genannt.

    Gibt die Kategorien und einen Hinweis zurück; der Hinweis ist None, wenn
    es nichts zu sagen gibt.

    **Von Hand genannt** wird bei Shopware. Dort liegen die Produkte flach,
    nicht unterhalb ihrer Kategorie, und die Seitenkarte verrät nur, dass es
    eine Kategorie gibt, nicht, was darin liegt. Diese Vorgaben kommen vom
    Benutzer und werden nicht nachgeprüft: Er hat nachgesehen, wir nicht.

    **Sonst zählt, was die Seite selbst verlinkt.** Die Seitenkarte war für
    diesen Zweck die schlechtere Quelle – sie verschwieg 57 Kategorien, die es
    gibt, und führte 115, die es nicht mehr gibt. Gelesen wird deshalb die
    Navigation; die Karte bleibt nur als Rückfall, wenn die Seite schweigt.
    Für die Produktadressen selbst ist sie weiter zuständig, es geht allein um
    die Liste im Planungsfenster.

    **Die Bereiche stehen nicht in der Liste.** »Türen Shop« ist eine
    Übersichtsseite, die nur auf Unterkategorien verweist; sie meldete 1646
    Produkte und lieferte keines. Die Bereiche sind das Auswahlfeld oben, nicht
    die Liste unten.

    **Ein Blog sagt es selbst.** WordPress führt seine Kategorien in der
    Schnittstelle, mit Namen und Anzahl – ein Abruf statt einer Erhebung, also
    auch kein Zwischenspeicher und kein Hinweis über zwanzig Sekunden Wartezeit.

    Steht hier statt im Behandler, damit es ohne laufenden Webdienst zu
    prüfen ist.
    """
    from ..quellen import seitenkarte, wordpress

    if getattr(projekt, "art", "") == "wordpress":
        kategorien = wordpress.kategorien(
            wordpress.rest_adresse_von(projekt),
            # Der Sprachfilter des Projekts zählt mit: Sonst steht in der
            # Auswahl die doppelte Zahl, und die Woche wird halb leer.
            ausschliessen=(projekt.einstellungen or {}).get("ausschliessen"),
        )
        if bereich:
            kategorien = [k for k in kategorien
                          if str(k["pfad"]).startswith(bereich)]
        return kategorien, None

    vorgaben = projekt.einstellungen.get("kategorien")
    if vorgaben:
        kategorien = seitenkarte.vorgegebene_kategorien(vorgaben)
        if bereich:
            kategorien = [k for k in kategorien
                          if str(k["pfad"]).startswith(bereich)]
        return kategorien, None

    kategorien, hinweis = _bestand(projekt, melden, speicher, stunden)

    # Bereiche heraus, dann erst der gewählte Bereich - sonst filterte man
    # eine Liste, in der die Übersichtsseiten noch stehen.
    kategorien = [k for k in kategorien if not _ist_uebersicht(k)]
    if bereich:
        kategorien = [k for k in kategorien
                      if str(k["pfad"]).startswith(bereich)]
    return kategorien, hinweis


def _bestand(projekt: Any, melden, speicher: Path | None,
             stunden: float) -> tuple[list[dict[str, Any]], str | None]:
    """Der Bestand, aus dem Zwischenspeicher oder frisch von der Seite."""
    from ..quellen import seitenkarte

    datei = speicher if speicher is not None else _bestandsdatei(projekt.kennung)
    gemerkt = _bestand_lesen(datei, stunden)
    if gemerkt is not None:
        return gemerkt, None

    startseite = projekt.einstellungen.get("navigation") or projekt.adresse
    angefangen = time.monotonic()
    try:
        kategorien, ausgelassen = seitenkarte.navigation(startseite)
    except seitenkarte.AbrufFehler as schiefgegangen:
        # Die Seite schweigt. Dann lieber die veraltete Karte als ein leeres
        # Formular - aber mit der Ansage, dass die Liste nicht stimmen muss.
        karte = (projekt.einstellungen.get("seitenkarte")
                 or f"{projekt.adresse.rstrip('/')}/sitemap.xml")
        hinweis = (
            f"{startseite} war nicht zu lesen ({schiefgegangen}). Die Liste "
            f"kommt aus der Seitenkarte und kann Kategorien enthalten, die es "
            f"nicht mehr gibt."
        )
        (melden or print)(hinweis)
        return seitenkarte.kategorien(karte), hinweis

    dauer = time.monotonic() - angefangen
    _bestand_schreiben(datei, kategorien)

    # Gezählt wird, was nachher wirklich zur Auswahl steht - die Bereiche
    # fallen gleich heraus. Eine Zahl im Hinweis, die nicht zur Liste
    # darunter passt, ist schlimmer als gar keine.
    angeboten = sum(1 for k in kategorien if not _ist_uebersicht(k))
    hinweis = (
        f"Bestand neu erhoben: {angeboten} Kategorien aus der Navigation "
        f"von {startseite}, {dauer:.0f} Sekunden. Gilt {stunden:.0f} Stunden, "
        f"bis dahin geht das Formular sofort auf."
    )
    if ausgelassen:
        hinweis += (f" Ausgelassen: {len(ausgelassen)} Konfiguratoren und "
                    f"Abholgebiete – dahinter steht keine Ware.")
    # Auch ins Protokoll: Wer im Dienst nachliest, warum das Formular einmal
    # lange brauchte, findet es dort und nicht nur in einem Fenster, das
    # längst wieder zu ist.
    (melden or print)(hinweis)
    return kategorien, hinweis


def _ist_uebersicht(eintrag: dict[str, Any]) -> bool:
    """Ob der Eintrag ein Bereich ist und keine Kategorie.

    Ein Bereich liegt eine Pfadebene tief (»shop-tueren«) und verweist nur
    auf das, was unter ihm hängt. »Türen Shop« meldete 1646 Produkte und
    lieferte keines.
    """
    return int(eintrag.get("tiefe") or 0) <= 1


def _bestandsdatei(kennung: str) -> Path:
    """Wo die Bestandsaufnahme eines Projekts liegt.

    Neben der Ablage, aber nicht darin: Das hier ist weggeworfenes Wissen, das
    sich jederzeit neu holen lässt. In der Datenbank hätte es eine Tabelle
    gebraucht, eine Schemafassung und eine Wanderung – für etwas, das nach
    zwölf Stunden ungültig ist.
    """
    return ablage_modul.standard_pfad().parent / "bestand" / f"{kennung}.json"


def _bestand_lesen(datei: Path, stunden: float) -> list[dict[str, Any]] | None:
    """Die gemerkte Bestandsaufnahme, falls sie noch frisch ist.

    None heißt »neu holen«. Jeder Zweifel führt hierher: fehlende Datei,
    kaputtes JSON, fehlender Zeitstempel. Ein Zwischenspeicher darf nie der
    Grund sein, warum etwas nicht geht.
    """
    try:
        daten = json.loads(datei.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None

    gespeichert = str(daten.get("gespeichert") or "")
    kategorien = daten.get("kategorien")
    if not gespeichert or not isinstance(kategorien, list):
        return None

    try:
        alter = zeiten.lesen(zeiten.jetzt_utc()) - zeiten.lesen(gespeichert)
    except ValueError:
        return None
    # Auch ein Stempel aus der Zukunft gilt nicht: Nach einer verstellten Uhr
    # bliebe die Liste sonst für immer stehen.
    if alter < timedelta(0) or alter > timedelta(hours=stunden):
        return None
    return kategorien


def _bestand_schreiben(datei: Path, kategorien: list[dict[str, Any]]) -> None:
    try:
        datei.parent.mkdir(parents=True, exist_ok=True)
        datei.write_text(
            json.dumps({"gespeichert": zeiten.jetzt_utc(),
                        "kategorien": kategorien}, ensure_ascii=False),
            encoding="utf-8",
        )
    except OSError:
        # Ein Zwischenspeicher, der sich nicht schreiben lässt, macht den
        # nächsten Aufruf langsam. Das Formular scheitern zu lassen wäre
        # schlimmer.
        pass


class Behandler(BaseHTTPRequestHandler):
    """Bedient die Anfragen. Eine Instanz je Anfrage, wie bei http.server üblich."""

    ablage_pfad: Path | None = None
    server_version = "POSTKutsche"
    sys_version = ""

    #: Wie weit der laufende Kampagnenlauf ist. Klassenweit, weil je Anfrage
    #: eine neue Instanz entsteht - und weil immer nur ein Lauf gleichzeitig
    #: sinnvoll ist.
    lauf: dict[str, Any] = {"aktiv": False}

    #: Prüfen und Setzen der Sperre in einem Zug. Der Dienst bedient Anfragen
    #: in Fäden; ohne das könnten zwei Läufe beide feststellen, dass gerade
    #: keiner läuft.
    lauf_sperre = threading.Lock()

    #: Das Abbruchsignal. `ausfuehren` fragt es zwischen den Produkten.
    abbruch = threading.Event()

    # -- Gerüst ------------------------------------------------------------

    @classmethod
    def laeuft_noch(cls) -> bool:
        """Ob wirklich eine Planung läuft – oder nur ein Rest davon steht.

        **Eine Sperre, die niemand mehr lösen kann, ist schlimmer als zwei
        Läufe.** Endet der Faden hart, bleibt `aktiv` stehen, und »Woche
        planen« geht bis zum Neustart des Dienstes nicht mehr. Deshalb zählt
        nicht nur das Häkchen, sondern auch, wann sich der Lauf zuletzt
        gerührt hat: Ein Produkt kostet etwa eine halbe Minute, zehn Minuten
        Stille sind also kein langsamer Lauf mehr, sondern ein toter.

        **Ein fehlender Stempel heißt tot, nicht »seit dem Systemstart«.**
        `time.monotonic()` zählt ab dem Hochfahren. Wer den fehlenden Stempel
        als Null einsetzt, misst also die Laufzeit der Maschine – auf einem
        Rechner, der seit Wochen läuft, ergibt das »tot«, auf einem gerade
        gestarteten »läuft«. Genau dieser Unterschied hat den Test auf einem
        frischen CI-Läufer scheitern lassen, während er hier grün war.
        """
        if not cls.lauf.get("aktiv"):
            return False
        zuletzt = cls.lauf.get("zuletzt")
        if zuletzt is None:
            return False
        return (time.monotonic() - float(zuletzt)) < LAUF_VERFALL

    def log_message(self, format: str, *args: Any) -> None:
        # Standardmäßig schreibt http.server jede Anfrage nach stderr. Bei
        # einem Kalender, der alle paar Sekunden nachlädt, ist das nur Lärm.
        pass

    def _senden(self, inhalt: bytes, art: str, kode: int = 200) -> None:
        self.send_response(kode)
        self.send_header("Content-Type", art)
        self.send_header("Content-Length", str(len(inhalt)))
        # Der Kalender soll beim Neuladen wirklich neu laden.
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(inhalt)

    def _json(self, daten: Any, kode: int = 200) -> None:
        roh = json.dumps(daten, ensure_ascii=False).encode("utf-8")
        self._senden(roh, "application/json; charset=utf-8", kode)

    def _fehler(self, meldung: str, kode: int = 400) -> None:
        self._json({"fehler": meldung}, kode)

    def _ablage(self):
        return ablage_modul.Ablage(self.ablage_pfad)

    # -- Anfragen ----------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802  (von http.server vorgegeben)
        zerlegt = urlparse(self.path)
        pfad = zerlegt.path
        frage = parse_qs(zerlegt.query)

        try:
            if pfad in ("/", "/index.html"):
                return self._datei("kalender.html")
            if pfad.startswith("/static/"):
                return self._datei(pfad[len("/static/"):])
            if pfad == "/api/projekte":
                return self._projekte()
            if pfad == "/api/uebergabe":
                return self._uebergabe_stand()
            if pfad == "/api/tippseite":
                return self._tippseite()
            if pfad == "/api/projektfarben":
                from .. import farben as farbpalette

                return self._json([
                    {"farbe": f, "ton": round(farbpalette.farbton(f))}
                    for f in farbpalette.PROJEKTFARBEN
                ])
            if pfad == "/api/netzwerke":
                return self._netzwerke()
            if pfad == "/api/beitraege":
                return self._beitraege(frage)
            if pfad.startswith("/api/beitrag/"):
                return self._beitrag(int(pfad.rsplit("/", 1)[-1]))
            if pfad == "/api/lauf":
                # »aktiv« sagt hier, ob wirklich noch etwas läuft - ein
                # hängengebliebener Rest soll die Oberfläche nicht ewig auf
                # einen Fortschritt warten lassen.
                return self._json({**Behandler.lauf,
                                   "aktiv": Behandler.laeuft_noch(),
                                   "abbruch": Behandler.abbruch.is_set()})
            if pfad == "/api/denker":
                return self._denker(frage)
            if pfad == "/api/kategorien":
                return self._kategorien(frage)
            if pfad == "/api/wissen":
                return self._wissen(frage)
            if pfad.startswith("/bild/"):
                return self._bild(int(pfad.rsplit("/", 1)[-1]),
                                  int(frage.get("nr", ["1"])[0]))
        except ValueError as fehler:
            return self._fehler(str(fehler))
        except Exception as fehler:  # noqa: BLE001
            return self._fehler(f"Unerwartet: {fehler}", 500)

        self._fehler("Nicht gefunden", 404)

    def do_POST(self) -> None:  # noqa: N802
        pfad = urlparse(self.path).path
        laenge = int(self.headers.get("Content-Length") or 0)
        try:
            rumpf = json.loads(self.rfile.read(laenge) or b"{}")
        except json.JSONDecodeError:
            return self._fehler("Der Rumpf ist kein gültiges JSON.")

        try:
            if pfad == "/api/verschieben":
                return self._verschieben(rumpf)
            if pfad == "/api/freigeben":
                return self._freigeben(rumpf)
            if pfad == "/api/bearbeiten":
                return self._bearbeiten(rumpf)
            if pfad == "/api/abgehakt":
                return self._abgehakt(rumpf)
            if pfad == "/api/entfernen":
                return self._entfernen(rumpf)
            if pfad == "/api/bild":
                return self._bild_setzen(rumpf)
            if pfad == "/api/bild/weg":
                return self._bild_weg(rumpf)
            if pfad == "/api/ablegen":
                return self._ablegen(rumpf)
            if pfad == "/api/ordner":
                return self._ordner_zeigen(rumpf)
            if pfad == "/api/projektfarbe":
                return self._projektfarbe(rumpf)
            if pfad == "/api/antwort":
                return self._antwort(rumpf)
            if pfad == "/api/wissen/streichen":
                return self._wissen_streichen(rumpf)
            if pfad == "/api/beitrag/neu":
                return self._beitrag_neu(rumpf)
            if pfad == "/api/uebergabe/los":
                return self._uebergabe_los(rumpf)
            if pfad == "/api/woche/produkt":
                return self._woche(rumpf, wochenformat_modul.PRODUKT)
            if pfad == "/api/woche/tipp":
                return self._woche(rumpf, wochenformat_modul.TIPP)
            if pfad == "/api/kampagne":
                return self._kampagne(rumpf)
            if pfad == "/api/kampagne/abbrechen":
                return self._kampagne_abbrechen(rumpf)
        except (ValueError, KeyError) as fehler:
            return self._fehler(str(fehler))
        except ablage_modul.RueckfrageOffen as fehler:
            return self._fehler(str(fehler), 409)
        except Exception as fehler:  # noqa: BLE001
            return self._fehler(f"Unerwartet: {fehler}", 500)

        self._fehler("Nicht gefunden", 404)

    # -- Auslieferung ------------------------------------------------------

    def _datei(self, name: str) -> None:
        # Kein Ausbruch aus dem statischen Ordner: Ein Pfad wie
        # »../../../etc/passwd« darf nicht ans Ziel kommen.
        ziel = (STATISCH / name).resolve()
        if not str(ziel).startswith(str(STATISCH.resolve())) or not ziel.is_file():
            return self._fehler("Nicht gefunden", 404)
        art = mimetypes.guess_type(ziel.name)[0] or "application/octet-stream"
        if art.startswith("text/") or art.endswith(("javascript", "json")):
            art += "; charset=utf-8"
        self._senden(ziel.read_bytes(), art)

    # -- Antworten ---------------------------------------------------------

    def _projekte(self) -> None:
        with self._ablage() as a:
            self._json([
                {
                    "kennung": p.kennung, "name": p.name, "farbe": p.farbe,
                    "art": p.art, "aktiv": p.aktiv,
                    "freigabe_noetig": p.freigabe_noetig,
                    "zuletzt_geholt": p.zuletzt_geholt,
                }
                for p in a.projekte()
            ])

    def _netzwerke(self) -> None:
        self._json([
            {
                "kennung": n.kennung, "name": n.name, "kuerzel": n.kuerzel,
                "farbe": n.farbe, "zeichen_max": n.zeichen_max,
                "bild_pflicht": n.bild_pflicht,
            }
            for n in netzwerke.alle()
        ])

    def _beitraege(self, frage: dict[str, list[str]]) -> None:
        """Alles, was der Kalender für einen Monat braucht – in einem Zug.

        Bewusst mit den Fassungen zusammen: Ein Kärtchen zeigt die Kürzel der
        Netzwerke, und eine zweite Anfrage je Beitrag wären bei dreißig
        Kärtchen dreißig Anfragen.
        """
        nur = frage.get("projekt")

        # Zwei Wege: ein Zeitraum in Ortszeit (»2026-08-31« bis »2026-10-12«)
        # oder ein Monat. Der Zeitraum ist der neue Weg für die rollende
        # Wochenansicht; der Monat bleibt, weil die Kommandozeile ihn nutzt.
        if frage.get("von") and frage.get("bis"):
            von = zeiten.von_ortszeit(frage["von"][0])
            bis = zeiten.von_ortszeit(frage["bis"][0])
            kopf = {"von": frage["von"][0], "bis": frage["bis"][0]}
        else:
            heute = datetime.now(zeiten.ORTSZONE)
            jahr = int(frage.get("jahr", [heute.year])[0])
            monat = int(frage.get("monat", [heute.month])[0])
            if not 1 <= monat <= 12:
                raise ValueError(f"Monat {monat} gibt es nicht.")
            von, bis = zeiten.monatsgrenzen(jahr, monat)
            kopf = {"jahr": jahr, "monat": monat}

        with self._ablage() as a:
            zeilen = a.beitraege_im_zeitraum(von, bis, nur)
            self._json({
                **kopf,
                "beitraege": [self._kaertchen(a, z) for z in zeilen],
            })

    def _kaertchen(self, a, zeile) -> dict[str, Any]:
        fassungen = a.fassungen(int(zeile["id"]))
        return {
            "id": int(zeile["id"]),
            "geplant": zeile["geplant"],
            "geplant_ort": zeiten.nach_ortszeit(zeile["geplant"]).isoformat(),
            "zustand": zeile["zustand"],
            "projekt": zeile["projekt_kennung"],
            "projekt_name": zeile["projekt_name"],
            "farbe": zeile["projekt_farbe"],
            "titel": zeile["inhalt_titel"] or zeile["notiz"] or "(ohne Titel)",
            "adresse": zeile["inhalt_adresse"],
            "netzwerke": [f["netzwerk"] for f in fassungen],
            "rueckfragen": sum(1 for f in fassungen if f["rueckfrage"]),
            "ohne_bild": [
                f["netzwerk"] for f in fassungen
                if not f["bild_pfad"] and netzwerke.netzwerk(f["netzwerk"]).bild_pflicht
            ],
        }

    def _beitrag(self, nummer: int) -> None:
        with self._ablage() as a:
            zeile = a.beitrag(nummer)
            if zeile is None:
                return self._fehler("Diesen Beitrag gibt es nicht.", 404)
            inhalt = a.db.execute(
                "SELECT titel, adresse FROM inhalte WHERE id = ?",
                (zeile["inhalt_id"],),
            ).fetchone() if zeile["inhalt_id"] else None

            self._json({
                "id": nummer,
                "titel": inhalt["titel"] if inhalt else (zeile["notiz"] or ""),
                "quelle": inhalt["adresse"] if inhalt else None,
                "geplant": zeile["geplant"],
                "geplant_ort": zeiten.nach_ortszeit(zeile["geplant"]).isoformat(),
                "zustand": zeile["zustand"],
                "notiz": zeile["notiz"],
                "wiederholung_von": zeile["wiederholung_von"],
                "fassungen": [
                    {
                        "id": int(f["id"]),
                        "netzwerk": f["netzwerk"],
                        "text": f["text"],
                        "schlagworte": f["schlagworte"],
                        "bild_pfad": f["bild_pfad"],
                        "bild": f"/bild/{int(f['id'])}" if f["bild_pfad"] else None,
                        # Das zweite Bild als eigene Felder und nicht als
                        # Liste: Eine ältere Oberfläche liest »bild« weiter
                        # und zeigt eben nur das erste, statt zu scheitern.
                        "bild_pfad2": f["bild_pfad2"],
                        "bild2": (f"/bild/{int(f['id'])}?nr=2"
                                  if f["bild_pfad2"] else None),
                        "bild_text": f["bild_text"],
                        "bild_text2": f["bild_text2"],
                        "versandart": f["versandart"],
                        "zustand": f["zustand"],
                        "rueckfrage": f["rueckfrage"],
                        "von_hand": bool(f["von_hand"]),
                        "fehler": f["fehler"],
                    }
                    for f in a.fassungen(nummer)
                ],
            })

    def _kategorien(self, frage: dict[str, list[str]]) -> None:
        """Die Kategorien eines Projekts – die Gliederung des Shops.

        Wird beim Anlegen einer Kampagne gebraucht: Man wählt aus, was der
        Shop ohnehin hat, statt Adressen abzutippen.
        """
        kennung = frage.get("projekt", [""])[0]
        with self._ablage() as a:
            projekt = a.projekt(kennung)
        if projekt is None:
            return self._fehler(f"Kein Projekt »{kennung}«.", 404)
        if projekt.art not in ("seitenkarte", "wordpress"):
            return self._fehler(
                f"Kategorien gibt es für Blogs und für Seiten ohne "
                f"Schnittstelle, nicht für {projekt.art}.", 400
            )

        kategorien, hinweis = kategorien_des_projekts(
            projekt, frage.get("bereich", [None])[0])

        with self._ablage() as a:
            zuletzt = a.kategorien_zuletzt(projekt.id)

        # »Zuletzt bespielt« liest sich aus dem Pfad der beworbenen Produkte.
        # Bei Shopware bleibt es leer, und das ist richtig so: Dort liegt das
        # Produkt nicht im Pfad seiner Kategorie, also lässt sich aus der
        # Adresse nicht ablesen, wozu es gehörte. Lieber nichts anzeigen als
        # eine Woche behaupten, die nicht stimmt.
        for eintrag in kategorien:
            ordner = str(eintrag["adresse"]).rstrip("/").rsplit("/", 1)[0]
            wann = zuletzt.get(ordner)
            if wann:
                jahr, woche = zeiten.kalenderwoche(wann)
                eintrag["zuletzt"] = f"KW {woche}/{str(jahr)[2:]}"
                eintrag["zuletzt_stempel"] = wann
            else:
                eintrag["zuletzt"] = None

        # Ein Objekt und keine Liste, damit der Hinweis mitkommt. Wer den
        # Kalender im Browser stehen hat, muss nach einer Änderung hier hart
        # neu laden - eine alte kalender.js bekäme sonst eine Liste ohne
        # Einträge.
        self._json({"kategorien": kategorien, "hinweis": hinweis})

    def _bild(self, fassung_id: int, nummer: int = 1) -> None:
        """Liefert das Bild einer Fassung aus.

        Nur Dateien aus dem Bilderordner: Der Pfad kommt zwar aus unserer
        eigenen Ablage, aber ein Dienst, der beliebige Pfade ausliefert, ist
        ein Dienst, der irgendwann /etc/passwd ausliefert.
        """
        from .. import bilder

        with self._ablage() as a:
            zeile = a.db.execute(
                "SELECT bild_pfad, bild_pfad2 FROM fassungen WHERE id = ?",
                (fassung_id,)
            ).fetchone()

        # »?nr=2« holt das zweite Bild. Als Frage und nicht als eigener Pfad,
        # damit eine ältere Oberfläche ohne diesen Zusatz weiter das erste
        # bekommt - statische Dateien wirken beim Benutzer sofort, der
        # Dienst erst nach seinem Neustart.
        spalte = "bild_pfad2" if nummer == 2 else "bild_pfad"
        if zeile is None or not zeile[spalte]:
            return self._fehler("Zu dieser Fassung gibt es kein Bild.", 404)

        # Der gespeicherte Pfad ist absolut und stimmt nach einem Umzug auf
        # einen Stick oder an einen anderen Rechner nicht mehr. `wiederfinden`
        # sucht dann denselben Dateinamen im aktuellen Bilderordner.
        gefunden = bilder.wiederfinden(zeile[spalte])
        if gefunden is None:
            return self._fehler("Das Bild liegt nicht mehr da.", 404)
        datei = gefunden.resolve()
        # Der Ausliefer-Riegel bleibt: Nur aus den eigenen Ordnern, damit
        # ein manipulierter Pfad nicht das halbe Dateisystem öffnet.
        erlaubt = [bilder.ordner().resolve(), bilder.dokumentenordner().resolve()]
        if not any(str(datei).startswith(str(o)) for o in erlaubt) \
                or not datei.is_file():
            return self._fehler("Das Bild liegt nicht mehr da.", 404)

        art = mimetypes.guess_type(datei.name)[0] or "application/octet-stream"
        self._senden(datei.read_bytes(), art)

    # -- Änderungen --------------------------------------------------------

    def _verschieben(self, rumpf: dict[str, Any]) -> None:
        """Das Ziehen im Kalender landet hier."""
        nummer = int(rumpf["id"])
        # Die Oberfläche schickt Ortszeit - der Benutzer denkt in Ortszeit.
        geplant = zeiten.von_ortszeit(str(rumpf["geplant"]))
        with self._ablage() as a:
            if not a.beitrag_verschieben(nummer, geplant):
                return self._fehler("Diesen Beitrag gibt es nicht.", 404)
            self._json({"id": nummer, "geplant": geplant,
                        "lesbar": zeiten.lesbar(geplant)})

    def _denker(self, frage: dict[str, list[str]]) -> None:
        """Wer für dieses Projekt schreibt.

        Die Oberfläche sagt es vor dem Planen dazu: Wer glaubt, Claude
        schreibe gerade, und in Wahrheit steht der Weg auf »hand«, wundert
        sich sonst über leere Felder.

        **Ob er auch antwortet**, steht getrennt daneben. Diese Auskunft
        kostet eine echte Anfrage, also wird sie nicht hier erhoben, sondern
        nachgeschlagen; fehlt sie, holt ein Faden sie nach und der nächste
        Aufruf hat sie. Den Kalender dafür sekundenlang warten zu lassen
        wäre der falsche Handel - er soll aufgehen, nicht prüfen.
        """
        from .. import denker

        kennung = (frage.get("projekt") or [""])[0]
        with self._ablage() as a:
            projekt = a.projekt(kennung) if kennung else None
        weg, einstellungen = denker.waehlen(projekt)

        stand = denker_stand(weg)
        if stand is None and weg != denker.HAND:
            threading.Thread(
                target=self._denker_nachsehen_still,
                args=(weg, einstellungen),
                daemon=True,
            ).start()

        self._json({
            "weg": weg,
            "name": denker.NAMEN[weg],
            "modell": einstellungen.get("modell") or "",
            "schreibt": weg != denker.HAND,
            # None heißt »noch nicht geprüft« und darf nicht als »geht nicht«
            # gelesen werden - die Oberfläche unterscheidet das.
            "geht": True if weg == denker.HAND else (stand or {}).get("geht"),
            # Der Grund kommt von dem, der nicht antwortet, die Abhilfe von
            # uns. Beides gehört in die Leiste: »OAuth session expired« sagt,
            # was los ist, »claude auth login« sagt, was zu tun ist.
            "grund": (stand or {}).get("grund") or "",
            "abhilfe": denker.nicht_da(weg),
        })

    @staticmethod
    def _denker_nachsehen_still(weg: str, einstellungen: dict[str, Any]) -> None:
        try:
            denker_nachsehen(weg, einstellungen)
        except Exception:  # noqa: BLE001
            # Ein gescheiterter Blick darf den Dienst nicht mitnehmen. Beim
            # nächsten Aufruf wird es wieder versucht.
            pass

    def _beitrag_neu(self, rumpf: dict[str, Any]) -> None:
        """Ein Beitrag, den niemand gefunden hat – du willst ihn einfach.

        Bisher entstand ein Beitrag nur aus einem abgerufenen Inhalt oder aus
        der Wochenplanung. Für eine Ankündigung, die auf keiner eigenen Seite
        steht – ein Termin, ein Dank, ein Hinweis – gab es keinen Weg außer
        dem Umweg über ein fremdes Produkt.

        Wer schreibt, entscheidet der Weg des Projekts: Steht er auf »hand«,
        stehen Titel und Anriss im Feld und der Rest ist deine Sache. Sonst
        schreibt der eingestellte Dienst los.
        """
        from .. import denker

        kennung = str(rumpf.get("projekt", "")).strip()
        titel = str(rumpf.get("titel", "")).strip()
        if not titel:
            raise ValueError("Ohne Titel lässt sich nichts anlegen.")
        netze = [str(n) for n in (rumpf.get("netzwerke") or []) if str(n).strip()]
        if not netze:
            raise ValueError("Mindestens ein Netzwerk muss dabei sein.")
        for netz in netze:
            netzwerke.netzwerk(netz)  # wirft, wenn es das Netzwerk nicht gibt

        geplant = zeiten.von_ortszeit(str(rumpf["geplant"]))
        adresse = str(rumpf.get("adresse", "")).strip()
        text = str(rumpf.get("text", "")).strip()

        with self._ablage() as a:
            projekt = a.projekt(kennung)
            if projekt is None:
                return self._fehler(f"Kein Projekt »{kennung}«.", 404)

            inhalt = {
                "titel": titel, "text": text, "adresse": adresse,
                "bild_adresse": None, "kategorien": [],
            }
            # Eine eigene Kennung je Beitrag: Ein von Hand angelegter Inhalt
            # ist nicht dieselbe Sache wie ein zweiter mit gleichem Titel, und
            # »inhalt_merken« würde den ersten sonst überschreiben.
            fremd_id = f"hand-{zeiten.jetzt_utc()}"
            inhalt_id, _ = a.inhalt_merken(
                projekt.id, fremd_id, titel, adresse or f"hand:{fremd_id}", text)

            weg, _ = denker.waehlen(projekt)
            try:
                fassungen = denker.schreiben(
                    inhalt, netze, projekt.name,
                    art=(denker.BLOG if projekt.art == "wordpress"
                         else denker.PRODUKT),
                    projektdaten=projekt)
            except (denker.DenkerFehler, denker.AntwortFehler) as fehler:
                # Der Beitrag soll trotzdem entstehen: Der Termin steht, das
                # Feld lässt sich von Hand füllen. Ein Fehlschlag beim
                # Schreiben ist kein Grund, den Kalendereintrag zu verwerfen.
                fassungen = denker.hand.fassungen(inhalt, netze)
                meldung = f"Angelegt, aber nicht geschrieben: {fehler}"
            else:
                meldung = ""

            beitrag = a.beitrag_anlegen(projekt.id, geplant, inhalt_id=inhalt_id)
            for netz, fassung in fassungen.items():
                # Die Versandart bleibt auf der Vorgabe, wie überall sonst:
                # Ob ein Netzwerk über die Schnittstelle geht oder von Hand,
                # hängt am Konto, nicht am einzelnen Beitrag.
                a.fassung_setzen(beitrag, netz, fassung["text"],
                                 fassung.get("schlagworte", ""),
                                 rueckfrage=fassung.get("rueckfrage"))

            self._json({"id": beitrag, "geplant": geplant,
                        "lesbar": zeiten.lesbar(geplant),
                        "weg": weg, "meldung": meldung})

    def _uebergabe_stand(self) -> None:
        """Was auf beiden Seiten liegt – Grundlage für die beiden Knöpfe."""
        from .. import uebergabe as u

        traeger = u.datentraeger_suchen()
        if not traeger:
            return self._json({
                "traeger": None,
                "hinweis": ("Kein Datenträger für POSTKutsche gefunden. "
                            "Erwartet wird ein angesteckter Datenträger, in "
                            "dessen Namen »POSTKutsche« vorkommt."),
            })
        ziel = traeger[0]
        with self._ablage() as a:
            stand = u.vergleich(a.pfad, ziel)
        self._json({"traeger": str(ziel), **stand})

    def _uebergabe_los(self, rumpf: dict[str, Any]) -> None:
        """Mitnehmen oder zurückholen – die eigentliche Übergabe."""
        from .. import uebergabe as u

        traeger = u.datentraeger_suchen()
        if not traeger:
            return self._fehler("Kein Datenträger angesteckt.", 404)
        richtung = str(rumpf.get("richtung", ""))
        with self._ablage() as a:
            pfad = a.pfad
        try:
            ergebnis = u.uebergeben(pfad, traeger[0], richtung,
                                    trotzdem=bool(rumpf.get("trotzdem")))
        except u.UebergabeFehler as fehler:
            return self._fehler(str(fehler), 409)
        self._json(ergebnis)

    def _tippseite(self) -> None:
        """Ob die Tipp-Seite die laufende Woche zeigt.

        `aktuell: null` heißt »noch nicht nachgesehen« und darf nicht
        warnen – dieselbe Regel wie bei der Denker-Leiste: Eine Warnung, die
        sich Sekunden später selbst widerruft, lernt man zu übersehen.
        """
        kennung = wochenformat_modul.VORGABEPROJEKT[wochenformat_modul.TIPP]
        _, laufend = zeiten.kalenderwoche(zeiten.jetzt_utc())
        stand = tippseite_stand(kennung)
        if stand is None:
            threading.Thread(target=tippseite_nachsehen, args=(kennung,),
                             daemon=True).start()
            return self._json({"aktuell": None, "woche": laufend})
        steht = stand.get("woche")
        aktuell = None if steht is None else (steht >= laufend)
        self._json({
            "aktuell": aktuell,
            "woche": laufend,
            "steht": steht,
            "abhilfe": (
                f"Auf der Seite »Tipp der Woche« steht noch KW {steht}, "
                f"laufend ist KW {laufend}. Entweder ist der Tipp noch nicht "
                f"geschrieben, oder die Datei liegt noch unter »Dokumente« und "
                f"ist nicht hochgeladen." if aktuell is False else ""),
        })

    def _woche(self, rumpf: dict[str, Any], art: str) -> None:
        """»Tipp der Woche« und »Produkt der Woche« anlegen.

        Beides dauert: eine Claude-Anfrage und zwei Grafiken, zusammen leicht
        eine Minute. Trotzdem wird hier gewartet statt im Hintergrund
        gearbeitet – anders als bei der Wochenplanung entsteht *ein* Beitrag,
        und wer ihn anlegt, will wissen, ob er fertig geworden ist. Ein
        Fortschrittsbalken für einen einzigen Schritt wäre Theater.
        """
        kennung = str(rumpf.get("projekt", "")).strip()
        netze = [str(n) for n in (rumpf.get("netzwerke") or [])]
        geplant = zeiten.von_ortszeit(str(rumpf["geplant"]))

        with self._ablage() as a:
            try:
                if art == wochenformat_modul.PRODUKT:
                    ergebnis = wochenformat_modul.produkt(
                        a, kennung, str(rumpf.get("adresse", "")).strip(),
                        geplant, netze)
                else:
                    ergebnis = wochenformat_modul.tipp(
                        a, kennung, str(rumpf.get("thema", "")),
                        geplant, netze,
                        bild_adresse=str(rumpf.get("bild", "")).strip() or None,
                        hinweise=str(rumpf.get("hinweise", "")))
            except wochenformat_modul.WochenFehler as fehler:
                return self._fehler(str(fehler))
        self._json(ergebnis)

    def _freigeben(self, rumpf: dict[str, Any]) -> None:
        nummer = int(rumpf["id"])
        with self._ablage() as a:
            a.freigeben(nummer)  # wirft RueckfrageOffen, wenn Fragen offen sind
            self._json({"id": nummer, "zustand": ablage_modul.BEITRAG_FREIGEGEBEN})

    def _bearbeiten(self, rumpf: dict[str, Any]) -> None:
        with self._ablage() as a:
            a.fassung_bearbeiten(
                int(rumpf["fassung"]),
                str(rumpf["text"]),
                rumpf.get("schlagworte"),
                # Die Bildbeschreibungen kommen nur mit, wenn die Oberfläche
                # sie schickt. Eine ältere schickt sie nicht - dann bleibt
                # stehen, was da ist, statt gelöscht zu werden.
                bild_text=rumpf.get("bild_text"),
                bild_text2=rumpf.get("bild_text2"),
            )
            self._json({"fassung": int(rumpf["fassung"]), "von_hand": True})

    def _antwort(self, rumpf: dict[str, Any]) -> None:
        """Beantwortet eine Rückfrage und lässt den Text nachbessern.

        Die Schleife, die POSTKutsche besser macht statt nur schneller:
        Claude fragt, du antwortest, der Text wird genauer. Ohne sie bleibt
        nur, den Text von Hand zu ergänzen - dann lernt niemand etwas.
        """
        from .. import denker

        fassung_id = int(rumpf["fassung"])
        antwort = str(rumpf.get("antwort", "")).strip()
        if not antwort:
            raise ValueError("Ohne Antwort lässt sich nichts nachbessern.")
        # Der Schalter aus der Oberfläche. Fehlt er - etwa weil eine ältere
        # Seite im Browser steht -, gilt die Antwort nur für dieses Produkt.
        # Das ist die harmlosere Annahme: Produktwissen geht niemanden sonst
        # etwas an, eine falsch verallgemeinerte Regel dagegen steht bei
        # jedem künftigen Entwurf im Weg.
        allgemein = bool(rumpf.get("allgemein"))

        with self._ablage() as a:
            zeile = a.db.execute(
                """SELECT f.*, b.inhalt_id, b.projekt_id FROM fassungen f
                   JOIN beitraege b ON b.id = f.beitrag_id
                   WHERE f.id = ?""", (fassung_id,)
            ).fetchone()
            if zeile is None:
                return self._fehler("Diese Fassung gibt es nicht.", 404)
            if not zeile["rueckfrage"]:
                return self._fehler("Zu dieser Fassung ist keine Frage offen.")

            inhalt = a.db.execute(
                "SELECT titel, text, adresse, bild_adresse FROM inhalte WHERE id = ?",
                (zeile["inhalt_id"],),
            ).fetchone() if zeile["inhalt_id"] else None

            quelle = {
                "titel": inhalt["titel"] if inhalt else "",
                "text": inhalt["text"] if inhalt else "",
                "adresse": inhalt["adresse"] if inhalt else "",
                "bild_adresse": inhalt["bild_adresse"] if inhalt else None,
                "kategorien": [],
            }

            # Das Projekt mitgeben: Daran hängt, wer nachbessert. Ein Blog,
            # der von Hand geschrieben wird, soll nicht plötzlich einen
            # fremden Dienst anrufen, nur weil jemand eine Frage beantwortet.
            eigner = next((p for p in a.projekte()
                           if p.id == zeile["projekt_id"]), None)
            neu = denker.nachbessern(
                quelle, zeile["netzwerk"], zeile["text"],
                zeile["rueckfrage"], antwort, projektdaten=eigner,
            )

            # Die Antwort wird an den Beitrag geschrieben. Sie gehört zur
            # Geschichte: Wer später liest, warum dort etwas Bestimmtes steht,
            # findet Frage und Antwort beieinander.
            beitrag = a.beitrag(int(zeile["beitrag_id"]))
            vermerk = (beitrag["notiz"] + "\n\n" if beitrag["notiz"] else "")
            vermerk += f"F: {zeile['rueckfrage']}\nA: {antwort}"
            a.db.execute("UPDATE beitraege SET notiz = ? WHERE id = ?",
                         (vermerk, int(zeile["beitrag_id"])))

            a.db.execute(
                """UPDATE fassungen SET text = ?, schlagworte = ?,
                       rueckfrage = ?, von_hand = 0 WHERE id = ?""",
                (neu["text"], neu["schlagworte"], neu["rueckfrage"], fassung_id),
            )
            a.db.commit()
            a._beitrag_nachfuehren(int(zeile["beitrag_id"]))

            # Und dasselbe noch einmal, damit es beim nächsten Mal nicht
            # wieder gefragt wird. Der Vermerk oben gehört zum Beitrag und
            # erklärt ihn; hier geht es um das Projekt.
            adresse = "" if allgemein else str(quelle["adresse"] or "")
            # Ein Beitrag ohne Inhalt hat keine Adresse. Die Antwort dann als
            # allgemein zu verbuchen wäre eine Unterstellung - lieber gar
            # nicht merken als etwas zur Regel machen, was keine sein sollte.
            gemerkt = (a.wissen_merken(int(zeile["projekt_id"]),
                                       str(zeile["rueckfrage"]), antwort,
                                       adresse=adresse)
                       if allgemein or adresse else None)

        self._json({
            "fassung": fassung_id,
            "text": neu["text"],
            "schlagworte": neu["schlagworte"],
            # Claude darf erneut fragen - lieber zweimal fragen als einmal raten.
            "rueckfrage": neu["rueckfrage"],
            "gemerkt": bool(gemerkt),
            "allgemein": allgemein,
        })

    def _wissen(self, frage: dict[str, list[str]]) -> None:
        """Was ein Projekt aus Rückfragen gelernt hat – zum Durchsehen.

        **Eine Sammlung, die nur wächst, wird zur Last.** Nach einem halben
        Jahr steht dort etwas, das nicht mehr stimmt – ein Lieferant hat
        gewechselt, eine Norm ist abgelöst –, und wenn niemand es findet,
        schreibt Claude es weiter in jeden Beitrag. Deshalb ist diese Liste
        genauso wichtig wie das Sammeln selbst.

        Zurück kommt alles, nicht nur die zwölf, die in eine Anweisung gehen:
        Aufräumen kann nur, wer alles sieht.
        """
        kennung = frage.get("projekt", [""])[0]
        with self._ablage() as a:
            projekt = a.projekt(kennung)
            if projekt is None:
                return self._fehler(f"Kein Projekt »{kennung}«.", 404)
            zeilen = a.wissen_alles(projekt.id)
            # Welche Einträge wirklich in jede Anweisung gehen: die
            # allgemeinen, und davon nur so viele, wie die Grenze zulässt.
            # Wer zwanzig gesammelt hat, soll sehen, dass acht davon
            # stillschweigend nicht mitgehen.
            in_anweisung = {int(z["id"]) for z in a.wissen(projekt.id)}

        self._json({
            "projekt": projekt.kennung,
            "grenze": ablage_modul.Ablage.WISSENSGRENZE,
            "eintraege": [
                {
                    "id": int(z["id"]),
                    "frage": z["frage"],
                    "antwort": z["antwort"],
                    "adresse": z["adresse"],
                    # Ohne Adresse gilt es für das ganze Projekt und geht bei
                    # jedem Entwurf mit. Das ist der Unterschied, der zählt.
                    "allgemein": not z["adresse"],
                    "angelegt": z["angelegt"],
                    "angelegt_ort": zeiten.nach_ortszeit(z["angelegt"]).isoformat(),
                    "in_anweisung": int(z["id"]) in in_anweisung,
                }
                for z in zeilen
            ],
        })

    def _wissen_streichen(self, rumpf: dict[str, Any]) -> None:
        nummer = int(rumpf["wissen"])
        with self._ablage() as a:
            if not a.wissen_streichen(nummer):
                return self._fehler("Diesen Eintrag gibt es nicht.", 404)
        self._json({"gestrichen": nummer})

    def _projektfarbe(self, rumpf: dict[str, Any]) -> None:
        """Ändert die Farbe eines Projekts.

        Geprüft wird nur die Form, nicht die Palette: Wer eine eigene Farbe
        will, soll sie nehmen dürfen. Die Palette ist ein Vorschlag, keine
        Vorschrift - sie hält Abstand zu den Netzwerkfarben, aber das muss
        niemand hinnehmen, der es besser weiß.
        """
        import re as _re

        farbe = str(rumpf.get("farbe", "")).strip().lower()
        if not _re.fullmatch(r"#[0-9a-f]{6}", farbe):
            raise ValueError(f"»{farbe}« ist keine Farbe im Format #rrggbb.")

        kennung = str(rumpf["projekt"])
        with self._ablage() as a:
            projekt = a.projekt(kennung)
            if projekt is None:
                return self._fehler(f"Kein Projekt »{kennung}«.", 404)
            a.db.execute("UPDATE projekte SET farbe = ? WHERE id = ?",
                         (farbe, projekt.id))
            a.db.commit()

        from .. import farben as farbpalette
        from .. import netzwerke as netze

        # Warnen, nicht verbieten: Wer eine Farbe nimmt, die aussieht wie eine
        # Netzwerkmarke, soll das erfahren - entscheiden darf er trotzdem.
        naechstes = min(netze.alle(),
                        key=lambda n: farbpalette.tonabstand(farbe, n.farbe))
        warnung = None
        if farbpalette.tonabstand(farbe, naechstes.farbe) < 35:
            warnung = (f"Diese Farbe liegt nah an {naechstes.name} – "
                       "im Kalender könnte man sie verwechseln.")

        self._json({"projekt": kennung, "farbe": farbe, "warnung": warnung})

    def _kampagne(self, rumpf: dict[str, Any]) -> None:
        """Legt eine Kampagne an: Thema, Woche, Kategorien, Hersteller.

        Der Aufruf kann Minuten dauern - je Beitrag ein Claude-Aufruf. Er
        läuft trotzdem geradeaus und nicht im Hintergrund: Ein halb angelegter
        Wochenplan wäre schlimmer als eine Anzeige, die eine Weile wartet.
        """
        from .. import kampagnen
        from ..kampagnenlauf import ausfuehren

        kampagne = kampagnen.Kampagne(
            thema=str(rumpf["thema"]).strip(),
            projekt=str(rumpf["projekt"]),
            kalenderwoche=int(rumpf["kalenderwoche"]),
            jahr=int(rumpf["jahr"]),
            kategorien=[str(k) for k in rumpf.get("kategorien", [])],
            netzwerke=[str(n) for n in rumpf.get("netzwerke", ["facebook"])],
            je_tag=int(rumpf.get("je_tag", 1)),
            # Ohne Angabe die Werktage - so war es, bevor die Auswahl kam.
            tage=tuple(int(t) for t in rumpf.get("tage", [0, 1, 2, 3, 4])),
            hersteller=[str(h) for h in rumpf.get("hersteller", [])],
        )
        bestaetigt = bool(rumpf.get("bestaetigt"))
        umgang = str(rumpf.get("wiederholungen", "fragen"))
        # Immer neu formulieren, ohne Wahlmöglichkeit: Es gibt keinen Fall,
        # in dem wortgleich besser wäre. Facebook und Instagram halten solche
        # Beiträge zurück, und bei Mastodon liest sie niemand zweimal.
        # Prüfen und Setzen unter einer Sperre: Sonst stellen zwei gleichzeitig
        # eintreffende Anfragen beide fest, dass gerade keine Planung läuft.
        with Behandler.lauf_sperre:
            if Behandler.laeuft_noch():
                return self._fehler(
                    "Es läuft schon eine Planung. Im Planungsfenster steht "
                    "»Planung abbrechen«, wenn du sie beenden willst.", 409)
            # Das Signal des vorigen Laufs zurücksetzen, sonst bräche der neue
            # sofort ab.
            Behandler.abbruch.clear()
            Behandler.lauf = {"aktiv": True, "getan": 0,
                              "gesamt": kampagne.anzahl, "text": "beginnt …",
                              "zuletzt": time.monotonic()}

        def melden_fortschritt(getan: int, gesamt: int, text: str) -> None:
            Behandler.lauf.update({
                "aktiv": True, "getan": getan, "gesamt": gesamt, "text": text,
                # Der Zeitstempel ist das Lebenszeichen, an dem `laeuft_noch`
                # einen abgestürzten Lauf von einem langsamen unterscheidet.
                "zuletzt": time.monotonic(),
            })

        try:
            with self._ablage() as a:
                bericht = ausfuehren(a, kampagne, fortschritt=melden_fortschritt,
                                     bestaetigt=bestaetigt,
                                     wiederholungen=umgang,
                                     abbrechen=Behandler.abbruch.is_set)
        finally:
            # In jedem Fall: auch wenn der Lauf mit einer Ausnahme endet oder
            # der Browser die Verbindung längst geschlossen hat. Eine Sperre,
            # die hängen bleibt, sperrt bis zum Neustart des Dienstes.
            Behandler.lauf = {"aktiv": False}
            Behandler.abbruch.clear()
        self._json(bericht)

    def _kampagne_abbrechen(self, rumpf: dict[str, Any]) -> None:
        """Bricht den laufenden Kampagnenlauf ab.

        **Abbrechen heißt abbrechen und wegräumen.** Bisher schloss der Knopf
        nur das Fenster: Der Lauf lief im Dienst weiter, legte Beiträge an und
        hielt die Sperre - genau das hat der Benutzer als »die Artikel sind
        schon markiert, und es heißt, es läuft schon eine Planung« gemeldet.

        Gesetzt wird nur das Signal; abgeräumt wird im Lauf selbst, zwischen
        zwei Produkten. Von außen in eine laufende Kette hineinzugreifen hieße,
        zwei Stellen über denselben Zustand entscheiden zu lassen.
        """
        if not Behandler.lauf.get("aktiv"):
            return self._json({"abgebrochen": False,
                               "hinweis": "Gerade läuft keine Planung."})
        Behandler.abbruch.set()
        Behandler.lauf.update({"text": "wird abgebrochen …"})
        self._json({"abgebrochen": True})

    def _bild_setzen(self, rumpf: dict[str, Any]) -> None:
        """Tauscht das Bild einer Fassung aus.

        Erwartet den Inhalt als Datenadresse aus dem Browser. Der Weg über
        die Ablage statt über einen Dateipfad ist Absicht: Der Browser kennt
        den Pfad einer hochgeladenen Datei nicht, und ein Dienst, der
        beliebige Pfade entgegennimmt, liest irgendwann fremde Dateien.
        """
        import base64
        import re as _re

        from .. import bilder

        roh = str(rumpf.get("daten", ""))
        treffer = _re.match(r"data:image/(\w+);base64,(.+)$", roh, _re.DOTALL)
        if not treffer:
            raise ValueError("Das ist kein Bild.")

        inhalt = base64.b64decode(treffer.group(2))
        if len(inhalt) > bilder.GROESSE_MAX:
            raise ValueError("Das Bild ist zu groß.")

        fassung = int(rumpf["fassung"])
        # Ohne Angabe das erste Bild: Eine ältere Oberfläche kennt die Nummer
        # nicht und meint immer das erste.
        nummer = 2 if int(rumpf.get("nummer") or 1) == 2 else 1
        marke = "" if nummer == 1 else "-2"

        ziel = bilder.ordner() / f"eigenes-{fassung}{marke}.{treffer.group(1)}"
        ziel.write_bytes(inhalt)

        # Zuschneiden, wenn Pillow da ist - sonst bleibt es, wie es kam. Der
        # Zuschnitt gilt für beide Bilder; ein Beitrag mit einem 4:5- und
        # einem Querformatbild sieht im Karussell schief aus.
        pfad = ziel
        if bilder.pillow_da():
            try:
                pfad = bilder._zuschneiden(
                    ziel, bilder.ordner() / f"eigenes-{fassung}{marke}-4x5.jpg")
            except Exception:  # noqa: BLE001
                pass

        spalte = "bild_pfad2" if nummer == 2 else "bild_pfad"
        with self._ablage() as a:
            a.db.execute(f"UPDATE fassungen SET {spalte} = ? WHERE id = ?",
                         (str(pfad), fassung))
            a.db.commit()
        self._json({"fassung": fassung, "nummer": nummer,
                    "bild": f"/bild/{fassung}?nr={nummer}"})

    def _bild_weg(self, rumpf: dict[str, Any]) -> None:
        """Nimmt ein Bild von der Fassung.

        Betrifft nur den Eintrag, nicht die Datei: Dieselbe Datei kann an
        einem anderen Beitrag hängen, und der Bilderordner wird ohnehin
        aufgeräumt, nicht einzeln geleert.
        """
        fassung = int(rumpf["fassung"])
        nummer = 2 if int(rumpf.get("nummer") or 1) == 2 else 1
        spalte = "bild_pfad2" if nummer == 2 else "bild_pfad"
        with self._ablage() as a:
            a.db.execute(f"UPDATE fassungen SET {spalte} = NULL WHERE id = ?",
                         (fassung,))
            a.db.commit()
        self._json({"fassung": fassung, "nummer": nummer})

    def _ablegen(self, rumpf: dict[str, Any]) -> None:
        """Legt die Bilder einer Fassung unter »Dokumente« ab.

        **Warum der Dienst das tut und nicht der Browser.** Wohin ein
        Download geht, entscheidet der Browser – meist »Downloads«, und eine
        Webseite kann daran nichts ändern; ein `download`-Attribut setzt nur
        den Dateinamen. Der Dienst läuft aber auf demselben Rechner und kann
        die Datei hinlegen, wo sie hingehört. Der Knopf zum Herunterladen
        bleibt daneben stehen: Er ist der Weg, das Bild in Facebook zu
        bekommen.
        """
        from .. import bilder

        fassung_id = int(rumpf["fassung"])
        with self._ablage() as a:
            zeile = a.db.execute(
                """SELECT f.bild_pfad, f.bild_pfad2, f.netzwerk, b.geplant,
                          p.kennung AS projekt, i.titel
                   FROM fassungen f
                   JOIN beitraege b ON b.id = f.beitrag_id
                   JOIN projekte p ON p.id = b.projekt_id
                   LEFT JOIN inhalte i ON i.id = b.inhalt_id
                   WHERE f.id = ?""", (fassung_id,)
            ).fetchone()

        if zeile is None:
            return self._fehler("Diese Fassung gibt es nicht.", 404)

        titel = zeile["titel"] or zeile["projekt"]
        gelegt: list[str] = []
        for nummer, spalte in ((1, "bild_pfad"), (2, "bild_pfad2")):
            if not zeile[spalte]:
                continue
            try:
                gelegt.append(str(bilder.ablegen(
                    zeile[spalte], zeile["projekt"], zeile["geplant"],
                    zeile["netzwerk"], titel, fassung_id, nummer)))
            except bilder.BildFehler as fehler:
                return self._fehler(str(fehler))

        if not gelegt:
            return self._fehler("Zu dieser Fassung gibt es kein Bild.", 404)

        self._json({
            "fassung": fassung_id,
            "dateien": gelegt,
            "ordner": str(Path(gelegt[0]).parent),
        })

    def _ordner_zeigen(self, rumpf: dict[str, Any]) -> None:
        """Öffnet den Ablageordner in der Dateiverwaltung.

        Ohne Parameter, und das ist der Punkt: Der Pfad kommt aus dem
        Programm. Ein Dienst, der einen Pfad aus der Anfrage öffnet, öffnet
        irgendwann etwas anderes.
        """
        from .. import bilder

        ziel = bilder.dokumentenordner() / bilder.SAMMELORDNER
        ziel.mkdir(parents=True, exist_ok=True)
        self._json({"ordner": str(ziel), "geoeffnet": bilder.ordner_zeigen(ziel)})

    def _entfernen(self, rumpf: dict[str, Any]) -> None:
        """Löscht einen Beitrag, der noch nicht erschienen ist.

        Was draußen war, weist die Ablage ab - hier wird das nicht noch
        einmal geprüft, sondern die Begründung durchgereicht. Zwei Prüfungen
        derselben Regel weichen irgendwann voneinander ab.
        """
        with self._ablage() as a:
            a.beitrag_entfernen(int(rumpf["id"]))
            self._json({"entfernt": int(rumpf["id"])})

    def _abgehakt(self, rumpf: dict[str, Any]) -> None:
        """»Von Hand veröffentlicht« – der Weg für Facebook und Instagram."""
        with self._ablage() as a:
            a.fassung_vermerken(
                int(rumpf["fassung"]),
                ablage_modul.FASSUNG_ABGEHOLT,
                rumpf.get("adresse"),
            )
            self._json({"fassung": int(rumpf["fassung"]),
                        "zustand": ablage_modul.FASSUNG_ABGEHOLT})


def sagen(text: str) -> None:
    """`print`, aber sofort.

    Hängt die Ausgabe nicht an einem Terminal, puffert Python sie blockweise
    - unter systemd steht im Journal also nichts, bis ein paar Kilobyte
    zusammengekommen sind. Bei vier Zeilen beim Start heißt das: nie. Genau
    die Zeile, die vor einer abgelaufenen Anmeldung warnt, käme nie an.
    """
    print(text, flush=True)


def _denker_beim_start(melden=sagen) -> None:
    """Sagt auf der Konsole, wer schreibt – und ob er antwortet."""
    from .. import denker

    try:
        weg, einstellungen = denker.waehlen()
        if weg == denker.HAND:
            melden(f"Es schreibt: {denker.NAMEN[weg]}")
            return
        if denker_nachsehen(weg, einstellungen):
            melden(f"Es schreibt: {denker.NAMEN[weg]} – antwortet.")
        else:
            grund = (denker_stand(weg) or {}).get("grund") or ""
            melden(f"Es schreibt: {denker.NAMEN[weg]} – antwortet NICHT."
                   + (f" {grund}" if grund else ""))
            melden(denker.nicht_da(weg))
    except Exception as fehler:  # noqa: BLE001
        melden(f"Wer schreibt, ließ sich nicht feststellen: {fehler}")


def starten(
    ablage_pfad: Path | None = None,
    port: int = 8770,
    oeffnen: bool = True,
    melden=sagen,
) -> None:
    """Startet den Dienst und öffnet den Browser."""
    behandler = partial(Behandler)
    Behandler.ablage_pfad = ablage_pfad

    # Ausdrücklich 127.0.0.1 und nicht 0.0.0.0: Der Dienst hat keine
    # Anmeldung. Im WLAN eines Hotels wäre er sonst für alle offen.
    server = ThreadingHTTPServer(("127.0.0.1", port), behandler)
    adresse = f"http://127.0.0.1:{port}/"

    melden(f"Kalender läuft auf {adresse}")
    melden("Beenden mit Strg+C.")
    if oeffnen:
        webbrowser.open(adresse)

    # Nachsehen, ob der Denker antwortet - aber nebenher. Eine abgelaufene
    # Anmeldung soll beim Start auffallen und nicht erst mitten in einer
    # Wochenplanung; den Start dafür um Sekunden zu verzögern wäre aber der
    # falsche Handel, denn ohne Denker kann man den Kalender trotzdem lesen,
    # freigeben und senden.
    threading.Thread(target=_denker_beim_start, args=(melden,),
                     daemon=True).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        melden("\nKalender beendet.")
    finally:
        server.server_close()
