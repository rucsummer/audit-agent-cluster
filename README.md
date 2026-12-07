# audit-agent-cluster

**A durable multi-agent cluster for internal audit work** — staged pipelines, human approval gates, fail-closed machine gates, and crash recovery, built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).

> 中文文档：[README.zh-CN.md](README.zh-CN.md)（设计文档、审计 playbook、规则册均为中文）

## What this is

This project orchestrates a team of specialized LLM agents to carry out an internal-audit engagement end to end:

- **S1 Plan** — notification + initial material list go to gate **G2** first; intake analysis merges into the plan sent to **G1** for approval.
- **S2 Domain split** — decompose procedures into business domains and writing units; parallel section writers with contract-checked outputs (no separate stop; rides the G1 plan version).
- **S3 Execution** — data analysis agents (Jupyter-backed `audit-scientist`, business/contract analysts) run full-population checks; every finding carries evidence bindings. No independent stop (former G3 abolished); confirmed issues feed S4 immediately.
- **S4 Evidence & working papers** — evidence packages, three-section workpapers (raw / process / conclusion), issue register with stable numbering.
- **S5 Reporting** — human-readable summaries and reports rendered from the approved issue register; final conclusions and sign-off always belong to humans (**G4/G6**).

Design principles:

- **Humans decide, agents prepare.** Five approval gates (G2→G1→G4→G5→G6) are human-only. Agents produce facts, evidence, and *suggested* characterizations — never final audit conclusions.
- **Fail-closed gates.** Machine gates (completeness, evidence binding, human-readability scans, version/contract hygiene) block delivery on failure; nothing silently degrades.
- **Durable execution.** Every dispatch is persisted (SQLite) with request-id idempotency; a crashed run resumes by re-running the same command. Vendor mitigations for two upstream pi-stack bugs are applied as audited patches (`patches/`).
- **Evidence-first.** Findings must cite real source rows/clauses; fabricated clause numbers or numbers are rejected by gates and by the independent `verifier` agent.

The methodology (audit playbook, rule books, industry parameter layer) ships in `docs/sop/`, `规则层/`, `industry/`. All case figures in rule books are **synthetic examples**; bring your own policy library and project data.

## Status

Research-grade, extracted from production internal-audit practice (v0.9.x). Interfaces are stable enough to run, but expect rough edges. Documentation is primarily Chinese; code comments are Chinese. Windows is the primary tested platform (Python launcher `py -3.12`); Linux/macOS work via `AUDIT_PYTHON=python3` (less tested).

## Requirements

- Node.js ≥ 20
- Python 3.12 (`pip install -r requirements.txt`)
- An OpenAI-compatible chat/completions endpoint (any vendor)
- Optional: a Jupyter server + `jupyter-mcp-server` for the `audit-scientist` agent
- Optional: a MinerU-compatible parsing endpoint for scanned documents (`MINERU_API_BASE`)

## Quickstart

### 1. Try it — zero config, no API key, no Jupyter

The engine ships with a synthetic end-to-end test that runs the full S1→S5 pipeline on
fabricated data with a faux model. This is the fastest way to see it work:

```bash
npm install                          # postinstall applies the two vendor patches (patches/README.md)
npm test                             # version / contract / comment hygiene suites
node tests/flow2-e2e-v3.test.mjs     # synthetic full pipeline, no real data, no API calls
```

No `config/` files are needed for the above. The broader test suite (`node tests/<name>.mjs`)
additionally needs Python 3.12 with `pip install -r requirements.txt`; set `AUDIT_PYTHON`
if your launcher is not `py -3.12` (Windows) / `python3` (POSIX).

### 2. Run a real engagement — bring your own endpoint

Real stage runs need **your own** OpenAI-compatible endpoint and a Jupyter channel.
The cluster opens the Jupyter MCP channel at run start and is **fail-closed** (it will not
silently degrade), so these are hard prerequisites for every stage, not just analysis:

