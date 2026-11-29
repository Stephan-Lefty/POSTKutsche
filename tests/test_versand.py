"""Der Versand – wer gesendet wird und wer nicht.

Kein Netzzugriff: Mastodon wird vorgetäuscht. Die wichtigsten Prüfungen sind
die *negativen* – was **nicht** rausgehen darf. Ein Beitrag, der einen Tag zu
spät erscheint, ist ein Ärgernis; einer, der ungewollt erscheint, steht
öffentlich.
"""

from __future__ import annotations

import unittest
from datetime import timedelta
from unittest import mock

from postkutsche import versand, zeiten
from postkutsche.ablage import (
    BEITRAG_ENTWURF,
    BEITRAG_ERLEDIGT,
    BEITRAG_FREIGEGEBEN,
    FASSUNG_GESCHEITERT,
    FASSUNG_GESENDET,
    PROJEKT_PAUSIERT,
    VERSAND_HAND,
    Ablage,
)

KONTEN = {"mastodon": {"kennung": "probe", "instanz": "https://m.example"}}
FRUEHER = "2026-06-01T10:00:00Z"
SPAETER = "2099-01-01T10:00:00Z"


class Basis(unittest.TestCase):
    def setUp(self):
        self.ablage = Ablage(":memory:")
        self.addCleanup(self.ablage.schliessen)
        self.projekt = self.ablage.projekt_anlegen(
            "blog", "Blog", "https://blog.example", "wordpress"
        )

    def _beitrag(self, zustand=BEITRAG_FREIGEGEBEN, geplant=FRUEHER,
                 versandart="schnittstelle", netz="mastodon"):
        nummer = self.ablage.beitrag_anlegen(self.projekt.id, geplant, zustand=zustand)
        self.ablage.fassung_setzen(nummer, netz, "Ein Text.", "technik",
                                   versandart=versandart)
        if zustand == BEITRAG_FREIGEGEBEN:
            self.ablage.beitrag_zustand(nummer, BEITRAG_FREIGEGEBEN)
        return nummer

    def _senden(self, **kwargs):
        antwort = {"id": "1", "url": "https://m.example/@x/1"}
        with mock.patch("postkutsche.zugaenge.holen", return_value="geheim"), \
             mock.patch("postkutsche.netzwerke.mastodon.senden",
                        return_value=antwort) as gesendet:
            ergebnis = versand.senden(self.ablage, KONTEN, melden=lambda *a: None,
                                      **kwargs)
        return ergebnis, gesendet


class WasNichtRausgeht(Basis):
    def test_entwuerfe_bleiben_liegen(self):
        self._beitrag(zustand=BEITRAG_ENTWURF)
        (gut, schlecht), gesendet = self._senden()
        self.assertEqual((gut, schlecht), (0, 0))
        gesendet.assert_not_called()

    def test_pausiertes_projekt_sendet_nicht(self):
        self._beitrag()
        self.ablage.projekt_zustand("blog", PROJEKT_PAUSIERT)
        (gut, _), gesendet = self._senden()
        self.assertEqual(gut, 0)
        gesendet.assert_not_called()

    def test_zukunft_bleibt_liegen(self):
        self._beitrag(geplant=SPAETER)
        (gut, _), gesendet = self._senden()
        self.assertEqual(gut, 0)
        gesendet.assert_not_called()

    def test_handbetrieb_geht_nicht_von_selbst(self):
        # Facebook und Instagram werden von Hand eingestellt. Der Zeitplan
        # darf sie nicht anfassen.
        self._beitrag(versandart=VERSAND_HAND)
        (gut, _), gesendet = self._senden()
        self.assertEqual(gut, 0)
        gesendet.assert_not_called()

    def test_schon_gesendetes_nicht_noch_einmal(self):
        nummer = self._beitrag()
        fassung = self.ablage.fassungen(nummer)[0]
        self.ablage.fassung_vermerken(int(fassung["id"]), FASSUNG_GESENDET)
        (gut, _), gesendet = self._senden()
        self.assertEqual(gut, 0)
        gesendet.assert_not_called()

    def test_probelauf_sendet_nichts(self):
        self._beitrag()
        (gut, _), gesendet = self._senden(probelauf=True)
        self.assertEqual(gut, 1)
        gesendet.assert_not_called()


