# Frugalbird lokaal draaien

Frugalbird draait op je eigen computer in Docker (Docker Desktop, OrbStack of Docker Engine), apart van de
ontwikkelomgeving. Er is geen server op internet: de app luistert alleen op `127.0.0.1`.

| Wat | Waar |
|---|---|
| App | http://localhost:3100 (poort instelbaar) |
| Compose-project | `frugalbird-prod` in [docker-compose.prod.yml](../docker-compose.prod.yml): `db`, `app`, `backup` |
| Database | Postgres 18 in volume `frugalbird-prod_pgdata` (niet bereikbaar van buiten Docker) |
| Documenten | volume `frugalbird-prod_storage` (`/data/storage` in de container) |
| Backups | map `./backups` in de repo, of `FRUGALBIRD_BACKUP_DIR` |

De ontwikkelomgeving (`docker compose up -d`, Postgres op 5433, `pnpm dev` op 3000) staat
hier los van: andere volumes, andere wachtwoorden en een andere poort.

`pnpm prod <args>` is een afkorting voor
`docker compose -f docker-compose.prod.yml --env-file .env.prod <args>`.

## Eerste keer

```bash
scripts/init-prod-env.sh
```

Dit schrijft `.env.prod` met willekeurige wachtwoorden voor de vijf databaserollen en een
`BETTER_AUTH_SECRET`. Een andere poort: `scripts/init-prod-env.sh 3200`. Vul eventueel
`ANTHROPIC_API_KEY` in voor het uitlezen van bonnen. `.env.prod` staat in `.gitignore`.

```bash
pnpm prod up -d --build
```

Bij elke start maakt de app eerst de rollen en de database aan (als die er nog niet zijn) en
draait dan de migraties onder de owner-rol. Daarna start de server. `pnpm prod ps` toont
`healthy` zodra `/api/health` antwoordt.

### Eerste gebruiker en administratie

```bash
pnpm prod exec app frugalbird create-user --email jij@example.nl --name "Jouw Naam" --administration "Bedrijfsnaam"
```

Open de link die het script geeft (24 uur geldig, eenmalig) en registreer een passkey. De
passkey hoort bij `localhost`, dus inloggen gaat in een browser op dezelfde computer.

## Bijwerken

```bash
git pull
pnpm prod up -d --build
```

Nieuwe migraties draaien bij het starten van de app.

## Stoppen en logs

```bash
pnpm prod logs -f app
pnpm prod stop
```

Gebruik nooit `pnpm prod down -v`: `-v` verwijdert de database- en documentvolumes.

## Databaserollen

| Rol | Gebruikt door | In de serveromgeving |
|---|---|---|
| `postgres` (superuser) | aanmaken van rollen en database bij de start | nee |
| `frugalbird_owner` | migraties, `create-user`, `restore`, `reopen` | nee |
| `frugalbird_app` | de app (RLS, geen BYPASSRLS, geen eigenaar) | ja |
| `frugalbird_auth` | Better Auth, alleen schema `auth` | ja |
| `frugalbird_backup` | `pg_dump` (alleen lezen, BYPASSRLS) | nee |

Het startscript haalt de superuser-, owner- en backup-URL uit de omgeving voordat de server
start. De server weigert te starten als de app-rol superuser is, BYPASSRLS heeft of eigenaar
is van een tabel.

## Environment-variabelen (`.env.prod`)

| Variabele | Betekenis |
|---|---|
| `FRUGALBIRD_PORT` | poort op localhost (standaard 3100) |
| `APP_URL` | `http://localhost:<poort>`; moet bij de poort passen (passkeys, OAuth) |
| `POSTGRES_PASSWORD` | wachtwoord van de superuser in de `db`-container |
| `DATABASE_SUPERUSER_URL`, `DATABASE_OWNER_URL`, `DATABASE_APP_URL`, `DATABASE_AUTH_URL`, `DATABASE_BACKUP_URL` | de vijf rollen; host `db` |
| `BETTER_AUTH_SECRET` | sessies en tokens; wijzigen logt iedereen uit |
| `BACKUP_EVERY_HOURS` | interval van de backupservice (standaard 24) |
| `BACKUP_KEEP` | aantal backups dat blijft staan (standaard 30) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | bon-extractie (optioneel) |
| `FRUGALBIRD_BACKUP_DIR` | backupmap op de computer (standaard `./backups`) |
| `FRUGALBIRD_ENV_FILE` | ander env-bestand voor de containers (standaard `.env.prod`) |

