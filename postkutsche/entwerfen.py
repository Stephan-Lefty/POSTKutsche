"""Vom Blogbeitrag zum Entwurf im Kalender.

Der Weg, der die Teile verbindet: Quelle abrufen, neue Inhalte merken, Claude
schreiben lassen, Beitrag mit Termin anlegen, Fassungen ablegen.

**Der erste Abruf ist stumm.** Eine Seitenkarte kann mehrere tausend Adressen
enthalten, ein Blog hunderte Beiträge - die alle als »neu« zu melden wäre kein
Kalender mehr, sondern eine Lawine. Beim ersten Mal wird deshalb nur gemerkt,
was da ist; Entwürfe entstehen erst ab dem zweiten Abruf, für das, was seither
dazugekommen ist. Wer das übergehen will, nimmt `--auch-bekannte`.
"""

from __future__ import annotations

from typing import Any

from . import ablage as ablage_modul
from . import bilder, denker, sendezeiten, zeiten
from .quellen import seitenkarte, wordpress


class EntwurfFehler(Exception):
    """Etwas hat gefehlt. Die Meldung ist für Menschen gedacht."""


def inhalte_holen(projekt, anzahl: int = 10) -> list[dict[str, Any]]:
    """Ruft die Quelle des Projekts ab."""
    e = projekt.einstellungen
    if projekt.art == "wordpress":
        adresse = e.get("rest") or f"{projekt.adresse.rstrip('/')}/wp-json/wp/v2"
        return list(wordpress.beitraege(adresse, anzahl, e.get("ausschliessen")))

    if projekt.art == "seitenkarte":
        karte = e.get("seitenkarte") or f"{projekt.adresse.rstrip('/')}/sitemap.xml"
        adressen = seitenkarte.produktadressen(karte, e.get("produktmuster"))
        # Nur die ersten paar auslesen: Jede Seite ist ein eigener Abruf, und
        # für einen Entwurf braucht es nicht die ganze Karte.
        return [seitenkarte.seite(a) for a in adressen[:anzahl]]

    if projekt.art == "shopware":
        raise EntwurfFehler(
            f"Für {projekt.name} fehlt noch die Shopware-Anbindung. "
            "Sie braucht den Zugangsschlüssel des Verkaufskanals. "
            "Ohne Schlüssel geht es über die Seitenkarte: Art auf "
            "»seitenkarte« stellen."
        )

    raise EntwurfFehler(f"Unbekannte Projektart: {projekt.art!r}")


def entwerfen(
    ablage,
    kennung: str,
    netzwerke: list[str],
    anzahl: int = 1,
    auch_bekannte: bool = False,
    melden=print,
) -> list[int]:
    """Legt Entwürfe an. Gibt die Nummern der neuen Beiträge zurück."""
    projekt = ablage.projekt(kennung)
    if projekt is None:
        raise EntwurfFehler(f"Kein Projekt mit der Kennung »{kennung}«.")
    if not projekt.aktiv:
        raise EntwurfFehler(
            f"»{kennung}« ist pausiert. Erst starten: postkutsche projekt starten {kennung}"
        )
    weg, _ = denker.waehlen(projekt)
    if not denker.verfuegbar(projekt=projekt):
        raise EntwurfFehler(denker.nicht_da(weg))

    erster_abruf = projekt.zuletzt_geholt is None
    melden(f"Rufe {projekt.name} ab …")
    gefunden = inhalte_holen(projekt, max(anzahl * 5, 10))

    neue: list[tuple[int, dict[str, Any]]] = []
    for inhalt in gefunden:
        nummer, ist_neu = ablage.inhalt_merken(
            projekt.id, inhalt["fremd_id"], inhalt["titel"], inhalt["adresse"],
            inhalt.get("text", ""), inhalt.get("bild_adresse"),
            inhalt.get("veroeffentlicht"),
        )
        if ist_neu or auch_bekannte:
            neue.append((nummer, inhalt))
    ablage.geholt_vermerken(projekt.id)

    melden(f"{len(gefunden)} gefunden, davon {len(neue)} neu.")

    if erster_abruf and not auch_bekannte:
        melden(
            "\nErster Abruf – es wird nur gemerkt, was da ist. Entwürfe "
            "entstehen ab dem nächsten Mal für das, was dazukommt.\n"
            "Trotzdem jetzt entwerfen: --auch-bekannte anhängen."
        )
        return []

    if not neue:
        melden("Nichts Neues. Kein Entwurf angelegt.")
        return []

    zielgruppe = sendezeiten.zielgruppe_von(projekt)
    angelegt: list[int] = []

    for nummer, inhalt in neue[:anzahl]:
        melden(f"\n» {inhalt['titel'][:70]}")
        melden("  Claude schreibt …")
        # Was der Betreiber auf frühere Rückfragen geantwortet hat, geht mit.
        # Sonst wird bei jedem Produkt derselben Art dasselbe neu gefragt.
        wissen = [dict(z) for z in ablage.wissen(projekt.id,
                                                 str(inhalt.get("adresse") or ""))]
        art = denker.BLOG if projekt.art == "wordpress" else denker.PRODUKT
        fassungen = denker.schreiben(inhalt, netzwerke, projekt.name,
                                     wissen=wissen, art=art,
                                     projektdaten=projekt)

        # Der Termin richtet sich nach dem ersten Netzwerk; die übrigen
        # Fassungen gehen zur selben Zeit raus. Ein Beitrag ist ein Kärtchen.
        termin, grund = sendezeiten.vorschlagen(netzwerke[0], zielgruppe, anzahl=1)[0]
        beitrag = ablage.beitrag_anlegen(projekt.id, termin, inhalt_id=nummer)
        angelegt.append(beitrag)

        # Das Bild einmal je Beitrag holen und zuschneiden, nicht je Netzwerk.
        bild = None
        if inhalt.get("bild_adresse"):
            try:
                bild = str(bilder.beschaffen(inhalt["bild_adresse"]))
            except bilder.BildFehler as fehler:
                melden(f"  Bild: {fehler}")

        for netz in netzwerke:
            f = fassungen[netz]
            nummer_f = ablage.fassung_setzen(
                beitrag, netz, f["text"], f["schlagworte"],
                bild,
                # Die Rückfrage muss mit. Ohne sie wird sie zwar auf der
                # Kommandozeile gemeldet, verschwindet aber - und der Beitrag
                # ließe sich freigeben, obwohl eine Frage offen ist. Genau das
                # sollte die Rückfrage verhindern.
                rueckfrage=f.get("rueckfrage"),
            )
            # Die Bildbeschreibung kommt aus der Quelle, nicht vom Modell:
            # Was auf dem Bild zu sehen ist, weiß die Mediathek, und wer es
            # erfinden lässt, bekommt eine Beschreibung, die zum Text passt
            # statt zum Bild. Fehlt sie dort, bleibt das Feld leer und die
            # Oberfläche fragt danach.
            if bild and inhalt.get("bild_text"):
                ablage.db.execute(
                    "UPDATE fassungen SET bild_text = ? WHERE id = ?",
                    (inhalt["bild_text"], nummer_f))
                ablage.db.commit()
            zeichen = len(f["text"])
            hinweis = f"  ? {f['rueckfrage']}" if f["rueckfrage"] else ""
            melden(f"  {netz:<10} {zeichen:>4} Zeichen{hinweis}")

        melden(f"  Termin: {zeiten.lesbar(termin)} – {grund[:60]}")
        offen = ablage.rueckfragen(beitrag)
        if offen:
            melden(f"  {len(offen)} Rückfrage(n) offen – nicht freigebbar.")

    return angelegt