class WasRausgeht(Basis):
    def test_freigegebenes_geht_raus(self):
        nummer = self._beitrag()
        (gut, schlecht), gesendet = self._senden()
        self.assertEqual((gut, schlecht), (1, 0))
        gesendet.assert_called_once()
        fassung = self.ablage.fassungen(nummer)[0]
        self.assertEqual(fassung["zustand"], FASSUNG_GESENDET)
        self.assertEqual(fassung["fremd_adresse"], "https://m.example/@x/1")

    def test_schlagworte_kommen_an_den_text(self):
        self._beitrag()
        _, gesendet = self._senden()
        text = gesendet.call_args[1]["text"]
        self.assertIn("Ein Text.", text)
        self.assertIn("#technik", text)

    def test_idempotenzschluessel_haengt_an_der_fassung(self):
        # Bricht die Verbindung nach dem Anlegen ab, darf der zweite Versuch
        # keinen zweiten Beitrag erzeugen.
        nummer = self._beitrag()
        fassung = int(self.ablage.fassungen(nummer)[0]["id"])
        _, gesendet = self._senden()
        self.assertIn(str(fassung), gesendet.call_args[1]["schluessel"])

    def test_beitrag_gilt_danach_als_erledigt(self):
        nummer = self._beitrag()
        self._senden()
        self.assertEqual(self.ablage.beitrag(nummer)["zustand"], BEITRAG_ERLEDIGT)


class Bildbeschreibung(Basis):
    """Was auf dem Bild zu sehen ist, muss mitgehen.

    Bis zum 2026-11-29 holte `_eine_fassung` die Beschreibung aus den
    Kontodaten – ein Feld, das es dort nie gab. Jeder Beitrag ging ohne
    sie raus, und niemand merkte es: Der Versand gelang ja.
    """

    def _mit_bild(self, beschreibung):
        nummer = self._beitrag()
        fassung = int(self.ablage.fassungen(nummer)[0]["id"])
        self.ablage.fassung_bearbeiten(
            fassung, "Ein Text.", bild_text=beschreibung)
        return nummer

    def test_beschreibung_geht_mit(self):
        self._mit_bild("Zwei Wanderer vor verschneiten Gipfeln")
        _, gesendet = self._senden()
        self.assertEqual(gesendet.call_args[1]["bildbeschreibung"],
                         "Zwei Wanderer vor verschneiten Gipfeln")

    def test_ohne_beschreibung_bleibt_sie_leer(self):
        # Kein Fehler: Alte Fassungen haben keine, sie sollen trotzdem raus.
        self._beitrag()
        _, gesendet = self._senden()
        self.assertEqual(gesendet.call_args[1]["bildbeschreibung"], "")

    def test_kommt_aus_der_fassung_nicht_aus_dem_konto(self):
        # Der alte Fehler in Reinform: Stünde im Konto etwas, dürfte es
        # trotzdem nicht gewinnen – zwei Fassungen zeigen zwei Bilder.
        self._mit_bild("Aus der Fassung")
        antwort = {"id": "1", "url": "https://m.example/@x/1"}
        konten = {"mastodon": {"kennung": "probe",
                               "instanz": "https://m.example",
                               "bildbeschreibung": "Aus dem Konto"}}
        with mock.patch("postkutsche.zugaenge.holen", return_value="geheim"), \
             mock.patch("postkutsche.netzwerke.mastodon.senden",
                        return_value=antwort) as gesendet:
            versand.senden(self.ablage, konten, melden=lambda *a: None)
        self.assertEqual(gesendet.call_args[1]["bildbeschreibung"],
                         "Aus der Fassung")