- An OpenAI-compatible chat/completions endpoint (any vendor) → `config/models.json`
- A running Jupyter server + [`jupyter-mcp-server`](https://pypi.org/project/jupyter-mcp-server/)
  on PATH → `config/mcp.json` (fill `JUPYTER_URL` / `JUPYTER_TOKEN`)

```bash
pip install -r requirements.txt
cp config/models.example.json config/models.json   # fill baseUrl / apiKey / model catalog
cp config/mcp.example.json    config/mcp.json      # fill JUPYTER_URL / JUPYTER_TOKEN

# a project workspace: project_profile/project_brief.md is the minimum intake
mkdir -p my_proj/project_profile my_proj/materials my_run
printf -- "- 被审计单位：示例商贸有限公司。\n- 审计期间：2024 年度。\n- 审计范围：采购付款合规核查。\n" \
  > my_proj/project_profile/project_brief.md

# acquire the scheduling lease, then run a stage
node scripts/pi-ctl.mjs bind --run-dir ./my_run --caller pi-main --flow-version flow-v2 --project-root ./my_proj
node scripts/flow2-s1.mjs --project-root ./my_proj --run-dir ./my_run --caller pi-main
```

Each stage stops at its human gate; approval and the next stage are explicit human actions.
See `docs/onboarding.md` and `docs/普通Pi会话编排_详细解决方案.md` for the full stage/gate map,
and `scripts/cli.mjs` for single-dispatch debugging.

## Configuration (environment)

| Variable | Purpose | Default |
|---|---|---|
| `AUDIT_MODELS_CONFIG` | models.json path (provider catalog + key) | `config/models.json` |
| `AUDIT_PROVIDER` | provider id inside models.json | `default` |
| `AUDIT_DEFAULT_MODEL` | default worker model ref | `default/qwen-max` |
| `AUDIT_ROOT_MODEL` | host/root task model ref | `default/glm-4.6` |
| `AUDIT_MCP_CONFIG` | MCP config with `jupyter-mcp` entry | `config/mcp.json` |
| `AUDIT_POLICY_KB_DIR` | policy-library root for compliance comparison | unset → prompts degrade honestly |
| `AUDIT_EXPERIENCE_VAULT` | experience-library root (optional) | unset |
| `AUDIT_PYTHON` | Python launcher | `py -3.12` (win) / `python3` |
| `AUDIT_API_KEY` / `AUDIT_BASE_URL` | credentials for Python tools (pipeline, identify_materials, contract_linker) | from models.json |
| `MINERU_API_BASE` | MinerU parsing endpoint (optional) | unset → parse layer off |
| `CONSOLE_DIR` | external dashboard sync (optional) | unset → skipped |

Keys are read at runtime into memory only; never commit `config/models.json`, `config/mcp.json`, or `config.json`.

## Repository map

```
src/        engine: host/dispatch, gates, issue register, evidence binding, deliverables, graphrag/materialize
scripts/    stage entry points (flow2-s1…s5), renderers, CLI, data engine (ae.py)
agents/     agent role contracts (frontmatter + instructions)
tools/      Python toolchain: workpapers, human-readability scanner, rule engines, extraction helpers
pipeline/   document extraction engine (text-layer → VL dispatch, quality self-check)
规则层/      audit rule books (YAML, domain-specific check logic)
industry/   industry parameter layer (example benchmarks, thresholds, report structure)
docs/sop/   audit playbook & specs (methodology authority)
gates/      gate evidence protocol & prompt templates
tests/      self-contained test scripts + synthetic fixtures (tests/fixtures/synthetic is TEST_ONLY)
skills/     bundled skill contracts (xlsx, de-AI-writing, internal-audit-data-scientist)
patches/    audited vendor patches for pi-durable/chord 1.3.0 (+ byte-exact originals)
```

## Safety & scope

- This software assists **internal audit professionals**; it is not a substitute for professional judgment, and outputs are drafts until a human approves them.
- No real engagement data ships with the repo. Fixtures are synthetic or anonymized; rule-book case figures are synthetic examples.
- You are responsible for the confidentiality of any data you feed into your configured model endpoint.

## License

MIT — see [LICENSE](LICENSE).

Third-party: `@earendil-works/pi-durable`, `pi-ai`, `chord` (MIT). Vendor patch originals in `patches/*.orig-1.3.0` are byte-exact copies of the MIT-licensed npm artifacts, kept for patch auditability.