In het image zijn al gezet: `STORAGE_DRIVER=local`, `STORAGE_DIR=/data/storage`,
`BACKUP_DIR=/backups`, `PORT=3000` en `INTERNAL_APP_URL=http://127.0.0.1:3000` (het adres waarop de
app zichzelf bereikt voor de tokencontrole van MCP; `APP_URL` werkt binnen de container niet).

## Backups

De service `backup` maakt een backup bij de start en daarna elke `BACKUP_EVERY_HOURS` uur. Hij
houdt de nieuwste `BACKUP_KEEP` backups. Een backup is een map
`frugalbird-<datum>T<tijd>Z` met:

- `database.dump`: `pg_dump --format=custom` onder de backup-rol;
- `documents/adm/...`: alle documenten uit de opslag, gecontroleerd op sha256;
- `manifest.json`: datum en sha256 van de dump en van elk document.

Dump en documentenlijst komen uit één snapshot. Een backup die halverwege stopt, krijgt nooit
zijn definitieve naam. Zet `FRUGALBIRD_BACKUP_DIR` op een map die je systeembackup of een
cloudschijf meeneemt, zodat de backups niet alleen op dezelfde schijf staan.

Een backup met de hand:

```bash
pnpm prod exec backup frugalbird backup
```

### Een backup controleren zonder de echte database te raken

```bash
pnpm prod exec app frugalbird restore --from /backups/frugalbird-2026-11-18T22-51-04Z --database frugalbird_restore_check --storage-dir /tmp/restore-check
```

```bash
pnpm prod exec db dropdb -U postgres frugalbird_restore_check
```

### Terugzetten na verlies van de database

Restore werkt alleen in een lege database en weigert anders. Pas dit alleen toe als de
database echt weg is. Zet eerst een kopie van de backupmap apart.

```bash
pnpm prod stop app backup
```

Als het volume `frugalbird-prod_pgdata` nog een kapotte database bevat, moet dat eerst weg
(`docker volume rm frugalbird-prod_pgdata`, alleen na een gecontroleerde backup). Daarna:

```bash
pnpm prod up -d db
```

```bash
pnpm prod run --rm app restore --from /backups/<naam>
```

```bash
pnpm prod up -d
```

`restore` maakt de rollen en de database aan, laadt de dump als owner (de rechten van de andere
rollen komen uit de dump), controleert elk bestand op sha256 en zet de documenten terug.

## Een afgesloten periode heropenen

Alleen als een correctie niet in een open periode kan, bijvoorbeeld een vergeten bankbestand van een
afgesloten jaar. Een geïmporteerd jaar en een kwartaal waarvan de aangifte is ingediend, blijven dicht.
De regels staan in [beslissingen.md](beslissingen.md) (B65-B68).

Kijk eerst wat er zou gebeuren. Dit wijzigt niets. Laat je `--administration` weg, dan toont het script de
id's van je administraties.

```bash
pnpm prod exec app frugalbird reopen --administration <id> --year 2026 --email jij@example.nl --reason "Bankbestand december vergeten"
```

Maak een backup (die mag hooguit een uur oud zijn) en voer dezelfde opdracht uit met `--confirm`.

```bash
pnpm prod exec backup frugalbird backup
```

```bash
pnpm prod exec app frugalbird reopen --administration <id> --year 2026 --email jij@example.nl --reason "Bankbestand december vergeten" --confirm
```

Voor een btw-kwartaal: `--quarter 2027-Q1` in plaats van `--year`, met `--not-filed` als bevestiging dat de
aangifte niet is ingediend. Boek daarna de correctie en sluit de periode opnieuw af onder Rapporten, Periodes.

## MCP-server

Het endpoint is `http://localhost:3100/mcp` (OAuth via Better Auth). Claude Code op dezelfde computer
kan het direct gebruiken:

```bash
claude mcp add --transport http frugalbird http://localhost:3100/mcp
```

Connectors in claude.ai en de Claude-apps worden vanaf de servers van Anthropic aangeroepen en
kunnen `localhost` niet bereiken. Daarvoor is een publiek HTTPS-adres nodig, en dat valt buiten
deze lokale opzet.

## Image

[Dockerfile](../Dockerfile): Next.js `output: 'standalone'`, Chromium (headless shell) voor de
pdf's, de Postgres 18-client voor `pg_dump` en `pg_restore`, en de gebundelde scripts in
`/app/ops`. Commando's in de container: `frugalbird serve | migrate | create-user | backup | restore | reopen`.
`fixtures/`, `tests/` en `.env*` gaan niet mee in de build-context (`.dockerignore`).
