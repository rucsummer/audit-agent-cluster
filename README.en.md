# audit-agent-cluster

An AI-native multi-agent audit cluster. The goal: AI carries out the bulk of internal audit work — document parsing, audit planning, procedure execution, working-paper preparation, findings drafting. Auditors keep three decisions: approving the plan and procedures, characterizing the findings, issuing the report.

> Humans decide, agents prepare.

Orchestration runs on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).

> 中文文档：[README.md](README.md)（methodology, playbook and rule books are in Chinese）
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

- [The work: how a special audit actually runs](#the-work-how-a-special-audit-actually-runs)
- [The handover: which roles take which stages](#the-handover-which-roles-take-which-stages)
- [The evidence: results from one real engagement](#the-evidence-results-from-one-real-engagement)
- [The implementation](#the-implementation)
- [Tooling and knowledge bases](#tooling-and-knowledge-bases)
- [What to hand it](#what-to-hand-it)
- [Quickstart](#quickstart)
- [What a run produces](#what-a-run-produces)
- [Configuration](#configuration-environment)
- [FAQ](#faq)
- [Safety & scope](#safety--scope)
- [License](#license)

---

## The work: how a special audit actually runs

A special audit engagement follows one line:

```
initiation → audit notification → material request list → collect materials
  → read and analyse → audit plan and detailed procedures → execute procedures
  → suspicion register → verify each suspicion (more materials / interviews / inventory)
  → check register → confirmed issues enter the issue register
  → merge, distil, root-cause → audit findings → discuss with the audited entity → report
```

Four properties of this line decide where AI fits:

1. **The workload is heavy.** Reading a thousand pages, recomputing ledgers line by line, comparing clauses across documents — all of it is labour-intensive.
2. **The binding constraint is the miss rate.** A small clause, an odd signature, one unreconciled amount can hide on the one page nobody reached. Humans can finish the reading; they cannot guarantee full coverage.
3. **The quality discipline is strict.** A suspicion is not a problem — verification resolves it as confirmed, disproved, or insufficient evidence. Problems must be merged and distilled before they become findings, and every finding must trace back to source documents and audit evidence.
4. **Conclusions belong to professional judgement.** Characterization, severity, reporting wording and communication stay with auditors; AI supplies facts, evidence and suggested characterizations only.

The first two properties are where AI is strong; the last two are the boundaries it must respect. The cluster is designed around exactly this split.

---

## The handover: which roles take which stages

The cluster assigns each stage to a dedicated agent role and moves the work forward the way a real audit does:

| Original human work | Owning role | Output |
|---|---|---|
| Read materials, run analysis | Extraction & data-analysis roles | Full-text corpus, structured tables, cleaned datasets |
| Notification, material list, plan and procedures | Planning writers | Notification, material list, nine-chapter plan, procedure detail, plan annexes |
| Execute procedures, raise and verify suspicions | Execution roles | Suspicion register (four states), check register (per-procedure conclusions) |
| Confirm issues, build working papers, merge and distil | Evidence & workpaper roles | Issue register, three-section workpapers (raw/process/conclusion), frozen evidence packs |
| Draft findings and the report | Reporting role | Narrative findings, draft report |

Auditors keep two core decision points: approving the plan and procedures, and characterizing the findings. Together with notification issuance, report review and result communication, that makes five human gates; work continues only after each approval, with machine gates policing everything in between.

AI-native means the agents decide how to proceed on their own — no human clicks next. Sampling rules, full-population triggers and obligation anchoring are pre-set in role contracts and the playbook; policy grounds are retrieved live from a policy library and MCP tools. The final output is the full set of Word/Excel audit documents, ready for the archive.

---

## The evidence: results from one real engagement

An IT service-outsourcing billing compliance audit at one group company, spanning 16 months. The evidence set was close to 1,500 pages, about ninety percent of it image-only scans requiring vision-model reading.

| Dimension | Result |
|---|---|
| Runtime | 60+ hours across several rounds; every interruption resumed in place, no full restart |
| Checks | 270: 143 confirmed, 16 disproved, 19 pending verification, 92 held open for missing evidence |
| Audit problems | 17, all upheld under item-by-item human review — zero false positives |
| Coverage | All seven or eight problems the audit team expected were covered; the rest were additions the team had not raised |

One concrete case: the bid package contained a 170-plus-row compliance/deviation table transcribing staged-settlement and written-confirmation obligations, buried in a thousand pages of imagery where a human pass would take days and miss things. The cluster extracted it into a structured obligation list, reconciled it against each settlement period, and found the client's confirmation block blank on every row — the obligation existed, the confirmation control never operated. That became the "settlement confirmation control failed" finding.

> The case keeps scale and method only: no entity names, no exact period, no personnel, no clause text, no amounts. All fixtures and rule-book figures in this repository are synthetic (`TEST_ONLY`).

---

## The implementation

### 1. Engine: pi-durable

A 60-hour, multi-thousand-page, tens-of-thousands-of-calls engagement cannot be a single prompt or a single script. The engine supplies four persistence and recovery capabilities:

| Engine mechanism | Where it lands |
|---|---|
| SQLite persistence + commit-before-show | every dispatch is persisted before returning; a dead process reopens and recovers |
| `requestId` idempotency + `resume()` | re-run the same command to continue; replay never double-books |
| Per-dispatch conversation | one agent crashing does not contaminate another; no shared context bleed |
| Native usage accounting | token/cost per run in `budget-telemetry.jsonl` |

Two measured upstream defects (the lazy-materialisation path, duplicated replay entries) are mitigated by audited patches; `patches/` keeps byte-exact originals, and `npm install` applies them. Read `patches/README.md` before bumping the engine.

### 2. Document parsing

The parsing pipeline is organized as classification → two engine layers → two quality-gate layers.

Classification and routing: born-digital PDFs are extracted from the text layer with PyMuPDF at zero model cost; office documents go through MarkItDown with a fallback chain, and xlsx/xls files over 5 MB take a fast path that reads cells directly; scans and images enter the vision engine matrix; corrupted, encrypted and other types are marked skipped.

Scans and images are split into two orthogonal layers:

- **Parsing layer (L1+)** produces structured markdown. An optional MinerU service (about 13 s/page measured) is used when configured; if unreachable it falls back automatically to a local PaddleOCR-VL engine as the offline backup. When disabled, the comprehension layer extracts directly.
- **Comprehension layer (L2)** produces semantic-field JSON. With parsing enabled, a text model reads the L1 markdown into fields; with parsing disabled, a vision model extracts directly through a multi-level fallback chain (whole volume → batches → single page).

Quality gates come in two layers:

- **Layer 1** (on by default for every run): each parsed table passes deterministic internal-anchor validation — total-versus-item reconciliation, identifier check digits, sequence continuity, per-row product identities, unit sanity — all executed as deterministic code rather than LLM self-assessment. Failed tables trigger bounded high-DPI/rotation re-extraction; if still failing, fields are marked abstain/low_confidence for human review instead of silently landing in the corpus.
- **Layer 2** (closed loop during verification): when verification finds an extraction disagreeing with its source, the affected page/table/coordinates are re-extracted precisely, then re-validated by an independent second pass; unresolved cases go to manual entry within bounded rounds.

Operationally, the manifest resumes by file fingerprint, repaired artefacts are protected from re-parsing by default, outputs are written atomically, sources stay read-only, and every field carries a source_ref lineage (source file, extraction channel, page/batch) for downstream traceability. Extraction accuracy is the precondition for everything downstream.

### 3. Dispatch and scoped authority

The host dispatches tasks into each agent's isolated conversation; 15 agents are scoped into execution, writing, review and record-keeping roles. Read-only roles are write-restricted by `src/guard.mjs`: `verifier` may only write `verification/`, `qa-gatekeeper` only `qa/`, and bash writes are intercepted too. A reviewer cannot modify another role's artefacts — enforced in code, not by convention.

### 4. Quality gates

Machine gates are fail-closed: completeness checks, evidence-binding validation, human-readability scans (jargon, dangling references, units, denominators), hallucination probes, obligation-coverage reconciliation. Any failure blocks delivery. Every finding binds to real source rows/clauses and frozen evidence; an independent `verifier` recomputes from the ledger without seeing the producer's reasoning, so fabricated clause numbers or unreconciled amounts are rejected. Human-readable deliverables are rendered from the machine-readable ledger; agents never write report files by hand.

### 5. No vendor lock-in on models or parsers

Any OpenAI-compatible chat/completions endpoint works; switching vendors is a change to `config/models.json` only. Scanned documents require a vision-capable model. MinerU is an optional enhanced parse layer; `paddle-vl` covers offline scenarios.

> Architecture decisions: [docs/architecture/](docs/architecture/). Directory guide: [docs/repo-map.md](docs/repo-map.md).

---

## Tooling and knowledge bases

Beyond models, the cluster ships three tool classes and three knowledge layers: models judge, tools execute, knowledge grounds the judgement.

### Tools

- **Jupyter kernel channel (`jupyter-mcp`)**: the execution environment for data analysis. Ledger, settlement and attendance tables are never estimated by the model — they go into the kernel for full-population recomputation with pandas/DuckDB, with formulas and results on record. The channel is a hard prerequisite for every stage: the cluster opens it fail-closed at run start and aborts if it cannot connect.
- **Document parsing pipeline (`pipeline/`)**: the scan-to-text layer described above.
- **Rendering & verification toolchain (`tools/`)**: Word/Excel deliverables are rendered from the machine ledger; additional scripts cover readability scans, hallucination probes, obligation-coverage reconciliation and workpaper generation — the execution components of the machine gates.

### Knowledge bases

| Layer | Contents | Location | Purpose |
|---|---|---|---|
| Methodology | Audit playbook, gate list, workpaper & report specs, review protocol | `docs/sop/` | Working rules: sampling, full-population triggers, obligation anchoring |
| Rule books | Domain-specific check logic (YAML) | `规则层/` | Machine-readable audit rules per domain |
| Policy & experience | Company policy library, industry parameters, past experience | `AUDIT_POLICY_KB_DIR`, `AUDIT_EXPERIENCE_VAULT`, `industry/` | Characterization support: clause comparison, industry benchmarks, prior lessons |

Knowledge is not memorized by the models. Agents retrieve on demand (policy search, clause classification, industry parameters); when retrieval fails they state the missing grounds honestly instead of inventing them. The policy and experience libraries are supplied by the user — no real engagement data ships with the repository.

---

## What to hand it

The test: a human knows what to look for but cannot read it all.

| Work | Human | AI | Verdict |
|---|---|---|---|
| Find one clause or one odd signature among thousands of pages | doable, exhausting, easy to miss | full coverage | best fit |
| Recompute ledgers / settlements / attendance line by line; cross-table tie-outs | sampling by necessity | full population | best fit |
| Compare every commitment (bid / contract / policy) against execution | too many clauses across too many documents | structured obligations with evidence per clause | best fit |
| Long, multi-round follow-ups with repeated material requests | context decays | state persists, resume in place | good fit |
| Interviews, physical inventory, reading the room | only humans | cannot | not a fit |
| Characterization, severity, whether to escalate, how to communicate | professional judgement | suggestions only | human |

---

## Quickstart

### 1. See it run — zero config, no API key, no Jupyter

```bash
npm install                          # postinstall applies two vendor patches (see patches/README.md)
npm test                             # version / contract / comment hygiene suites
node tests/flow2-e2e-v3.test.mjs     # synthetic full pipeline: faux model, fabricated data, S1→S5
```

### 2. Run a real engagement — bring your own endpoint

Real stage runs need your own OpenAI-compatible endpoint and a Jupyter channel, opened fail-closed at run start as a hard prerequisite for every stage:

```bash
pip install -r requirements.txt
cp config/models.example.json config/models.json   # fill baseUrl / apiKey / model catalog
cp config/mcp.example.json    config/mcp.json      # fill JUPYTER_URL / JUPYTER_TOKEN

mkdir -p my_proj/project_profile my_proj/materials my_run
printf -- "- Audited entity: Example Trading Co.\n- Period: FY2024\n- Scope: procurement-to-payment compliance\n" \
  > my_proj/project_profile/project_brief.md

node scripts/pi-ctl.mjs bind --run-dir ./my_run --caller pi-main --flow-version flow-v2 --project-root ./my_proj
node scripts/flow2-s1.mjs --project-root ./my_proj --run-dir ./my_run --caller pi-main
```

Each stage stops at its human gate; approval and the next stage are explicit human actions. See `docs/onboarding.md` for the full stage/gate map; `scripts/cli.mjs` does single dispatches.

### 3. Stuck? Check these three first

| Symptom | Look at |
|---|---|
| Stage exits immediately | `config/models.json` / `config/mcp.json` present? Jupyter channel reachable? (fail-closed refuses to degrade) |
| Mojibake or Python not found | set `AUDIT_PYTHON`; Python child stdout is pinned to UTF-8 |
| A batch died mid-run | re-run the same command (resume + idempotency); run `python tools/repair_memory.py <project>` to inspect the crash site first |

---

## What a run produces

A project is a directory (figures are synthetic — see `examples/`):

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

Every finding traces back to a workpaper and a frozen evidence file, and upward to the check entry, the suspicion and the procedure that raised it. Amounts are recorded amounts, not loss conclusions; characterization and sign-off stay with you.

---

## Configuration (environment)

| Variable | Purpose | Default |
|---|---|---|
| `AUDIT_MODELS_CONFIG` / `AUDIT_PROVIDER` / `AUDIT_DEFAULT_MODEL` | model endpoint and default worker model | `config/models.json` / `default` / `default/qwen-max` |
| `AUDIT_ROOT_MODEL` | host/root task model ref | built-in default |
| `AUDIT_MCP_CONFIG` | MCP config with `jupyter-mcp` entry | `config/mcp.json` |
| `AUDIT_POLICY_KB_DIR` / `AUDIT_EXPERIENCE_VAULT` | policy / experience library roots (prompts degrade honestly when unset) | unset |
| `AUDIT_PYTHON` | Python launcher | `py -3.12` (win) / `python3` |
| `MINERU_API_BASE` | MinerU parsing endpoint (optional) | unset → parse layer off |
| `CONSOLE_DIR` | external dashboard sync (optional) | unset → skipped |

Requirements: Node ≥ 20, Python 3.12 (`pip install -r requirements.txt`), any OpenAI-compatible endpoint (vision-capable model for scans). Jupyter and MinerU are optional.

Keys are read at runtime into memory only; `config/models.json`, `config/mcp.json` and `config.json` are gitignored and never committed.

**Status**: 1.0.6, extracted from production internal-audit practice. Runnable, but expect rough edges. Documentation and code comments are primarily Chinese.

---

## FAQ

**Do I need Jupyter / MinerU just to try it?** Neither. The zero-config path (`npm test` + synthetic end-to-end test) needs no API key and no Jupyter. Jupyter is required only for real stage runs (fail-closed at run start); MinerU is an optional enhanced parse layer, with the vision model extracting directly otherwise and `paddle-vl` as the offline fallback.

**Which model do I need?** Any OpenAI-compatible chat/completions endpoint (a vision-capable model such as Qwen-VL / GLM-4V for scanned documents), configured in `config/models.json`.

**Is it pip-installable / is there a CLI scaffold?** It is a git-clone-and-run cluster, not a PyPI package. Stages run via `node scripts/flow2-sN.mjs`; `scripts/cli.mjs` does single dispatches. There is no `create project` scaffolder — a project is just a directory with `project_profile/project_brief.md`.

**Windows or Linux?** Windows is the primary tested platform; Linux/macOS work via `AUDIT_PYTHON=python3` (less tested).

**Does any real audit data ship with the repo?** No. Fixtures are synthetic (`TEST_ONLY`); the case study keeps only aggregate statistics and method. Bring your own policy library and project data.

**Can it issue a formal report?** It produces the draft and the full evidence set; it cannot sign. Final sign-off and sending the report to the audited entity for comment remain human steps.

---

## Safety & scope

- This software assists internal audit professionals; it does not replace professional judgement, and outputs are drafts until a human approves them.
- No real engagement data ships with the repo. Fixtures are synthetic or anonymized; rule-book case figures are synthetic examples.
- You are responsible for the confidentiality of any data you feed into your configured model endpoint.
- Machine gates check whether the required work was done, never what the conclusion is: characterization, severity and escalation belong to humans.

---

## License

MIT — see [LICENSE](LICENSE).

Third-party: `@earendil-works/pi-durable`, `pi-ai`, `chord` (MIT). Vendor patch originals in `patches/*.orig-1.3.0` are byte-exact copies of the MIT-licensed npm artifacts, kept for patch auditability.
