# Self-tending garden

Run `nix develop --command npm run garden:check` to verify the structural hygiene invariants of this repository in one pass.

## Invariants

- **Markdown layout and prose hygiene:** every tracked Markdown file stays in an approved documentation, skill, content, or Coherence specification path. Remove scratch notes instead of committing them, and move permanent documentation to lowercase kebab-case under `docs/`. Keep active prose docs free of retired tool names, broken links, broken anchors, and hard-coded source line references.
- **Resolved tool configuration:** keep TypeScript, Oxlint, and Go CI configurations aligned with `tools/oxlint/tiger/resolved.json`. When an intentional configuration change drifts the snapshot, regenerate it with `node tools/oxlint/tiger/resolved.ts --write` and review the diff.
- **Infrastructure contract:** keep Bot, Agent, and FakeDiscord Alchemy stacks aligned with consumer `Env` interfaces, Worker exports, secret inheritance, stage policy, and cross-worker RPC contracts.
- **Architecture fence:** keep workspace boundaries, capability isolation, D1 store isolation, manifest exports, and duplicate-key rules clean across all modules.
- **Zero-debt lint baseline:** keep every rule in `tools/oxlint/tiger/baseline.json` at zero. Fix the lint violation at its source instead of adding baseline entries or editing the baseline file by hand.
- **Generated tool access reference:** keep [docs/agent-tool-access.md](agent-tool-access.md) byte-identical to `node tools/capabilities/capabilities.ts reference`. Regenerate it whenever tool access metadata changes instead of editing it by hand.
- **Public-repository hygiene:** run `npm run check:public-hygiene` to reject Tailscale MagicDNS hosts, local personal home paths, raw secret or webhook patterns, vestigial private design-repository references, internal homelab terms, internal AI editorial notes in site content, and real-looking Discord snowflakes in documentation or tests.

## Scheduled audit

`.github/workflows/maintenance.yml` runs on a daily schedule on `main` and supports manual dispatch. It runs `.github/scripts/maintenance.py` inside `nix develop`, which runs `npm run garden:check`, the cartridge removal proofs in `apps/bot/test/cartridge-removal.test.ts`, Go vet, baseline and suppression checks, and hotspot reporting. Fix any failure at its source rather than relaxing a gate or adding a baseline exception.
