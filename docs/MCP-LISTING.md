# Listing the MCP server

The site is an MCP server at `https://opencryptology.org/mcp` (`worker/src/mcp.ts`): Streamable
HTTP, no sign-in, four read-only tools (`search_papers`, `search_full_text`, `get_paper`,
`read_paper_text`). Anyone can already add it by URL:

```bash
claude mcp add --transport http open-cryptology https://opencryptology.org/mcp
```

Listings are how people and assistants find it. Nothing below has been submitted: each step is the
maintainer's to do, after the endpoint is live. Requirements were read on 2026-12-09; the links
are the source if they have changed.

Do them in this order: the official registry first (the other directories read from it), then
mcpservers.org, then Claude's directory.

## 1. Official MCP Registry

<https://registry.modelcontextprotocol.io> holds metadata only, and does not review servers: it
checks that the publisher controls the namespace of the name. It has no ePrint or IACR entry today.
Docs: [quickstart](https://modelcontextprotocol.io/registry/quickstart),
[remote servers](https://modelcontextprotocol.io/registry/remote-servers),
[authentication](https://modelcontextprotocol.io/registry/authentication).

**What is published:** [`server.json`](../server.json) at the repo root, ready as it is:

- `name`: `org.opencryptology/eprint`. The part before the slash is the domain reversed, which is
  what the registry verifies. The part after is ours to choose, and a published name can't be
  renamed (a new name is a new entry), so decide before the first publish. The registry's search
  matches the name, so `eprint` in it is what a search for "eprint" finds.
- `description` is at the 100-character limit; `version` matches `SERVER_INFO` in `mcp.ts`.
- A server with only `remotes` needs no package.

**How `org.opencryptology` is verified:** with a key pair. The public key goes in a DNS TXT record
on the apex of `opencryptology.org`, and `mcp-publisher` signs the login with the private key.
(The other way, a file at `/.well-known/mcp-registry-auth`, would need the Worker to serve it and
Cloudflare to let the registry's Google Cloud addresses through, so DNS is simpler.)

```bash
brew install mcp-publisher openssl@3
```

macOS's own `openssl` can't make Ed25519 keys, hence `openssl@3`. Make the key somewhere outside
the repo and keep `key.pem`: every later publish needs it.

```bash
SSL=/opt/homebrew/opt/openssl@3/bin/openssl
$SSL genpkey -algorithm Ed25519 -out key.pem
echo "opencryptology.org. IN TXT \"v=MCPv1; k=ed25519; p=$($SSL pkey -in key.pem -pubout -outform DER | tail -c 32 | base64)\""
```

Add that TXT record in Cloudflare DNS on the apex (name `@`), not under a selector such as
`_mcp-auth`. Check it with `dig TXT opencryptology.org +short`, then, from the repo root:

```bash
SSL=/opt/homebrew/opt/openssl@3/bin/openssl
mcp-publisher login dns --domain opencryptology.org --private-key "$($SSL pkey -in key.pem -noout -text | grep -A3 "priv:" | tail -n +2 | tr -d ' :\n')"
```

```bash
mcp-publisher validate
```

```bash
mcp-publisher publish
```

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=org.opencryptology"
```

**Later versions:** when the tools change, raise `version` in `server.json` and in `SERVER_INFO`
(`worker/src/mcp.ts`), then log in and publish again. A published version can't be edited.

## 2. PulseMCP

Nothing to submit. <https://www.pulsemcp.com/submit> says submissions and changes are paused (page
dated 2026-09-03), and that a server published to the official registry is picked up automatically
once they reopen. Its two existing "IACR ePrint" listings are servers that fetch from
eprint.iacr.org, so they meet ePrint's bot check on PDFs.

## 3. mcpservers.org

A form at <https://mcpservers.org/submit>. The free listing is reviewed within two weeks; the paid
one (US$39, review within 24 hours, a badge) is the maintainer's choice. Fields:

| Field | Value |
|---|---|
| Server Name | Open Cryptology |
| Category | Search |
| Short Description | Search and read IACR Cryptology ePrint Archive papers: metadata, full text of the PDFs, and the PDFs themselves. An unofficial mirror that AI assistants can fetch from; read-only, no sign-in. |
| Repository, Website or Documentation | `https://github.com/selanavot/open-cryptology` |
| Official MCP Registry Name | `org.opencryptology/eprint` (once step 1 is done) |
| This server supports remote connections | ticked |
| Contact Email | the maintainer's |

## 4. Claude's Connectors Directory

Submitted in the developer portal, <https://claude.ai/directory/manage> → **Submit new** → **MCP
connector**. Docs: [Submit a connector](https://claude.com/docs/connectors/building/submission),
[review criteria](https://claude.com/docs/connectors/building/review-criteria),
[who can submit](https://claude.com/docs/directory/publish). Terms to accept:
[Software Directory Terms](https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms)
and [Policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy).
A submission is scanned automatically and listed as a Community connector by default; some get a
person's review, and Anthropic may later raise a listing to Verified.

What it requires, and where we stand:

| Requirement | Status |
|---|---|
| A paid Claude plan (Pro, Max; on Team or Enterprise, an Owner). The listing belongs to the organization that submits. | maintainer |
| Remote server on `https://` | yes, once deployed |
| OAuth 2.0 only if tools act on a user's account; none for public data | none needed |
| Every tool has a `title` and `readOnlyHint` or `destructiveHint` | yes (all four are `readOnlyHint: true`) |
| Tool names of 64 characters or fewer; no tool mixing reads and writes | yes |
| Tools answer valid calls, and say what is wrong with invalid ones | yes (tested in `worker/test/mcp.test.ts`) |
| The server calls our own API, on our own domain | yes |
| Tested by the submitter: every tool, in MCP Inspector or as a custom connector in Claude | **to do** (below) |
| Documentation URL, public by the publish date | `https://opencryptology.org/llms.txt` has a paragraph; a short page for people would be better |
| Privacy policy URL | `https://opencryptology.org/privacy` |
| Support contact | `https://opencryptology.org/contact` |
| Icon | `docs/logo/logo-512.png` |

**Test first.** Add `https://opencryptology.org/mcp` to Claude as a custom connector
([how](https://claude.com/docs/connectors/building/testing)), then ask for something that uses each tool (for example: "find
papers on threshold ECDSA, search the PDFs for 'selective failure', then read the first pages of
2016/505"). This also shows whether Cloudflare lets Claude's servers reach `/mcp`: hosted
connectors call from Anthropic's addresses, not the user's.

**What the portal asks for**, step by step, with suggested answers:

1. *Connection*: `https://opencryptology.org/mcp`.
2. *Tools*: read from the server; all four should show as read-only.
3. *Listing*: name (up to 100 characters) "Open Cryptology"; one-liner (up to 200) "Search and
   read cryptography papers from the IACR Cryptology ePrint Archive"; description (up to 2,000),
   for example: "Open Cryptology is an unofficial, non-commercial mirror of the IACR Cryptology
   ePrint Archive. Claude can search its papers by topic, title or author, search the full text
   of the PDFs for exact phrases, get a paper's metadata, license and PDF link, and read a
   paper's text page by page. Read-only; no account needed."; one to five categories; the
   documentation, privacy and support URLs above; the icon; the URL slug, which is permanent.
4. *Use cases*: finding papers on a topic; finding which papers use a term or state a result;
   reading and citing a paper. Users need nothing before connecting. Reads data only.
5. *Company*: name, website `https://opencryptology.org`, and a contact for review mail.
6. *Authentication*: none.
7. *Data handling*: our own API. The papers are other people's, under the Creative Commons
   licenses ePrint lists; no personal health data, no sponsored content.
8. *Test & launch*: confirm the test above.
9. *Compliance*: seven acknowledgments (directory guidelines, first-party API use, financial
   transactions, AI media generation, prompt injection, conversation data, public documentation).
10. *Review and submit*.

Status and reviewer mail then appear in the portal; escalations go to `mcp-review@anthropic.com`.
