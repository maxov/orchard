# Orchard engineering conventions

Read [architecture](docs/architecture.md) and [development](docs/development.md) first. This is a standalone, single-server NixOS project. Work in this checkout. Use synthetic data and isolated test repositories. Do not deploy, use a configured remote builder, touch infrastructure checkouts, or contact a user's live GitHub installation without explicit authorization.

- Use strict TypeScript, erasable syntax for direct Node 24 execution and explicit `.ts` imports. Keep the CLI dependency-free and the shared model browser-safe. Prefer small functions, pnpm 10 and the committed lockfiles.
- Treat the controller as privileged. Never run Git, Nix evaluation or app code as root. Keep App keys, scoped Git credentials, builder homes and runtime identities separate. Do not put credentials in argv, logs, source, the Nix store or browser state.
- Only configured names and operations cross the local management boundary. Preserve version negotiation. The webhook socket may request reconciliation only. Validate raw-body signatures before decoding JSON. Never deploy an arbitrary webhook revision.
- Serialize per app, persist intent before activation, keep a live GC root throughout promotion and verify before committing. Restore from SQLite after interruption. A post-commit cleanup error must never reverse a successful promotion. Companion jobs may use only verified releases.
- Keep current, previous, upstream and latest attempt separate. Preserve pause and rollback holds during retries and restart. Keep GitHub reporting independently retryable. Persistent app data belongs to the application.
- Keep UI controls operational and configuration declarative. Preserve compact neutral styling, keyboard access, dark mode and mobile layouts. Use fixtures only in development.
- Run `pnpm check`, `pnpm test` and `pnpm build`. For UI changes also run `pnpm e2e` and inspect screenshots. Run the relevant flake checks with remote builders disabled. Report skipped verification clearly. Update docs with behavior changes.
