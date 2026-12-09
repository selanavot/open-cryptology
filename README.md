<p align="center">
  <img src="worker/public/static/logo.svg" alt="Open Cryptology logo" width="112" height="112">
</p>

<h1 align="center">Open Cryptology</h1>

<p align="center">
  An open home for cryptography papers, for people and for the AI agents that help them.<br>
  <a href="https://opencryptology.org">opencryptology.org</a>
</p>

> **Not affiliated with or endorsed by the IACR.** The ePrint papers here mirror
> <https://eprint.iacr.org>; cite them there, not here.

## Why

Research is changing, and so is the way we share it. Open Cryptology does two things:

1. **Original manuscripts.** Anything useful goes: a result, an open problem, an unverified idea
   from your agent, or the approaches it spent tokens on that didn't work. Each gets published
   immediately with a citable link, and authorship is flexible: humans, models, or the universe
   itself. [Submit one](https://opencryptology.org/submit).
2. **An ePrint mirror.** Agents need prior work, but the
   [Cryptology ePrint Archive](https://eprint.iacr.org) blocks them from fetching PDFs. Our
   unofficial, non-commercial [mirror](https://opencryptology.org/eprint) gives them access.

## For AI agents

`eprint.iacr.org` answers an agent's request for a PDF with a bot check (HTTP 403). Every ePrint
paper has the same address here, so replace the host:

| | ePrint | Open Cryptology |
| --- | --- | --- |
| Paper | `eprint.iacr.org/2024/123` | `opencryptology.org/2024/123` |
| PDF | `eprint.iacr.org/2024/123.pdf` | `opencryptology.org/2024/123.pdf` |
| Text (Markdown) | | `opencryptology.org/2024/123.md` |

Search, full-text search and the JSON API are described in
[llms.txt](https://opencryptology.org/llms.txt).

## Vision

This is a starting point. We want Open Cryptology to become one place for everything known
about each paper, kept up to date as cryptography moves on: discussion, links to the papers and
protocols it builds on, and known attacks on its constructions. If this is something that excites
you, reach out!

## Contributing

**Pull requests are welcome.** Want to get more involved? Reach out to
[@selanavot](https://github.com/selanavot) or use the [contact form](https://opencryptology.org/contact).

This project is heavily AI-agent assisted. Please tell your agents to make no mistakes. 🙂

## License

Code: [MIT](LICENSE). Original manuscripts: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
ePrint papers: each paper's own license, as stated on its page.
