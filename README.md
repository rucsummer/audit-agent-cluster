# audit-agent-cluster

**A durable multi-agent team for internal audit.** One engagement is split into a five-stage pipeline; every stage exits through a fail-closed machine gate, and the decisions that matter stop for a human. If the process dies, re-run the same command and it picks up where it stopped. Orchestration runs on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).

> 中文文档：[README.zh-CN.md](README.zh-CN.md)（methodology, playbook and rule books are in Chinese）
> Architecture: [interactive](docs/architecture/pipeline.html) · source `docs/architecture/pipeline.arch.json`
> Directory guide: [docs/repo-map.md](docs/repo-map.md)

<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT">
  <img src="https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white" alt="Node >=20">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome">
  <img src="https://img.shields.io/badge/Models-Qwen_%7C_GLM_%7C_DeepSeek-615ced" alt="Models: Qwen | GLM | DeepSeek">
  <img src="https://img.shields.io/badge/Parser-MinerU_%7C_VL-ff6f00" alt="Parser: MinerU | VL">
</p>

<p align="center">
  <img src="docs/architecture/pipeline.png" alt="Architecture: evidence corpus and parsing → five-stage pipeline on pi-durable → human gates → human-readable deliverables" width="880">
</p>

## Contents

- [What one real engagement produced](#what-one-real-engagement-produced)
- [The audit method, as executable stages](#the-audit-method-as-executable-stages)
- [Why a durable multi-agent cluster](#why-a-durable-multi-agent-cluster)
- [Which work is worth delegating](#which-work-is-worth-delegating)
- [Quickstart](#quickstart)
- [What a run produces](#what-a-run-produces)
- [Configuration](#configuration-environment)
- [Repository map](#repository-map)
- [FAQ](#faq)
- [Requirements](#requirements)
- [Safety & scope](#safety--scope)
- [License](#license)

---

## What one real engagement produced

A single, deliberately narrow engagement: it service-outsourcing billing compliance at one group company, spanning 16 months. The evidence set was close to 1,500 pages — ninety percent of it image-only scans that only a vision model can read — plus a handful of Excel ledgers and native PDFs.

| | Result |
|---|---|
| Evidence | close to 1,500 pages, ninety percent image-only scans |
| Runtime | 60+ hours, across several rounds — each crash resumed in place, nothing restarted from scratch |
| Checks | 270 checks: 143 confirmed, 16 disproved, 19 pending verification, 92 held open for missing evidence |
| Findings | **17 audit problems** across five areas (hours evidence, staffing vs. commitments, employment & social insurance, period completeness, pricing) |
| Deliverables | notification, material request list, nine-chapter audit plan, procedure detail, plan annexes, suspicion register, check register, issue register, three-section working papers, findings |
| Human review | All 17 held up — zero false positives. The seven or eight problems the team expected were all covered; the rest were additions the team had not raised. |

**The example that makes the point.** The scanned bid package contained a 170-plus-row compliance/deviation table that transcribed the contract's staged-settlement and written-confirmation obligations. Those rows are invisible inside a thousand pages of imagery; a human pass takes days and misses things. The cluster extracted them into a structured obligation list, reconciled it against the settlement periods, and found **the client's confirmation block blank on every one** — the obligation existed, the confirmation never happened. That became the "settlement confirmation control failed" finding.

That is the criterion for this class of work: **not who writes a nicer report, but who does not miss that one clause among thousands of pages.** On "find the small clause in a huge corpus" and "recompute every line" work, single-point AI capability is already past what a person can do.

The same engagement also marks the boundary: characterization, severity grading, communication with the audited entity and sign-off all stayed with humans. The system puts facts, evidence and *suggested* characterizations in front of them.

> This case keeps scale and method only: no entity names, no exact period, no personnel, no contract clause text, no amounts. Every fixture and rule-book example figure in this repository is synthetic.

---

## The audit method, as executable stages

### 1. Auditing already is a pipeline

```
understand context / audit type / period → issue the material request list → receive materials
  → read and analyse → produce the audit plan and detailed procedures → execute procedures
  → raise suspicions → suspicion register → verify each suspicion → check register
  → issue register → merge, distil, find root causes → audit findings
  → discuss with the audited entity → report
```

Three things practitioners know and outsiders miss:

- **A suspicion is not a problem.** A suspicion only means "this does not add up". Verification resolves it three ways: confirmed (enters the issue register), disproved (dropped), or insufficient evidence (request more, interview, count inventory, keep verifying).
- **An issue register is still shallow.** Problems must be merged, distilled and traced to a root cause before they become findings — control execution deficiency, control design deficiency, management issue, contract performance issue are different animals.
- **The chain must be walkable backwards.** From a finding you must be able to walk back to the problem, the working paper, the check register, the suspicion, and the procedure and document that raised it. That traceability is not added afterwards; it grows with the iteration.

### 2. How the cluster maps onto it

| What a human does | Stage | Output |
|---|---|---|
| Receive and read materials | Parsing (`pipeline/`) + data execution (Jupyter kernel) | Full-text corpus, structured tables, cleaned datasets |
| Issue notification and material list; draft plan and procedures | **S1 Plan** → **S2 Domain split** | Notification, material list, nine-chapter plan, procedure detail, plan annexes |
| Execute procedures, raise suspicions, verify them | **S3 Execution** | Suspicion register (four states), check register (per-procedure conclusions) |
| Merge, distil, build working papers | **S4 Evidence & working papers** | Issue register, three-section workpapers (raw/process/conclusion), frozen evidence packs |
| Write findings, produce the report | **S5 Reporting** | Findings, human-readable summaries and reports |

**"AI-native" here does not mean "automatic". It means injected judgement.** The agents do what an auditor does — read a file, judge, read the next, judge again. The difference is that they carry audit knowledge and risk judgement while reading: some of it in role contracts and the playbook (sampling rules, what must be examined in full, how to anchor obligations), some retrieved live from a policy library and MCP tools.

### 3. Humans stand in exactly two places

1. **Plan and procedures** — confirm scope, objects, focus and procedures; edit them if needed; the agents then dispatch work along the approved procedures.
2. **Audit findings** — once facts and evidence are complete, decide what stands, what is dropped, and how it is worded and characterised.

Everything in between is not unsupervised: it is covered by machine gates (next section). Those two points map to gates **G1/G2** and **G4**; report review **G5** and result communication **G6** bring the total to five, all human-only.

> Reporting is currently the thinnest link. Drafting is fine; routing the post-discussion conclusions (keep / drop / amend) back into the register, and signing off, are still human steps to be strengthened.

---

## Why a durable multi-agent cluster

A 60-hour, multi-thousand-page, tens-of-thousands-of-calls engagement cannot be a single prompt or a single script. Four things actually have to be solved: **long tasks must not lose progress, concurrency must not corrupt the ledger, conclusions must be sourced, deliverables must be readable.**

### 1. Fifteen agents, with scoped authority

`agents/` holds 15 contracts. Model, thinking level, timeout, tools and default reads live in frontmatter, and the loader accepts a **whitelist of 9 fields** — writing a field does not make it effective.

- **Execution**: `doc-extractor` (extraction & element capture), `audit-scientist` (analysis and anomaly detection inside a real Jupyter kernel), `business-analyst` (ledger/meter/area substance checks), `contract-analyst` (clause-level structuring and obligation review)
- **Writing**: `plan-writer`, `section-writer` / `unit-writer` (domain writers), `report-writer`, `working-paper-writer`
- **Review**: `verifier` (independent recomputation and sourcing; never sees the producer's reasoning), `qa-gatekeeper` (exit checks: was the required work actually done), `复盘官` (retrospective)
- **Record & characterization**: `project-scribe` (project fact base), `synthesis-analyst` (cross-domain evidence chains), `policy-checker` (policy comparison, characterization *suggestions*)

Review roles are write-restricted by `src/guard.mjs`: `verifier` may only write `verification/`, `qa-gatekeeper` only `qa/`, and bash writes are intercepted too. **A reviewer cannot quietly edit the thing it reviews.** That is enforced, not agreed.

### 2. Five stages, two kinds of gates

| Stage | What happens | Exit |
|---|---|---|
| **S1 Plan** | Notification + initial material list go to **G2** first; intake analysis merges into the plan version sent to **G1** | human gate |
| **S2 Domain split** | Procedures split into business domains and writing units; writers run in parallel with contract checks | rides the approved G1 plan |
| **S3 Execution** | Full-population checks; every finding binds to real source rows/clauses | no separate stop (confirmed issues feed S4 immediately) |
| **S4 Evidence & working papers** | Evidence packs, three-section workpapers, stably numbered issue ledger | **G4 characterization approval** |
| **S5 Reporting** | Human-readable deliverables rendered from the approved ledger | **G5 review / G6 communication** |

- **Human gates** (G2→G1→G4→G5→G6) are human-only. Agents produce facts, evidence and *suggested* characterizations — never final conclusions.
- **Machine gates** are fail-closed: completeness checks, evidence-binding validation, human-readability scans (`tools/human_readable_check.py`), hallucination probes, obligation-coverage reconciliation, contract/version hygiene. Failure blocks delivery — **no silent degradation**, no package that looks complete but is not.

### 3. Engine: a crash costs nothing

| pi-durable mechanism | Where it lands |
|---|---|
| SQLite persistence + commit-before-show | every dispatch is persisted before returning; a dead process reopens and recovers |
| `requestId` idempotency + `resume()` | re-run the same command to continue; replay never double-books |
| Per-dispatch conversation | one agent crashing does not contaminate another; no shared context bleed |
| Native usage accounting | token/cost per run in `budget-telemetry.jsonl` |

Two measured upstream defects (`pi.live` lazy-materialisation path, duplicated replay entries) are mitigated by audited patches; `patches/` keeps byte-exact originals, and `npm install` applies them. Read `patches/README.md` before bumping the engine.

### 4. Evidence first, readable on exit

- **Nothing uncited.** Every finding must cite a real source row or clause; fabricated clause numbers or numbers that do not reconcile are rejected by the gates and by the independent `verifier`.
- **File contracts are the source of truth; Documents is a write-through cache.** Issue ledgers, gate decisions and the fact base are diffable JSON/xlsx; Word/Excel deliverables are *rendered from the ledger* — agents do not hand-write "a report".
- **Human-readability is a hard gate.** Deliverables pass a scan for jargon, dangling references, missing units and missing denominators. Style advice would not survive a 6 a.m. reader; a gate does.

### 5. Document parsing is the necessary dirty work

Scans do not turn themselves into analysable text. `pipeline/` probes the text layer first; if absent, it dispatches to a vision model (optionally MinerU for complex tables), then self-checks, re-extracts failures, and **abstains rather than inventing** when it is unsure. Tables go into a Jupyter kernel for full recomputation with pandas/DuckDB. Skip this and everything downstream is hallucination.

### 6. No vendor lock-in on models or parsers

- **Models**: any OpenAI-compatible chat/completions endpoint. The shipped default is `qwen-max` for worker agents and `glm-4.6` for the host/root task (`config/models.example.json` also lists `deepseek-chat`); switching vendors is a config change, not a code change.
- **Vision**: scans are read by a vision model (the Qwen-VL / GLM-4V class), and its quality determines whether anything downstream can be checked at all.
- **Parsing**: complex tables can go through MinerU (`parse_engine=mineru`, needs `MINERU_API_BASE`); without it, the vision model emits structured text directly.

---

## Which work is worth delegating

One criterion: **does a human know what to look for but cannot read it all?**

| Work | Human | AI | Verdict |
|---|---|---|---|
| Find one clause or one odd signature among thousands of pages | doable, exhausting, easy to miss | reads everything, misses nothing | **best fit** |
| Recompute ledgers / settlements / attendance line by line; cross-table tie-outs | sampling by necessity | full population; catches the last cent | **best fit** |
| Compare every commitment (bid / contract / policy) against execution | too many clauses across too many documents | extract obligations, attach evidence per clause | **best fit** |
| Long, multi-round follow-ups with repeated material requests | context decays | the ledger persists | good fit |
| Interviews, physical inventory, reading the room | only humans | cannot | **not a fit** |
| Characterization, severity, whether to escalate, how to communicate | professional judgement | suggestions only | **human** |

In one line: **it reads what you cannot finish reading; it does not make the judgement you are accountable for.**

---

## Quickstart

### 1. See it run — zero config, no API key, no Jupyter

The engine ships a synthetic end-to-end test that runs the whole S1→S5 pipeline with a faux model on fabricated data.

```bash
npm install                          # postinstall applies two vendor patches (see patches/README.md)
npm test                             # version / contract / comment hygiene suites
node tests/flow2-e2e-v3.test.mjs     # synthetic full pipeline, no real data, no API calls
```

No `config/` files needed. The broader suite (`node tests/<name>.mjs`) additionally needs Python 3.12 with `pip install -r requirements.txt`; set `AUDIT_PYTHON` if your launcher is not `py -3.12` (Windows) / `python3` (POSIX).

### 2. Run a real engagement — bring your own endpoint

Real stage runs need **your own** OpenAI-compatible endpoint and a Jupyter channel. The cluster opens the Jupyter MCP channel at run start and is **fail-closed**, so these are hard prerequisites for *every* stage, not just analysis.

```bash
pip install -r requirements.txt
cp config/models.example.json config/models.json   # fill baseUrl / apiKey / model catalog
cp config/mcp.example.json    config/mcp.json      # fill JUPYTER_URL / JUPYTER_TOKEN

# a project workspace: project_profile/project_brief.md is the minimum intake
mkdir -p my_proj/project_profile my_proj/materials my_run
printf -- "- Audited entity: Example Trading Co.\n- Period: FY2024\n- Scope: procurement-to-payment compliance\n" \
  > my_proj/project_profile/project_brief.md

# acquire the scheduling lease, then run a stage
node scripts/pi-ctl.mjs bind --run-dir ./my_run --caller pi-main --flow-version flow-v2 --project-root ./my_proj
node scripts/flow2-s1.mjs --project-root ./my_proj --run-dir ./my_run --caller pi-main
```

Each stage stops at its human gate; approval and the next stage are explicit human actions. See `docs/onboarding.md` and `docs/普通Pi会话编排_详细解决方案.md` for the full stage/gate map; `scripts/cli.mjs` does single dispatches.

### 3. Stuck? Check these three first

| Symptom | Look at |
|---|---|
| Stage exits immediately | `config/models.json` / `config/mcp.json` present? Jupyter channel reachable? (fail-closed refuses to degrade) |
| Mojibake or Python not found | set `AUDIT_PYTHON`; Python child stdout must be UTF-8 (`PYTHONIOENCODING` is pinned by the engine) |
| A batch died mid-run | just re-run the same command (resume + idempotency); run `python tools/repair_memory.py <project>` to inspect the crash site first |

More in `docs/onboarding.md` → "常见坑".

---

## What a run produces

A project is a directory. After the stages run (and you approve each gate) it looks like this (figures are **synthetic** — see `examples/`):

```
my_proj/
├── project_profile/project_brief.md   # intake: entity / period / scope
├── materials/                         # source documents you provide
├── deliverables/                      # human-facing Word + Excel only
│   ├── 审计通知书.docx                 # notification
│   ├── 资料清单.xlsx                   # material request list
│   ├── 审计方案.docx                   # nine-chapter audit plan
│   ├── 审计程序明细.xlsx               # procedure detail
│   ├── 方案附表.xlsx                   # plan annexes
│   ├── 疑点清单.xlsx                   # suspicion register (four states)
│   ├── 核查清单.xlsx                   # check register (per procedure)
│   ├── 问题清单.xlsx                   # issue register, one row per issue
│   └── 审计发现.docx                   # narrative findings
├── analysis/
│   ├── 底稿/底稿_ISS-1_*.xlsx          # three-section workpapers (raw/process/conclusion)
│   ├── issues.json                    # machine-readable issue ledger (stable IDs)
│   └── evidence/                      # frozen source evidence bound to each finding
└── my_run/                            # run ledger, intermediate drafts, receipts
```

Every finding traces back to a workpaper and a frozen evidence file, and upward to the check entry, the suspicion and the procedure that raised it. Amounts are recorded amounts, not loss conclusions — characterization and sign-off stay with you.

---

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

---

## Repository map

```
src/                engine: host/dispatch, gates, issue register, evidence binding, deliverables, materialisation
scripts/            stage entry points (flow2-s1…s5), renderers, CLI, data engine (ae.py)
agents/             15 agent role contracts (frontmatter + instructions)
docs/sop/           methodology authority: playbook, gate list, workpaper & report specs, review protocol
docs/architecture/  diagrams and architecture decisions (pi-durable mapping, shared state, crash recovery)
规则层/              audit rule books (YAML, domain-specific check logic)
industry/           industry parameter layer (example benchmarks, thresholds, report structure)
pipeline/           document extraction engine (text-layer probe → VL/MinerU → quality self-check)
tools/              Python toolchain (readability scan, hallucination probe, obligation coverage, workpapers, renderers)
gates/              gate evidence protocol & prompt templates
tests/              self-contained test scripts + synthetic fixtures (TEST_ONLY)
patches/            audited vendor patches for pi-durable/chord 1.3.0 (+ byte-exact originals)
examples/           synthetic demo project (procurement reconciliation) + zero-config guide
```

What each directory is for, when to open it, and which file is the single source of truth: **[docs/repo-map.md](docs/repo-map.md)**.

---

## FAQ

**Do I need Jupyter just to try it?** No. The zero-config path (`npm test` + the synthetic end-to-end test) needs neither Jupyter nor an API key. Jupyter is only required for *real* stage runs, because the cluster opens the Jupyter MCP channel at run start and is fail-closed.

**Do I need MinerU?** No. MinerU is an optional enhanced parse layer for complex tables (`parse_engine=mineru`, needs `MINERU_API_BASE`). The default `parse_engine=none` extracts scans/images directly with your vision model. `paddle-vl` is a local offline fallback.

**Which model do I need?** Any OpenAI-compatible chat/completions endpoint (a vision-capable model for scanned documents). Put it in `config/models.json`; nothing is hard-coded to a vendor.

**Is it pip-installable / is there a CLI scaffold?** It is a git-clone-and-run cluster, not a PyPI package. Stages run via `node scripts/flow2-sN.mjs`; `scripts/cli.mjs` does single dispatches. There is no `create project` scaffolder — a project is just a directory with `project_profile/project_brief.md`.

**Windows or Linux?** Windows is the primary tested platform (`py -3.12`). Linux/macOS work via `AUDIT_PYTHON=python3` (less tested). Node ≥ 20 and Python 3.12 with `requirements.txt`.

**Does any real audit data ship with the repo?** No. Fixtures are synthetic (`TEST_ONLY`), rule-book case figures are synthetic examples, and the case study above keeps only aggregate statistics and method. Bring your own policy library and project data.

**Can it issue a formal report?** It produces the draft, the full evidence set and the workpapers. It cannot sign. Of the five gates, the last ones are human sign-off and sending the report to the audited entity for comment.

---

## Requirements

- Node.js ≥ 20
- Python 3.12 (`pip install -r requirements.txt`)
- An OpenAI-compatible chat/completions endpoint
- Optional: a Jupyter server + `jupyter-mcp-server` for the `audit-scientist` agent
- Optional: a MinerU-compatible parsing endpoint for scanned documents (`MINERU_API_BASE`)

**Status**: 1.0.0, extracted from production internal-audit practice. Runnable, but expect rough edges. Documentation is primarily Chinese; code comments are Chinese.

---

## Safety & scope

- This software assists **internal audit professionals**; it is not a substitute for professional judgment, and outputs are drafts until a human approves them.
- No real engagement data ships with the repo. Fixtures are synthetic or anonymized; rule-book case figures are synthetic examples.
- You are responsible for the confidentiality of any data you feed into your configured model endpoint.
- Machine gates check *whether the required work was done*, never *what the conclusion is*: characterization, severity and escalation belong to humans.

---

## License

MIT — see [LICENSE](LICENSE).

Third-party: `@earendil-works/pi-durable`, `pi-ai`, `chord` (MIT). Vendor patch originals in `patches/*.orig-1.3.0` are byte-exact copies of the MIT-licensed npm artifacts, kept for patch auditability.