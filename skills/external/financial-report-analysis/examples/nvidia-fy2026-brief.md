# NVIDIA FY2026 Annual Report -- Research Brief (Methodology v1.1)

> **One-liner**: FY2026 revenue $215.9B (+65%), net income $120.1B (+65%), operating cash flow $102.7B, gross margin 71.1% (including a one-time $4.5B H20 charge). Despite "the strongest earnings in history", the real things to watch are: **the $95.2B supply-chain commitments, $22.3B non-marketable equity investments, and 22%/14% customer concentration**.
> This is a sample output produced by the financial-report-analysis skill.

---

## Executive Summary

- **Industry position**: the absolute leader in global AI infrastructure. Moat = CUDA ecosystem + system-level integration (GPU+CPU+networking+rack) + annual iteration + supply-chain lock-in (the $95.2B commitment is essentially "capacity preemption").
- **Growth essence**: Data Center +68% (89.7% of revenue); demand shifting from training to inference/agentic AI; "selling chips" has fully evolved into "selling AI factories" — networking revenue +199% is the strongest marginal signal.
- **Core view**: near-to-mid term remains supply & customer CapEx driven (not a traditional inventory cycle); long-term risk is not GPU substitution per se, but ASIC eroding inference increment + effective exit from China.
- **Investment profile**: top-tier earnings quality, but valuation already prices in extremely high persistence; **ROE ~101% is flattered by buybacks shrinking equity — use ROIC, not ROE**.

## Financial & Operating Verification

| Metric | FY2026 | FY2025 | YoY | Implication |
|---|---:|---:|---:|---|
| Revenue | $215.94B | $130.50B | +65% | Blackwell ramp |
| Gross margin | 71.1% | 75.0% | -3.9pct | ~2.1pct from H20 charge; ~73%+ ex-charge |
| Operating margin | 60.4% | 62.4% | -2.0pct | Still very high |
| Net margin | 55.6% | 55.8% | -0.2pct | Strong operating leverage |
| Net income | $120.07B | $72.88B | +65% | — |
| Operating cash flow | $102.72B | $64.09B | +60% | OCF ≈ NI, high earnings quality |
| Data Center revenue | $193.7B | $115.2B | +68% | 89.7% of total |
| Diluted EPS | $4.90 | $2.94 | +67% | — |

**Segments**: Data Center +68% / Gaming +41% / Pro Visualization +70% / Automotive +39%.

**Balance sheet highlights (Jan 25, 2026)**: total assets $206.8B; cash+securities $62.6B; AR $38.5B (+67%); inventory $21.4B (+112%); goodwill $20.8B (+302%, acquisition-related); non-marketable equity securities $22.3B (+557%); debt ~$8.5B (low-rate); shareholders' equity $157.3B; **inventory purchase & long-term supply/capacity commitments $95.2B**.

## Business Model & Moat

- **Model**: hardware (GPU/systems) + software (AI Enterprise/NIM paid licenses) + ecosystem (CUDA switching costs) — triple monetization.
- **Customer mix**: FY2026 two direct customers = 22%/14% (FY2025: 12%/11%/11%) — **concentration rising, a double-edged sword**.
- **Value chain position**: highest-value-add layer (design + system integration + ecosystem); foundry (TSMC/Samsung), HBM (SK Hynix/Micron/Samsung), assembly (Hon Hai/Wistron/Fabrinet) outsourced.
- **Moat essence**: 20-year CUDA accumulation + NVLink/NVSwitch vertical + InfiniBand/Spectrum-X horizontal + rack-level delivery; extremely high switching costs.

## Product Cycle & Growth Engines

- **Blackwell**: FY2026 Data Center mainstay; $11B in first large quarter (FY2025Q4) → contributed the majority of Data Center revenue in FY2026 (floor estimate $96.8B; company does not disclose separately).
- **Rubin (Vera Rubin)**: volume shipment expected 2H FY2027; company claims up to 4x fewer GPUs for MoE training and up to 10x lower cost per token; includes NVLink 6, HBM4, Spectrum-6.
- **Roadmap**: Blackwell Ultra → Rubin → Rubin Ultra (2027) → Feynman (2028); annual iteration normalized.
- **Three incremental directions**: inference industrialization (agents/long-context), sovereign AI (note: 10-K states government purchase intentions are often non-binding), physical AI (Jetson/DRIVE/Omniverse).

## Risk & Valuation Framework

