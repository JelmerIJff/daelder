# Beslissingen voor België

Fiscale en boekhoudkundige keuzes voor een Belgische administratie, met bron. Opgezocht op 24-12-2026. Ze gelden
naast de Nederlandse keuzes in [beslissingen.md](beslissingen.md) en vervangen die niet. De code staat in
`src/core/belgium`. De nummers zijn niet doorlopend: de andere volgen met het onderdeel waar ze bij horen.

> De site van de FOD Financiën vroeg tijdens het opzoeken om een captcha, dus de officiële toelichting is niet
> rechtstreeks gelezen. De keuzes steunen op de bronnen in de kolom "Bron" en op de officiële XSD-schema's van Intervat.
> De officiële pagina's om tegen te controleren:
> [btw-kalender](https://financien.belgium.be/nl/ondernemingen/btw/btw-kalender) en
> [toelichting bij de periodieke aangifte](https://financien.belgium.be/sites/default/files/downloads/165-625-richtlijnen-2019.pdf).

Bronnen (afkortingen):

- **KAL** btw-kalender en roosters: https://factuursimpel.be/tools/btw-kalender
- **BLG** nieuwe btw-ketting en termijnen (28-05-2026): blogitaa.be
- **TAR** tariefwijzigingen 2026: dovacc.be
- **ODOO** Belgische lokalisatie van Odoo 18 (`l10n_be`): btw-codes, roosters en MAR-rekeningen, https://github.com/odoo/odoo/tree/18.0/addons/l10n_be
- **XSD** schema van Intervat voor de periodieke aangifte: `NewTVA-in`, versie 0.7
- **KB1** koninklijk besluit nr. 1 (facturen), art. 5 en art. 20
- **PRA** tekst van KB nr. 1 art. 20 §3: practicali.be

## Vastgelegd voor België

| # | Beslissing | Bron |
|---|---|---|
| BE1 | Elke journaalregel met btw draagt het rooster van de aangifte als label. Aankopen krijgen het label `IN`; pas het rapport verdeelt dat over 81, 82 en 83. Zo blijft een rooster altijd herleidbaar tot de boekingen. | Keuze; roosters: ODOO, KAL |
| BE2 | Uitgaande handelingen: 00 (0% en bijzondere regeling), 01 (6%), 02 (12%), 03 (21%), 44 (EU-diensten), 45 (medecontractant), 46 (EU-goederen), 47 (uitvoer en buitenland). Aankopen gaan volgens de rekening: klasse 60 naar 81, klasse 2 naar 83, de rest naar 82. EU-goederen ook in 86, EU-diensten ook in 88, andere verleggingen ook in 87. Btw: 54, 55, 56, 57 verschuldigd; 59 aftrekbaar. XX en YY zijn de totalen, 71 is te betalen, 72 terug te krijgen. | ODOO, KAL |
| BE3 | Creditnota's staan niet negatief in het gewone rooster, maar in een eigen rooster. Verkoop: 48 (bij 44 en 46) of 49 (de rest), met de btw in 64. Aankoop: 85 of 84 (bij 86 en 88), met de teruggestorte btw in 63. Bij aankopen met verlegging vermindert de creditnota ook 86, 87 of 88, en staan de verlegde btw en haar aftrek allebei in 62. | ODOO |
| BE4 | Deels aftrekbare btw: code `I21A50` trekt de helft af (auto's); de andere helft is kost. `INAFTR` boekt inclusief btw, zonder aftrek (restaurant). Het percentage is data op de btw-code: een eigen verhouding voor beroepsgebruik voeg je als nieuwe code toe. | Btw-wetboek art. 45; ODOO |
| BE5 | Aangifte per kwartaal (standaard) of per maand. Kwartaal: uiterlijk de 25e van de maand erna, zonder verschuiving in het weekend. Maand: uiterlijk de 20e, een weekend of feestdag schuift door naar de volgende werkdag. Uitzondering: kwartaal 1 van 2026 op 27 april. De intracommunautaire opgave heeft dezelfde datum. Overstappen van maand naar kwartaal kan als de laatste maand van het kwartaal is afgesloten. | KAL, BLG |
| BE6 | De aangifte is exact tot op de cent, zonder afronding. Een rooster kan niet negatief zijn. Een nihilaangifte heeft rooster 71 met 0. | XSD |
| BE7 | Rechtsvormen: vennootschap (de standaard bij een Belgische administratie) en eenmanszaak. Vennootschap: het resultaat gaat bij de jaarafsluiting naar 140000, kapitaal en reserves blijven staan, en privéuitgaven lopen via 489100 Rekening-courant bestuurder. Eenmanszaak: resultaat en privé gaan naar 100000. De rechtsvorm staat vast na de eerste boeking. | Boekhoudkundige keuze |
| BE8 | Rekeningschema volgens het minimum algemeen rekeningstelsel (MAR), met zes cijfers. | KB van 21-10-2018; ODOO |
| BE9 | De clausule voor de medecontractant geldt sinds 1-1-2023 en staat als tekst op de btw-code. De andere factuureisen volgen met de facturen zelf. | KB1 art. 5 en 20; PRA (KB 26-10-2022, BS 10-11-2022) |
| BE15 | Tarieven 6%, 12% en 21% zijn data op de btw-code. Sinds 1-3-2026 vallen hotels en campings onder 12% en pesticiden onder 21%. De gebruiker kiest de code; de app kent het tarief per product niet. | TAR |
| BE24 | De Belgische rechtsvormen hebben een eigen profiel (`src/core/belgium/legal-form-profiles.ts`), naast de Nederlandse uit B106. Een vennootschap houdt kapitaal en reserves bij de jaarafsluiting. Haar rekening-courant bestuurder (489100) heeft de rol `shareholder_current_account`. De Nederlandse regels voor de bv gelden er niet: resultaatbestemming, termijnen bij de KVK en de grens voor excessief lenen. | Keuze; BE7 |
| BE27 | Btw op auto's met gemengd gebruik. Er zijn drie methodes: 1 rittenadministratie, 2 een formule met de afstand tussen woning en werk, 3 een forfait van 35%. Het forfait geldt voor alle auto's met gemengd gebruik samen, minstens vier kalenderjaren, en alleen bij meer dan 10% beroepsgebruik. De aftrek is nooit hoger dan 50%. De code `I21A35` splitst de btw op de cent: 35% naar rooster 59, de rest is kost. `I21A50` is de standaard op 241000 en 614100. Een andere verhouding (methode 1 of 2) voeg je als eigen btw-code toe (BE4). | Btw-wetboek art. 45 §2; [Baker Tilly](https://bakertilly.be/nl/news/aftrek-btw-van-gemengd-gebruikte-bedrijfsmiddelen/); [KPMG](https://home.kpmg/be/en/home/insights/2021/03/ixt-vat-deductibility-for-mixed-use-cars.html) |

## Open vragen voor België

| # | Vraag | Gevolg tot het is opgelost |
|---|---|---|
| OE1 | Hoort onderaanneming op 602000 in rooster 81 of 82? | De app zet klasse 60 volledig in 81. |
| OE2 | Horen verkopen die vrijgesteld zijn onder artikel 44 in rooster 00 of nergens? | Ze komen in geen rooster. |
| OE3 | Btw op diensten van buiten de EU: rooster 56 of 57? | 56, met de grondslag in 87. 57 is alleen voor invoer met vergunning ET 14.000. |
| OE7 | Gebroken of verlengd boekjaar. | Alleen het kalenderjaar. |
| OE10 | Een memoriaalcorrectie houdt het oorspronkelijke rooster en kan het negatief maken. | Een negatief rooster wordt gemeld, niet verrekend (BE6). |
| OE11 | De forfaitaire aftrek van 50% voor auto's hangt af van de gekozen methode. | `I21A50` is een standaard, geen advies. De lichte vracht heeft eigen percentages; het schema kent geen verschil tussen een personenwagen en een bestelwagen. |
