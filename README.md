# Frugalbird

Self-hosted double-entry bookkeeping for Dutch sole traders (*eenmanszaak*), with an MCP server so an AI
assistant can work in the same books.

> **Nederlands:** Frugalbird is een boekhoudapp voor een Nederlandse eenmanszaak met kwartaalaangifte btw. Je draait
> hem zelf, op je eigen computer. De app en de boekhoudkundige documentatie zijn in het Nederlands; deze README en de
> regels voor bijdragen zijn in het Engels. Beginnen: [docs/deploy.md](docs/deploy.md). Waarom iets zo geboekt wordt,
> met bron: [docs/beslissingen.md](docs/beslissingen.md).

## What it does

- **Sales**: contacts, products, invoices with gapless numbering per administration, credit notes, PDF.
- **Purchases**: upload a PDF or photo; a language model proposes supplier, date, amounts and VAT. You confirm.
- **Bank**: import CAMT.053 and ING CSV files. Importing the same file twice adds nothing. Matching suggestions and
  booking rules, always confirmed by you.
- **Reports**: VAT return per box (*rubriek*) with drill-down, profit and loss, balance sheet, trial balance, open items.
- **Closing**: VAT quarters and financial years are locked in the database, not only in the interface.
- **Moving in and out**: import a Moneybird audit file (XAF 3.2 or 4.0), export every table as CSV and all documents
  as a zip.
- **MCP server**: the same use cases as the interface, over OAuth, for Claude or another MCP client. Closing periods,
  making manual entries final and importing an audit file are deliberately left out.

Not supported: filing the VAT return, bank connections (PSD2), the small businesses scheme (KOR), quotes, recurring
invoices, payroll and other legal forms than the *eenmanszaak*. [SPEC.md](SPEC.md) has the full scope (Dutch).

## Status and disclaimer

Built for the author's own administration and used on one computer. It is not certified accounting software and gives no tax
advice. You remain responsible for your own books and VAT returns: compare the figures with your current software or
your accountant before you rely on them. The software comes without any warranty, see [LICENSE](LICENSE).

Frugalbird is not affiliated with or endorsed by Moneybird, ING or the Belastingdienst.

## Run it for your own books

You need Docker with Compose, and `pnpm` for the short commands.

```bash
scripts/init-prod-env.sh
pnpm prod up -d --build
pnpm prod exec app frugalbird create-user --email you@example.com --name "Your Name" --administration "Company"
```

Open the link that the last command prints and register a passkey. The app runs on http://localhost:3100 and listens on
`127.0.0.1` only. [docs/deploy.md](docs/deploy.md) (Dutch) covers updates, backups, restoring and connecting Claude.
Exposing it to the internet is not a tested setup.

## Develop

You need Node 24 or newer, pnpm 10 and Docker.

```bash
cp .env.example .env
pnpm install
docker compose up -d
pnpm db:bootstrap && pnpm db:migrate && pnpm db:seed
pnpm create-user --email you@example.test --name "Dev" --administration "Dev"
pnpm dev
```

Open the link from `create-user` once the server runs on http://localhost:3000. Tests, conventions and how to send a
change are in [CONTRIBUTING.md](CONTRIBUTING.md).

## How it is built

Next.js, TypeScript, PostgreSQL 18 with Drizzle, Better Auth and the MCP TypeScript SDK.

| Path | Contents |
|---|---|
| `src/core` | Bookkeeping logic and parsers: pure functions, no framework or database |
| `src/services` | Use cases, shared by the interface and the MCP tools |
| `src/mcp` | MCP server and tools |
| `src/db` | Schema, migrations, row-level security |
| `src/app`, `src/components` | Interface |

Three rules carry the design: money is integer cents, every booking is a balanced journal entry that reports are derived
from, and the database itself refuses changes to final documents, closed periods and other administrations.

[PLAN.md](PLAN.md) holds the data model and build log (Dutch). The project was built with Claude Code; `CLAUDE.md` and
`.claude/agents` hold the instructions it works with.

## Your data

- Everything is stored in your own database and a local folder (or S3-compatible storage). There is no telemetry in
  Frugalbird itself; `NEXT_TELEMETRY_DISABLED=1` is set in the Docker image.
- **Receipts leave your computer when you set an API key.** With `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, each uploaded
  purchase document is sent to that provider for extraction. Without a key you fill in the fields yourself.
- An MCP client you connect can read your books and passes what it reads to its model provider.
- Backups are not encrypted.

## License

[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). If you let others use a modified version over a
network, you must offer them its source code.