| Risk variable | Current signal | Impact |
|---|---|---|
| Cloud CapEx | Two direct customers 22%/14%, concentration rising | Customer cuts → rapid revenue/order swings |
| China export controls | **Effectively foreclosed from China's data center market** (10-K language); H20 licenses produced only ~$60M revenue | Smaller TAM + competitor ecosystems growing |
| ASIC substitution | TPU/Trainium/MTIA/Maia investment continues | Hits high-volume inference first, not necessarily frontier training |
| **Supply chain / inventory** | Inventory $21.4B (+112%) + **$95.2B purchase & supply commitments** | Double-edged: capacity lock vs huge write-down risk on demand pullback (H20 $4.5B precedent) |
| **Investment portfolio** | Non-marketable equity $22.3B (+557%); Groq $13B license; OpenAI in negotiation | Illiquid, mark-down risk; OpenAI deal not guaranteed |
| Product transition | Blackwell → Rubin | Yield/pricing/customer acceptance volatility |
| Valuation compression | Growth already priced in | Any miss in growth or margin → correction |

## Deep Checks (methodology increment)

### 1. Ratio spectrum
| Dimension | Metric | Value | Assessment |
|---|---|---|---|
| Margin | Gross / Net | 71.1% / 55.6% | Far above 30% floor |
| Efficiency | Total asset turnover | ~1.36x | High (asset-light + fast) |
| Efficiency | AR turnover | ~7.0x (52 days) | Good |
| Efficiency | Inventory turnover | ~4.0x (92 days) | **Slowing** (Blackwell stocking, watch) |
| Solvency | Current / Quick | 3.91 / 3.24 | Very healthy |
| Solvency | Debt-to-assets | 23.9% | Far below 45% reference |
| Solvency | Interest coverage | ~500x | Negligible debt pressure |
| Return | ROE (period-end) | 76.3% (avg ~101.5%) | **Flattered by buybacks** |
| Return | **ROIC** | ~72.6% (period-end) | **The core true-return metric** |
| Return | ROIC vs WACC | 72.6% vs ~10-12% | Enormous excess return, truly profitable |

### 2. ROE 3-way decomposition
**ROE ≈ Net margin 55.6% × Turnover 1.36 × Leverage 1.31 ≈ 99-101%**
- Profits come from **product margin** (most stable model) — healthy.
- But leverage is artificially raised by $40.4B buybacks; **use ROIC 72.6% as the reference**.

### 3. Cash flow 8-class
Operating **+** ($102.7B) / Investing **−** (-$52.2B) / Financing **−** (-$48.5B) → **mature-healthy type (operating self-sufficiency + investing expansion + debt paydown/buyback)**. Financing negative mainly due to $40B buybacks + dividends — active capital return, high quality.

### 4. Fraud five-gate check
| Gate | Check | Result |
|---|---|---|
| ① Audit opinion | PwC unqualified (incl. ICFR) | ✅ Trustworthy |
| ② Red flags | Rich ($62.6B) but low debt ($8.5B, low rate) — not high-interest borrowing; AR +67% in step with revenue +65%; **inventory +112% & goodwill +302% (acquisition) need notes review** | ⚠️ Three items to keep tracking |
| ③ Business sense | Revenue-AR match, stable expense ratios, no "goods selling well but raw materials not" contradictions | ✅ No obvious conflict |
| ④ Regulatory inquiry | Not disclosed in 10-K | ✅ None seen |
| ⑤ Motivation | No deterioration in operations/cash chain/integrity | ✅ Low |

**Conclusion: high credibility; but "inventory $21.4B + $95.2B commitments + $22.3B non-marketable equity" are three latent write-down points.**

## Tracking Checklist

1. **Data**: Data Center revenue QoQ & networking share (faster than compute?); gross margin holding 74-75%; inventory turnover recovering
2. **Events**: Rubin fall ramp & GB customer deployments; cloud CapEx growth & AI service revenue; China license progress (H200 revenue?); Groq integration; OpenAI deal closing
3. **Validation**: $95.2B commitments realization & impairment testing; $22.3B non-marketable equity valuation (incl. one-time Intel gain ~$9B); customer concentration trend

## Conclusion

NVIDIA FY2026 is "top-tier fundamentals + three structural risks": ROIC 72.6% makes it one of the most profitable tech companies globally; Blackwell→Rubin handoff + networking value uplift can sustain mid-term growth. But **risk/reward has shifted from "will the technology work" to three quantifiable variables: customer CapEx returns, the safety margin of $95.2B supply commitments, and the mark-down exposure of $22.3B private investments**. Track with a "revenue—margin—CapEx—customer concentration" framework rather than GPU shipment counts.

---

*This is a sample output for demonstration. Source data: NVIDIA FY2026 Form 10-K (fiscal year ended Jan 25, 2026). Not investment advice.*
