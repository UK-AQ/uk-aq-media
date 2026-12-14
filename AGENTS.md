# UK AQ Media coding-agent rules

Runtime work belongs in this repository. # UK AQ Media coding-agent rules

Runtime work belongs in this repository.

The authoritative UK AQ system documentation lives in the separate
`uk-aq-system-docs` repository. If a sibling checkout is already available,
read the relevant system docs before substantial implementation work.

A missing `uk-aq-system-docs` checkout MUST NOT block implementation.
Do not clone, authenticate to, or otherwise obtain that repository merely
to satisfy this instruction unless the current task explicitly asks you to.

When system docs are unavailable, use this repository's README, source code,
migrations, configuration, tests/checks, and existing implementation behaviour
as the working implementation boundary.

Do not invent or silently change architectural, policy, legal/permission,
publication, security, or cross-service contract decisions. If implementation
would require such a decision and the answer cannot be established from this
repository, stop that part of the change and report the required decision in
the handover.

If system docs are available, they remain authoritative over implementation
guidance in this repository. System docs are read-only to coding agents.
Report required documentation updates in the handover; do not edit the
documentation repository.

Code implementation does not authorise Cloudflare deployment, resource creation,
remote migrations, settings changes, paid services or work in other repositories.
Keep changes scoped and leave them unstaged/uncommitted unless separately authorised.

After implementation and local validation, ask for a separate explicit confirmation
before commit, amend or push, even if the initial task requested those operations.
The confirming reply must name commit, push or both. Earlier-task approval does not
carry forward. Do not create/switch branches or PRs unless explicitly requested.

Use small structural local checks. Do not create speculative functional test suites;
validate functionality through authorised real standalone Media operation before
website integration. Never execute archive code. Before substantial changes to
existing runtime code, preserve each in-scope source once per day under
`archive/YYYY-MM-DD/` with relative paths; do not archive docs/generated files.

## Credential security and confidentiality

These mandatory rules apply to all agents, tasks and environments (TEST, LIVE and shared infrastructure), including local/editor, cloud and controller-managed sessions. They apply before any repository search, configuration inspection or diagnostic command.

- Never expose actual secrets or credential values in agent-visible tool input/output, transcripts, prompts, reports, logs, screenshots, code, Git history or other artefacts. This includes passwords, API keys, access/refresh tokens, private keys, signing secrets, credential-bearing URLs, cookies and authentication headers. Do not repeat partial secret values or fingerprints as a substitute for redaction.
- Never read or display populated `.env` files, credential stores, secret-bearing configuration, shell environment dumps or raw authentication responses into agent context. Do not use unrestricted recursive searches, `cat`, `printenv`, `env`, shell tracing or verbose diagnostics that could expose secrets. Being Git-ignored does not make a file safe to inspect.
- Restrict discovery to known safe, explicitly selected paths or tracked source and reviewed non-secret metadata; exclude populated `.env*` files, local/private configuration, credential files, backups, logs, transcripts and archives from broad searches. Use variable names from reviewed configuration templates, `env-vars-master.csv`, environment-target mappings and documented configuration interfaces instead. Do not assume tracked files or templates are automatically secret-free.
- If credential presence or authentication must be checked for an authorised operation, use a narrowly scoped process that reports only non-sensitive variable names, configured/missing status, success/failure and safe diagnostics. Filter or suppress stdout and stderr before they reach the agent or transcript; never rely on redaction after exposure. If safe output cannot be guaranteed, stop that inspection and request operator assistance.
- Authorised application processes may consume credentials through existing environment variables, secret stores or bindings and send them only to their intended authenticated provider as necessary. Never interpolate credential values into agent-generated commands, command-line arguments, URLs or tool requests; do not broaden access or transfer secrets across environments. These rules do not authorise any new operational access.
- If an accidental disclosure occurs, stop the offending operation immediately, report the affected credential names, environment, exposure surface and known scope without reproducing any values, and recommend appropriate containment/rotation to the operator. Do not independently rotate credentials, delete evidence or resume unsafe inspection.

These protections take precedence over general search and diagnostic instructions. The cross-system policy is recorded in `system_docs/documentation_contract.md` in TEST System Docs.
