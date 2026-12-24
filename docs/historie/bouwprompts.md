# Bouwprompts per fase (historie)

Daelder, toen nog Frugalbird, is gebouwd met Claude Code, een sessie per fase uit [PLAN.md](../../PLAN.md). Dit zijn de prompts zoals ze
vooraf zijn geschreven, bewaard als documentatie. Je hebt ze niet nodig om de app te draaien of eraan mee te werken;
zie daarvoor de [README](../../README.md) en [CONTRIBUTING.md](../../CONTRIBUTING.md).

Elke fase is een eigen Claude Code-sessie. Kopieer de prompt of goal van de fase.
Goals draai je in auto mode; /goal vereist Claude Code v2.1.139 of nieuwer.

## 0. Voorbereiden (jij)
1. `git init` in een lege map
2. Vul fixtures/ volgens fixtures/LEESMIJ.md (ING-export, bonnen, facturen, Moneybird-export).
3. `claude --version` en zo nodig updaten.

## 1. Spec en plan (model: Fable, plan mode, geen goal)
Start `claude`, kies met /model Fable, zet plan mode aan en plak:

    Lees SPEC.md en CLAUDE.md. Bekijk de bestanden in fixtures/ om te zien welke
    bankformaten en bonnen ik echt heb. Zoek de actuele documentatie op van Next.js,
    Drizzle, Better Auth (MCP-plugin) en de MCP TypeScript SDK, en controleer de
    btw-rubrieken en factuureisen op belastingdienst.nl. Stel me daarna alle vragen
    waarvan het antwoord het datamodel of de scope verandert, in een keer. Schrijf dan
    PLAN.md: het datamodel (tabellen, constraints, RLS-policies), het standaard
    grootboekschema, de btw-codes met hun rubriek-mapping, de MCP-tools per fase, en de
    fases 2 t/m 7 met per fase de op te leveren onderdelen en de tests die bewijzen dat
    het af is. Bouw nog niets.

Lees PLAN.md, stuur bij, en commit: `git add -A && git commit -m "Spec and plan"`.

## 2. Fundament (model: Opus)

    /goal Fase 2 uit PLAN.md is af: project draait met docker compose, migraties lopen op een lege database, de seed laadt het grootboekschema en de btw-codes, het MCP-endpoint beantwoordt tools/list en een read-tool in een test met de MCP-client en weigert een aanroep zonder geldig token, een test met twee administraties bewijst dat A via service en MCP niets van B kan lezen of wijzigen, de boekhoudkern in src/core heeft tabelgedreven tests voor elke btw-code, afronding en gebalanceerde journaalposten, en de boekhoud-reviewer heeft geen open bevindingen meer. Bewijs: de output van pnpm typecheck, pnpm lint en pnpm test toont exit 0 in dit gesprek en fase 2 is afgevinkt in PLAN.md. Wijzig SPEC.md niet. Of stop na 40 beurten en vat samen wat nog open staat.

## 3. Verkoop (model: Opus, UI via ui-builder)

    /goal Fase 3 uit PLAN.md is af: contacten, producten en verkoopfacturen werken in de UI en via de MCP-tools uit PLAN.md, een factuur krijgt pas bij definitief maken een doorlopend nummer per administratie en is daarna onveranderlijk, pdf-generatie werkt, een creditfactuur boekt de omgekeerde journaalpost, en een Playwright-test loopt van concept tot definitieve factuur met kloppende journaalpost. Bewijs: pnpm typecheck, pnpm lint, pnpm test en pnpm test:e2e tonen exit 0 in dit gesprek en fase 3 is afgevinkt in PLAN.md. Geen bestaande tests aangepast of verwijderd. Of stop na 50 beurten en vat samen wat nog open staat.

## 4. Inkoop (model: Opus, UI via ui-builder)

    /goal Fase 4 uit PLAN.md is af: bonnen en inkoopfacturen uploaden werkt in de UI en via MCP, de extractie via de Claude API levert voor de bestanden in fixtures/bonnen een voorstel volgens het Zod-schema, niets wordt geboekt zonder bevestiging, de categorie per leverancier wordt onthouden, en een Playwright-test loopt van upload tot geboekte journaalpost met een gemockte extractie. Bewijs: pnpm typecheck, pnpm lint, pnpm test en pnpm test:e2e tonen exit 0 in dit gesprek en fase 4 is afgevinkt in PLAN.md. Geen bestanden uit fixtures/ gecommit. Of stop na 50 beurten en vat samen wat nog open staat.

## 5. Bank (model: Opus)

    /goal Fase 5 uit PLAN.md is af: de CAMT.053-parser en de ING-CSV-parser verwerken elk bestand in tests/fixtures correct, hetzelfde bestand twee keer importeren levert nul nieuwe transacties op, match-suggesties en boekingsregels hebben tests, de MCP-tools voor importeren en boeken bestaan met isolatietests, de verwerk-flow werkt in een Playwright-test van import tot geboekte journaalpost, en de boekhoud-reviewer heeft geen open bevindingen meer. Bewijs: pnpm typecheck, pnpm lint, pnpm test en pnpm test:e2e tonen exit 0 in dit gesprek en fase 5 is afgevinkt in PLAN.md. Geen bestaande tests uit eerdere fases aangepast of verwijderd. Of stop na 50 beurten en vat samen wat nog open staat.

## 6. Rapporten (model: Opus)

    /goal Fase 6 uit PLAN.md is af: btw-overzicht per rubriek, winst-en-verliesrekening en balans geven op de vaste testadministratie exact de verwachte bedragen uit tests/fixtures/verwacht, de balans is in evenwicht, een afgesloten periode weigert nieuwe boekingen (database-constraint, met test), de export levert CSV en zip per administratie, de rapporten zijn ook via MCP op te vragen, en de boekhoud-reviewer heeft geen open bevindingen meer. Bewijs: pnpm typecheck, pnpm lint, pnpm test en pnpm test:e2e tonen exit 0 in dit gesprek en fase 6 is afgevinkt in PLAN.md. Of stop na 50 beurten en vat samen wat nog open staat.

## 7. Deploy (model: Sonnet)

    /goal Fase 7 uit PLAN.md is af: er is een Dockerfile die de app bouwt en start, een backup-script dat de database en documenten naar S3-compatibele opslag schrijft, een restore-script, en een test die een backup terugzet in een lege database en bewijst dat btw-overzicht en balans identiek zijn aan voor de backup. docs/deploy.md beschrijft de stappen en environment-variabelen voor Coolify. Bewijs: docker build slaagt en pnpm test toont exit 0 in dit gesprek, fase 7 is afgevinkt in PLAN.md. Deploy zelf niets. Of stop na 30 beurten en vat samen wat nog open staat.

Daarna zelf deployen via Coolify en de MCP-server als connector toevoegen in Claude.

## 8. Schaduwdraaien (jij)
Een kwartaal naast Moneybird draaien en de btw-cijfers per rubriek vergelijken.
Pas opzeggen als ze gelijk zijn, en eerst de volledige Moneybird-export bewaren.

## Na elke fase
- Commit.
- Lees de testgevallen van de btw-berekening en de isolatietests, niet alle code.
