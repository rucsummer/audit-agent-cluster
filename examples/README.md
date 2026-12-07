# Examples

All example data here is **synthetic** (`TEST_ONLY`) — fabricated suppliers, round-number
amounts, no real engagement. Two ways to see the cluster work:

## 1. Zero-config demo (no API key, no Jupyter)

The fastest path runs the full S1→S5 pipeline on fabricated data with a faux model:

```bash
npm install
node tests/flow2-e2e-v3.test.mjs
```

It uses the synthetic fixtures in `tests/fixtures/synthetic/` (procurement reconciliation +
property metering). Output lands in `tests/_artifacts/` (gitignored). This proves the engine,
gates, evidence binding, and report rendering end to end without any external service.

## 2. A documented project: `procurement-demo/`

A minimal synthetic audit project you can run against **your own** model endpoint:

```
procurement-demo/
├── project_profile/project_brief.md   # intake (synthetic entity / period / scope)
├── materials/                         # synthetic source CSVs
└── README.md                          # runbook + the expected finding
```

The data contains one deliberate anomaly: purchase order `PO-002` is recorded at **35.00** in
the ledger but only **15.00** was paid — a **20.00** difference the execution stage should
surface and bind to evidence. See `procurement-demo/README.md` for the run sequence and what
each gate approves.

> Real stage runs need `config/models.json` (your endpoint) and a Jupyter channel — see the
> root README "Run a real engagement". The demo data is tiny and synthetic; nothing here is
> confidential.