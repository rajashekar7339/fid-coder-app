---
name: Modernize a Java performance harness
description: Inventory shell-driven load tests, move configuration into typed Java, and migrate one harness scenario at a time without breaking operators, baselines, or safety.
version: 1.0.0
---

# Modernize a Java performance harness

Use this skill when the user asks to enhance, configure, rewrite, or migrate a Java performance harness: a load generator, injector, scenario runner, or benchmark suite that drives a trading or backend system and is partly controlled by shell scripts.

For normal feature work, use `write-lean`. For a read-only review of a change, use `/review` or `review-change`.

## Non-negotiables

- Never run a load-generating command, deploy to a shared environment, or change a VM. The agent writes and tests code; a human runs the harness.
- Never print, commit, or copy secrets. Harness scripts often carry hosts, tokens, keystores, and credentials. Move them to environment variables or the team's secret store.
- Keep the existing entry points working. Operators know `scripts/run-x.sh`; make it a thin wrapper, not a broken path.
- Change one scenario per branch. Do not mix config extraction, a logic rewrite, and a dependency upgrade in one diff.
- Match the repo's Java level and build tool. Do not add records, `var`, or a dependency unless the build already allows it and the team approves.
- Treat existing shell behavior as the specification until a characterization test proves otherwise.

## 1. Inventory before editing

Read the repo `AGENTS.md` and `README`, the build file, and every `.sh` in the harness. For each script record:

- what it launches, including the Java main class or jar;
- every flag, environment variable, file, and working-directory assumption;
- values operators edit by hand: rates, durations, users, hosts, think time, seeds;
- outputs: logs, result files, exit codes, and where they land;
- who edits it, why, and what breaks when it changes.

Write the inventory to `docs/harness-inventory.md` or the repo's docs folder. Order the migration by operator pain first, risk last. Do not edit a script in this step.

## 2. Add the configuration seam

The main pain is usually not Java: it is values trapped in shell. Add a small Java CLI before rewriting logic.

- Commands: `run`, `validate`, `report`, and `clean`. `--dry-run` prints the fully resolved configuration and exits.
- One schema-validated config file per scenario, in the format the repo already uses. Validate required fields, types, ranges, and unknown keys; name the exact field in the error.
- Resolution order: defaults, config file, environment overrides, CLI flags. Document it in one place.
- Keep the old script as a wrapper: `exec java ... run --config "$CONFIG" "$@"`. Old flags and environment variables still parse through the Java CLI.
- Keep secrets out of the config file; read them from the environment or the secret store.

Done when an operator changes a rate or duration in the config file, runs the same command, and does not edit a script.

## 3. Characterize before rewriting

Before moving logic from shell to Java, capture what the old path does:

- the exact request sequence or workload counts for a fixed seed and fixed clock;
- exit codes for success, validation failure, and a downstream failure;
- result file names, fields, and log markers that other tooling reads;
- the resolved configuration for one real operator invocation.

Use the repo's test framework; prefer ApprovalTests-style golden files or recorded fixtures when available. The test must fail if the new path changes the sequence. Keep the old script runnable under `legacy/` until the new path passes side by side.

For a trading workload, also record the market-data replay source, session clock, and order identifiers. A different replay or clock is a different workload, not a faster one.

## 4. Rewrite only the logic

Move orchestration, retries, parsing, assertions, and reporting into Java. Leave environment plumbing, JVM flags, classpath, and file locations in the thin wrapper.

Keep the surface small: a CLI, a config loader, a scenario model, a workload or arrival model, a metrics recorder, and a report writer. Do not build a framework, a UI, or a distributed orchestrator unless the user asks.

## 5. Measure correctly

- Use HdrHistogram, or the repo's existing recorder, and keep p50, p99, and p99.9.
- Record intended start time as well as actual start time, so a stalled injector cannot hide coordinated omission.
- Report warmup separately; never fold warmup into the result.
- Stamp every result with the harness git SHA, config hash, JVM version and flags, host, and start time. A result without a fingerprint cannot be compared.
- Run the old and new harness side by side for one full comparison cycle before retiring a baseline.
- Do not change the traffic model and the measurement in the same change; a baseline break cannot then be attributed.

## 6. Migrate and review

Order: the configuration seam for one scenario, one reference scenario end to end, then the rest by operator pain. For each change:

1. Add or update the characterization test.
2. Make the Java change and keep the wrapper working.
3. Run the unit and smoke tests the repo defines. Do not run load.
4. Show the diff, the test output, and one real resolved configuration.
5. Update the runbook and `docs/harness-inventory.md`.

Review for: behavior preserved, config validated, secrets absent, wrapper compatible, measurement fingerprint present, and no unrelated script changed.

## Report

State what was inventoried, what now lives in config versus Java, which scenario is the reference, what tests ran, and what a human still must run on the VM. Say which tests or checks you could not run.
