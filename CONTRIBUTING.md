# Contributing to PhaseHerd

Thank you for contributing! PhaseHerd is designed to stay small, dependency-free, local-first, and honest about provider capabilities.

## Principles

1. **Zero external runtime dependencies**: Use Node.js 24+ built-ins (`node:sqlite`, `node:http`, `node:child_process`, etc.).
2. **Never invent CLI flags or quota endpoints**: Verify every provider flag, model list format, and auth command against the real CLI and official docs.
3. **Fail closed & preserve user work**: Never add automatic `git reset --hard`, `git push`, force merges, silent paid fallbacks, or auto-approved permission prompts.
4. **No secrets or personal paths**: Run `npm run security-scan` before opening a pull request.

## Local Development & Verification

```bash
npm run security-scan   # Check for private paths or credential patterns
npm test                # Run full cross-platform mock test suite
npm run package         # Build dist/ archives + SHA256SUMS.txt
```

## Adding a New Provider Adapter

1. Create `src/providers/<name>.mjs` implementing the adapter contract documented in [docs/providers.md](docs/providers.md).
2. Register it in `src/providers/index.mjs`.
3. Add mock tests in `tests/providers.mjs` and document verified vs unsupported capabilities in `docs/providers.md`.
4. Do not touch `src/engine.mjs` unless a genuinely new orchestration capability is needed.