class WarteschlangeAbarbeiten(Basis):
    """Lief der Rechner tagelang nicht, geht nicht alles auf einmal raus.

    Sieben aufgelaufene Beiträge in derselben Minute sehen auf Mastodon
    nach einem Schwall aus, und wer das Konto liest, scrollt an allem
    vorbei. Zwischen zweien liegt deshalb ein Mindestabstand; die
    Warteschlange wird nach und nach abgearbeitet.
    """

    def _stapel(self, wie_viele=3):
        for i in range(wie_viele):
            nummer = self.ablage.beitrag_anlegen(
                self.projekt.id, f"2026-06-0{i + 1}T10:00:00Z",
                zustand=BEITRAG_FREIGEGEBEN)
            self.ablage.fassung_setzen(nummer, "mastodon", f"Text {i}.", "x")
            self.ablage.beitrag_zustand(nummer, BEITRAG_FREIGEGEBEN)

    def test_nur_einer_je_lauf(self):
        self._stapel(3)
        (gut, schlecht), gesendet = self._senden()
        self.assertEqual((gut, schlecht), (1, 0))
        self.assertEqual(gesendet.call_count, 1)

    def test_die_uebrigen_bleiben_offen(self):
        # Nicht gescheitert, nur noch nicht dran - sie müssen beim nächsten
        # Lauf wieder auftauchen.
        self._stapel(3)
        self._senden()
        offen = [e for e in versand.faellige(self.ablage)]
        self.assertEqual(len(offen), 2)

    def test_nach_dem_abstand_geht_der_naechste(self):
        self._stapel(2)
        self._senden()
        # Den Sendezeitpunkt zurückdatieren, statt eine halbe Stunde zu
        # warten. Andersherum - die Uhr vorstellen - geht nicht: Der
        # Zeitstempel in der Ablage kommt aus der echten Uhr und läge dann
        # in der Zukunft.
        lange_her = (zeiten.lesen(zeiten.jetzt_utc())
                     - timedelta(seconds=versand.ABSTAND + 60))
        self.ablage.db.execute(
            "UPDATE fassungen SET gesendet = ? WHERE gesendet IS NOT NULL",
            (lange_her.strftime("%Y-%m-%dT%H:%M:%SZ"),))
        self.ablage.db.commit()

        (gut, _), _ = self._senden()
        self.assertEqual(gut, 1)

    def test_kurz_davor_wird_noch_gewartet(self):
        # Die Gegenprobe: 29 Minuten reichen nicht.
        self._stapel(2)
        self._senden()
        fast = (zeiten.lesen(zeiten.jetzt_utc())
                - timedelta(seconds=versand.ABSTAND - 60))
        self.ablage.db.execute(
            "UPDATE fassungen SET gesendet = ? WHERE gesendet IS NOT NULL",
            (fast.strftime("%Y-%m-%dT%H:%M:%SZ"),))
        self.ablage.db.commit()

        (gut, schlecht), _ = self._senden()
        self.assertEqual((gut, schlecht), (0, 0))

    def test_der_normalbetrieb_wird_nicht_gebremst(self):
        # Ein einzelner fälliger Beitrag geht sofort raus, auch wenn
        # gestern schon einer ging. Gedrosselt wird nur das Nachholen.
        self._beitrag()
        (gut, schlecht), _ = self._senden()
        self.assertEqual((gut, schlecht), (1, 0))

    def test_andere_netzwerke_bremsen_sich_nicht(self):
        # Der Abstand gilt je Netzwerk: Mastodon und LinkedIn haben eigene
        # Zeitleisten und eigene Konten.
        self.ablage.fassung_vermerken(
            self.ablage.fassung_setzen(
                self.ablage.beitrag_anlegen(self.projekt.id, FRUEHER),
                "linkedin", "Anderswo.", "x"),
            FASSUNG_GESENDET)
        self._beitrag()
        (gut, _), _ = self._senden()
        self.assertEqual(gut, 1)


class WennEsSchiefgeht(Basis):
    def test_fehler_wird_vermerkt_statt_verschluckt(self):
        nummer = self._beitrag()
        with mock.patch("postkutsche.zugaenge.holen", return_value="geheim"), \
             mock.patch("postkutsche.netzwerke.mastodon.senden",
                        side_effect=RuntimeError("Server sagt nein")):
            gut, schlecht = versand.senden(self.ablage, KONTEN, melden=lambda *a: None)
        self.assertEqual((gut, schlecht), (0, 1))
        fassung = self.ablage.fassungen(nummer)[0]
        self.assertEqual(fassung["zustand"], FASSUNG_GESCHEITERT)
        self.assertIn("Server sagt nein", fassung["fehler"])

    def test_gescheitertes_bleibt_sichtbar(self):
        # Ein Beitrag, bei dem etwas schiefging, darf nicht stillschweigend
        # als erledigt gelten - sonst sucht man ihn nie wieder.
        nummer = self._beitrag()
        with mock.patch("postkutsche.zugaenge.holen", return_value="geheim"), \
             mock.patch("postkutsche.netzwerke.mastodon.senden",
                        side_effect=RuntimeError("kaputt")):
            versand.senden(self.ablage, KONTEN, melden=lambda *a: None)
        self.assertNotEqual(self.ablage.beitrag(nummer)["zustand"], BEITRAG_ERLEDIGT)

    def test_ohne_konto_kommt_eine_anleitung(self):
        nummer = self._beitrag()
        gut, schlecht = versand.senden(self.ablage, {}, melden=lambda *a: None)
        self.assertEqual((gut, schlecht), (0, 1))
        self.assertIn("konto neu", self.ablage.fassungen(nummer)[0]["fehler"])

    def test_ungebautes_netzwerk_wird_benannt(self):
        self._beitrag(netz="linkedin")
        konten = {**KONTEN, "linkedin": {"kennung": "li"}}
        gut, schlecht = versand.senden(self.ablage, konten, melden=lambda *a: None)
        self.assertEqual(schlecht, 1)


class Faellige(Basis):
    def test_aelteste_zuerst(self):
        self._beitrag(geplant="2026-06-03T10:00:00Z")
        self._beitrag(geplant="2026-06-01T10:00:00Z")
        termine = [e["geplant"] for e in
                   versand.faillige_pruefen(versand.faellige(self.ablage))]
        self.assertEqual(termine, sorted(termine))

    def test_verspaetung_wird_erkannt(self):
        self.assertIsNotNone(versand._verspaetung("2020-01-01T00:00:00Z"))
        self.assertIsNone(versand._verspaetung("2099-01-01T00:00:00Z"))


if __name__ == "__main__":
    unittest.main()
