# audit-agent-cluster

**A durable multi-agent cluster for internal audit work** — staged pipelines, human approval gates, fail-closed machine gates, and crash recovery, built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).

> 中文文档：[README.zh-CN.md](README.zh-CN.md)（设计文档、审计 playbook、规则册均为中文）
<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT">
  <img src="https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white" alt="Node >=20">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome">
</p>

<p align="center">
  <img src="docs/architecture/pipeline.png" alt="Audit pipeline: S1→S5 stages, five human gates, fail-closed machine gates, durable engine" width="860">
</p>

## Contents

- [What this is](#what-this-is)
- [Status](#status)
- [Requirements](#requirements)
- [Quickstart](#quickstart)
- [What a run produces](#what-a-run-produces)
- [Configuration](#configuration-environment)
- [Repository map](#repository-map)
- [FAQ](#faq)
- [Safety & scope](#safety--scope)
- [License](#license)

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

## What a run produces

A project is a directory. After the stages run (and you approve each gate), it looks like this
(all figures below are **synthetic** — see `examples/`):

```
my_proj/
├── project_profile/project_brief.md   # intake: audited entity / period / scope
├── materials/                         # source documents you provide
├── deliverables/                      # human-facing Word + Excel only
│   ├── 审计通知书.docx                 # S1 notification
│   ├── 资料清单.xlsx                   # S1 material request list
│   ├── 审计方案.docx                   # S1 audit plan (9 chapters)
│   ├── 审计程序明细.xlsx               # S2 procedure detail
│   ├── 问题清单.xlsx                   # confirmed issues, one row each
│   └── 审计发现.docx                   # S5 narrative findings (per issue)
├── analysis/
│   ├── 底稿/底稿_ISS-1_*.xlsx          # three-section workpapers (raw/process/conclusion)
│   ├── issues.json                    # machine-readable issue register (stable IDs)
│   └── evidence/                      # frozen source evidence bound to each finding
└── my_run/                            # run ledger, intermediate drafts, receipts
```

Every finding in `问题清单.xlsx` / `审计发现.docx` traces back to a workpaper (`ISS-x`) and a
frozen evidence file. Numbers are record amounts, not loss conclusions — characterization and
sign-off stay with you.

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
examples/   synthetic demo project (procurement reconciliation) + zero-config demo guide
```

## FAQ

**Do I need Jupyter just to try it?** No. The zero-config path (`npm test` + the synthetic
end-to-end test) needs neither Jupyter nor an API key. Jupyter is only required for *real* stage
runs, because the cluster opens the Jupyter MCP channel at run start and is fail-closed.

**Do I need MinerU?** No. MinerU is an optional enhanced parse layer for complex tables
(`parse_engine=mineru`, needs `MINERU_API_BASE`). The default `parse_engine=none` extracts
scans/images directly with your vision model. `paddle-vl` is a local offline fallback.

**Which model do I need?** Any OpenAI-compatible chat/completions endpoint (a vision-capable
model for scanned documents). Put it in `config/models.json`; nothing is hard-coded to a vendor.

**Is it pip-installable / is there a CLI scaffold?** It is a git-clone-and-run cluster, not a
PyPI package. Stages are run via `node scripts/flow2-sN.mjs`; `scripts/cli.mjs` does single
dispatches. There is no `create project` scaffolder — a project is just a directory with
`project_profile/project_brief.md`.

**Windows or Linux?** Windows is the primary tested platform (`py -3.12`). Linux/macOS work via
`AUDIT_PYTHON=python3` (less tested). Node ≥ 20 and Python 3.12 with `requirements.txt`.

**Does any real audit data ship with the repo?** No. Fixtures are synthetic (`TEST_ONLY`);
rule-book case figures are synthetic examples. Bring your own policy library and project data.

## Safety & scope

- This software assists **internal audit professionals**; it is not a substitute for professional judgment, and outputs are drafts until a human approves them.
- No real engagement data ships with the repo. Fixtures are synthetic or anonymized; rule-book case figures are synthetic examples.
- You are responsible for the confidentiality of any data you feed into your configured model endpoint.

## License

MIT — see [LICENSE](LICENSE).

Third-party: `@earendil-works/pi-durable`, `pi-ai`, `chord` (MIT). Vendor patch originals in `patches/*.orig-1.3.0` are byte-exact copies of the MIT-licensed npm artifacts, kept for patch auditability.