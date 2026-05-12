# HAI — Health Intelligence Platform
## Technical Audit & Source-of-Truth Reference
*Last updated: 2026-05-12*

---

## TABLE OF CONTENTS

1. [Overview](#overview)
2. [Architecture](#architecture)
3. [Feature Documentation](#feature-documentation)
4. [Scoring System](#scoring-system)
5. [Source Intelligence Layer](#source-intelligence-layer)
6. [Data & Availability](#data--availability)
7. [Legal & Liability](#legal--liability)
8. [Known Issues & Tech Debt](#known-issues--tech-debt)

---

## OVERVIEW

### What HAI Is

HAI (Health AI) is a personal health intelligence platform that helps people make better decisions about the food, supplements, beverages, and medications they consume daily.

**Plain English:** A user tells HAI what they eat and take. HAI cross-references that against real peer-reviewed science, flags concerning ingredients, scores everything against their personal health data (biomarkers, training style, goals), and tells them what to keep, swap, or avoid — with sources.

**Technical summary:** A Node.js/Express backend that orchestrates Claude Sonnet 4.6 with live web search across structured academic and regulatory databases, returning scored, sourced, research-grounded JSON — rendered in a single-file HTML/JS frontend with no framework dependencies.

### What the Platform Does

There are six distinct AI-powered capabilities:

| Capability | Entry Point | What It Does |
|---|---|---|
| Research Query | Research tab | Ask any health question; get ranked peer-reviewed studies with per-study protocols |
| Brand Lookup | Brands tab | Deep-dive analysis of any food/supplement/beverage against HAI General Score |
| Shopping List Tracker | Shopping List tab | Quick buy/avoid verdict for products with two-layer personal scoring |
| Supplement Stack Analyzer | My Health tab | Full stack analysis — redundancies, interactions, biomarker gaps |
| Lab Report Parser | My Health tab | Upload bloodwork PDF/image; extract structured biomarker values |
| Reformulation Checker | Brands tab | Three-layer check for formula changes on tracked brands |

---

### Current Build Status

**Complete and working:**
- All six API endpoints (query, brand-lookup, protocol-enhance, analyze-stack, parse-lab-report, check-reformulation, analyze-product)
- Two-layer scoring system (General Score + Personal Delta)
- Shopping List Tracker with full card rendering, re-analysis, alert detection
- Consider Instead block — two-section layout: Cleaner Alternative (product) + Evidence-Based Alternative (research-backed)
- sourceRouter.js — centralized source intelligence module
- Medicine product type — FDA label lookup, no scoring, healthcare disclaimer
- Functional category routing — distinguishes energy drinks vs. caffeinated sparkling water vs. pre-workout vs. sports drinks
- Reformulation checker with NIH DSLD + OFF + web search layers
- Lab report parser (PDF + image)
- Protocol enhancement engine
- Demo profile with real biomarkers wired into scoring

**In progress / partially built:**
- Source badge rendering in the frontend (sourceRouter integrated on backend; UI badges not yet wired)
- Auth hooks — all tier logic is stubbed with header-based trust; real auth not implemented

**Not yet built:**
- User accounts and authentication
- Server-side usage tracking (currently client-side + honor-system headers)
- Database persistence (Shopping List is in-memory per session; resets on page reload)
- Push notification delivery service (browser Notifications API wired; server delivery not)
- Paid tier upgrade flow ("coming soon" stub)

---

## ARCHITECTURE

### File Structure

```
demo/
├── server.js           Main Express server — all 7 API routes
├── sourceRouter.js     Source intelligence module — all external data routing
├── package.json        Node dependencies: express, @anthropic-ai/sdk, dotenv
├── .env                API keys (not committed) — ANTHROPIC_API_KEY, USDA_API_KEY, NCBI_API_KEY
├── AUDIT.md            This document
└── public/
    └── index.html      Entire frontend — ~3900 lines of vanilla HTML/CSS/JS (no framework)
```

There is no build step, no bundler, no React, no database. The server serves `index.html` as a static file and exposes a JSON API. Everything runs locally on Node.js.

### How the Frontend and Backend Communicate

The frontend makes standard `fetch()` POST requests to the Express API. All requests and responses are JSON. There is no WebSocket, no SSE streaming — each call is a complete request/response cycle.

**Request pattern:**
```
Browser → POST /api/[route] → Express → Claude API (web_search) → External APIs → JSON response → Browser renders
```

**Authentication (current stub):**
The frontend sends two custom headers with every request:
- `X-HAI-Tier: free|paid` — hardcoded to `'free'` in the frontend JS
- `X-HAI-Usage-Count: N` — weekly usage count from localStorage

The server reads these headers and enforces a 5-analysis/week limit for free tier. In production, these headers must be replaced with server-authoritative JWT session verification.

**Dev bypass:**
When `NODE_ENV=development` AND the request includes `X-Dev-Mode: true`, the tier limit is skipped server-side. The frontend only sends this header when `DEV_MODE = true` (hardcoded constant in `index.html`, line ~3420). Both conditions must be true — setting `DEV_MODE = true` in production serves no purpose since the server guard still requires `NODE_ENV=development`.

### All API Routes

#### `POST /api/query`
**What it does:** Answers a free-text health question with ranked peer-reviewed studies.

**Accepts:**
```json
{ "question": "string" }
```

**Flow:**
1. Calls `sr.fetchPubMed(question, 6)` via NCBI E-utilities to pre-fetch 6 real PMIDs
2. Injects those PMIDs as grounding context into the Claude prompt
3. Claude runs with `web_search` (max 4 uses) to find full study details
4. Returns structured JSON with `consensus_summary`, `evidence_quality`, and `studies[]`

**Returns:**
```json
{
  "consensus_summary": "string",
  "evidence_quality": "strong|moderate|mixed|limited",
  "studies": [{ "title", "journal", "year", "pmid", "source", "url", "evidence_tier", "key_finding", "protocol", "relevance_note", ... }]
}
```

**Limits:** `max_tokens: 4000`, `max_uses: 4`

---

#### `POST /api/brand-lookup`
**What it does:** Full General Score analysis of any named product. No personal layer — generic deep-dive.

**Accepts:**
```json
{ "name": "product name" }
```

**Flow:**
1. Fetches real ingredients from Open Food Facts (search.pl legacy endpoint)
2. Detects category (Food / Supplement / Beverage) from OFF category tags
3. Passes ingredients + category to Claude with the full 5-category General Score rubric
4. Claude searches NSF, USP, EWG, PubMed, Examine.com to score all 5 categories
5. Returns full `general_score` breakdown with per-category notes and supporting studies

**Returns:**
```json
{
  "product_name": "...",
  "product_type": "food|supplement|beverage",
  "general_score": { "total", "processing", "nutrients", "safety", "certifications", "research" },
  "score": 72,
  "grade": "B",
  "notes": "...",
  "studies": [...]
}
```

**Limits:** `max_tokens: 3000`, `max_uses: 5`

---

#### `POST /api/protocol-enhance`
**What it does:** Takes a study title + existing protocol steps; finds 2–3 complementary evidence-backed additions and checks for contradicting newer literature.

**Accepts:**
```json
{ "study_title": "...", "pmid": "...", "goal": "...", "steps": ["step1", "step2"] }
```

**Flow:**
1. Sends study context + existing steps to Claude
2. Claude searches Cochrane → Examine → PubMed for additive interventions (nothing already in the protocol)
3. Claude checks PubMed for post-publication contradicting evidence
4. Returns enhancements + optional `source_alert`

**Returns:**
```json
{
  "source_alert": null,
  "enhancements": [{ "intervention", "rationale", "form", "dosage", "pmid", "url", "study_title", ... }]
}
```

**Limits:** `max_tokens: 2500`, `max_uses: 5`

---

#### `POST /api/analyze-stack`
**What it does:** Analyzes a complete supplement stack — finds redundancies, interaction risks, and biomarker-driven gaps.

**Accepts:**
```json
{
  "stack": [{ "name": "Supplement Name", "dose": "500mg" }],
  "biomarkers": { "ferritin": 24, "testosterone": 620 }
}
```

**Flow:**
1. Claude searches Examine.com interaction pages, NIH ODS fact sheets, PubMed for each supplement pair
2. Scores the stack 0–100 with explicit per-factor breakdown (starting at 100, deductions/bonuses itemized)
3. Returns redundancies, interactions, and up to 3 biomarker-prioritized gaps

**Returns:**
```json
{
  "stack_score": 78,
  "grade": "B+",
  "summary": "...",
  "score_breakdown": [{ "factor", "impact", "type", "detail" }],
  "redundancies": [...],
  "interactions": [...],
  "gaps": [...]
}
```

**Limits:** `max_tokens: 3500`, `max_uses: 6`

---

#### `POST /api/parse-lab-report`
**What it does:** Accepts a base64-encoded PDF or image of a lab report and extracts numeric biomarker values.

**Accepts:**
```json
{ "fileBase64": "...", "mediaType": "application/pdf|image/jpeg|...", "fileName": "..." }
```

**Flow:**
1. Passes the file to Claude vision (PDF uses document block; images use image block)
2. Claude extracts numeric values only — no units, no ranges, no flags
3. Returns a flat biomarker object with standardized keys

**Returns:**
```json
{ "biomarkers": { "ferritin": 24, "testosterone": 620, ... }, "count": 12, "fileName": "..." }
```

**Supported biomarkers:** ferritin, hemoglobin, hematocrit, rbc, iron, tibc, transferrin_sat, vitamin_d, b12, folate, tsh, free_t3, free_t4, testosterone, dhea_s, cortisol, shbg, glucose, hba1c, insulin, triglycerides, hdl, ldl, total_cholesterol, apob, lpa, crp, homocysteine, uric_acid, alt, ast, ggt, albumin, egfr

**Limits:** `max_tokens: 1000`, no web_search (vision-only)

---

#### `POST /api/check-reformulation`
**What it does:** Three-layer check to detect whether a tracked brand has changed its ingredients since it was last verified.

**Accepts:**
```json
{ "brandId": "...", "brandName": "...", "storedIngredients": ["ingredient1", "ingredient2"] }
```

**Flow:**
1. **Layer 1 — NIH DSLD:** Searches DSLD v9 API for current label data
2. **Layer 2 — Open Food Facts:** Fetches current ingredients via `sr.fetchOFFProduct()` — returns `ingredients`, `lastModified` timestamp, and `offCode`
3. **Layer 3 — Claude web search:** Searches for official reformulation announcements (manufacturer site, ConsumerLab, LabDoor, NSF, credible health journalism). Reddit posts accepted only as pointers to official sources
4. Claude compares stored snapshot against live layers and returns a structured change report

**Returns:**
```json
{
  "changed": true,
  "confidence": "confirmed|likely|unconfirmed|no_change",
  "summary": "...",
  "changes": [{ "type", "ingredient", "was", "now", "significance" }],
  "source": "dsld|open-food-facts|manufacturer|...",
  "source_url": "...",
  "off_code": "...",
  "off_last_modified": 1234567890
}
```

**Limits:** `max_tokens: 1500`, `max_uses: 6`

---

#### `POST /api/analyze-product`
**What it does:** The Shopping List route. Fast, decision-focused two-layer scored verdict for any product. The most complex endpoint — runs the full two-layer scoring system with personal biomarker context, medicine detection, and alternative product lookup.

**Accepts:**
```json
{ "name": "product name" }
```

**Flow:**
1. Fetches ingredients, Nutri-Score, and NOVA from Open Food Facts (pre-analysis context)
2. If OFF returns data, those values are injected as `VERIFIED OFF DATA` in the prompt (Claude uses these directly rather than estimating)
3. Claude runs two-layer scoring (see Scoring System section) with user profile baked in
4. Response is parsed with brace-depth JSON extraction (handles large responses correctly)
5. If `product_type === 'medicine'`: calls `sr.getMedicineInfo()` from openFDA; suppresses scoring
6. If `personal_score.total < 65`: calls `sr.getAlternative()` to find Cleaner Alternative product
7. `evidence_based_alternative` is always populated by Claude for non-medicine products
8. Returns full scored item ready for Shopping List card rendering

**Returns:** See full JSON schema in the Scoring System section below.

**Limits:** `max_tokens: 8192`, `max_uses: 2`, `TIMEOUT_MS: 180,000ms`

**Why max_tokens is 8192 here but lower elsewhere:** The analyze-product response includes full ingredient lists (sometimes 30+ items), detailed score breakdowns, studies array, and evidence_based_alternative — all in one response. The lower 3000–4000 limits on other routes are appropriate because those responses are scoped to specific sections.

---

## FEATURE DOCUMENTATION

### Research Query

**What it does:** Converts any plain-English health question into a ranked set of peer-reviewed studies, each with key finding, effect size, study population, limitations, and a personalized relevance note connecting the finding to the user's specific biomarkers.

**Why built this way:** The pre-fetching of real PMIDs from NCBI E-utilities before the Claude call is a hallucination-reduction technique. Claude receives real article titles and IDs to anchor against; it then uses web_search to find full abstracts and details. Without this pre-seeding, Claude would occasionally confabulate PMIDs that look plausible but don't exist.

**Flow:**
1. User types a question in the Research tab search bar
2. Frontend sends `POST /api/query` with `{ question }`
3. Server calls NCBI E-utilities search (esearch.fcgi) to get up to 6 real PMIDs
4. Server calls NCBI E-utilities summary (esummary.fcgi) to get titles, journals, years
5. These are formatted into a context block injected into the Claude prompt
6. Claude runs with `web_search` (up to 4 uses) against Cochrane → PubMed → NIH ODS → Examine → GreenMedInfo in priority order
7. Claude returns structured JSON with `consensus_summary`, `evidence_quality`, and `studies[]`
8. Frontend renders each study as an expandable card with the source, evidence tier, protocol steps, and biomarker relevance note
9. User can pin a study (saved to `localStorage` under `hai:saved`) or click "Enhance Protocol" to trigger `POST /api/protocol-enhance`

**Known limitations:**
- If NCBI E-utilities is slow or rate-limited, the pre-fetch step returns empty and Claude proceeds without PMIDs — hallucination risk rises
- `NCBI_API_KEY` env variable is optional but raises rate limit from 3 req/s to 10 req/s; highly recommended for production

---

### Brand Lookup

**What it does:** Deep-dive General Score analysis of any named product — ingredients, NOVA, Nutri-Score, safety flags, certifications, and 3–5 supporting studies. No personal layer (doesn't factor in the user's biomarkers).

**Why built this way:** Separated from analyze-product intentionally. Brand Lookup is an exploratory tool — "tell me everything about this product." Analyze-product is a decision tool — "should I buy this?" They have different scopes, different prompts, and different response shapes.

**Flow:**
1. User searches a brand name in the Brands tab
2. Frontend sends `POST /api/brand-lookup`
3. Server fetches ingredients from Open Food Facts (search.pl)
4. Ingredients + detected category passed to Claude with full 5-category rubric
5. Claude searches certifications (NSF, USP, EWG, Informed Sport), PubMed, and Examine
6. Returns scored breakdown per category with per-category explanatory notes
7. Frontend renders as a detailed score card with source attribution

---

### Shopping List Tracker

**What it does:** The user's personal product tracker. Add any product, get a scored card showing: buy/avoid verdict, score (personal, not just general), personal delta explanation, red flags, Consider Instead (if score < 65), and a Re-analyze button to check for changes.

**Why built this way:** The buy/avoid decision needs both scores — the General Score tells you how good the product is in isolation; the Personal Delta tells you whether it's a good or bad fit for *this specific user* given their biomarkers and goals. A product scoring 72 (B) might drop to 52 (C+) for someone with a condition that one of its ingredients worsens.

**Consider Instead threshold:** Fires when `personal_score.total < 65`. This was chosen as the "consider" floor — if the product scores below "consider" for this user, show them something better.

**Re-analyze:** Calls `POST /api/analyze-product` again on the stored product name. `_detectChanges()` compares the new result against stored values and creates alerts if score changed ≥10 points, grade changed, verdict changed, or new red flags appeared.

**Data persistence:** `SHOPPING_LIST` is an in-memory JavaScript array. It is not persisted — page refresh clears it. (See Tech Debt.)

**Flow:**
1. User types product name → clicks "Add & Analyze"
2. Button disabled, showing "Analyzing…"
3. `POST /api/analyze-product` fires
4. Server runs OFF prefetch → Claude analysis → medicine/alternative branch → `res.json(data)`
5. Client receives response, constructs item object, unshifts into `SHOPPING_LIST`
6. `renderShoppingList()` generates card HTML from item object
7. Card shows: score header, verdict pill, personal delta pill, Relevant To You bar, notes, Consider Instead (if alt exists), red flag chips, Re-analyze button

---

### Consider Instead (Two-Section Layout)

**What it does:** When a product scores below 65 personal score, shows the user better options — both a real product alternative and a research-backed functional recommendation.

**Section 1 — Cleaner Alternative:**
A same-category product from USDA FoodData Central or Open Food Facts that is functionally equivalent but cleaner. For energy drinks: another energy drink with better Nutri-Score. For supplements: an alternative from NIH DSLD. Source lookup is live at analysis time — not a curated list.

**Section 2 — Evidence-Based Alternative:**
Claude's recommendation of the cleanest minimally-processed way to achieve the same functional benefit — backed by one cited study from the research hierarchy (Cochrane → PubMed → NIH ODS → Examine → GreenMedInfo). This is not a product recommendation — it is a behavioral or dietary recommendation grounded in evidence. Example: for Monster Energy, recommends black coffee citing a meta-analysis on caffeine's neurocognitive effects.

**Display logic:**
- Both sections visible when `item.alternative` exists (product found)
- Section 2 only when `item.evidence_based_alternative` exists but `item.alternative` is null
- Nothing rendered if both are null (score ≥ 65 or medicine product)

---

### Supplement Stack Analyzer

**What it does:** Takes the user's full supplement list and checks whether the stack as a whole is safe and optimized — not just individual products, but cross-supplement interactions and gaps.

**Why built this way:** Individual product scoring misses cross-supplement effects. Taking calcium and iron together absorbs 30–50% less iron. Taking zinc and copper competes for absorption. The stack analyzer looks at the whole picture.

**Score starts at 100:** Unlike the General Score (additive from 0), the stack score deducts from 100. This makes sense psychologically — a stack is assumed good until proven otherwise by specific findings.

**Biomarker integration:** The user's actual biomarker values drive gap identification. If ferritin is 24 ng/mL (below the 30 ng/mL athletic performance threshold) and the stack has iron but no Vitamin C, the gap card will specifically call out Vitamin C timing for non-heme iron absorption — not as a generic suggestion but tied to the user's specific deficit.

---

### Lab Report Parser

**What it does:** Converts a bloodwork PDF or photo into a clean JSON object of numeric biomarker values that can be used throughout the platform (to populate biomarker fields, drive personalized scoring, etc.).

**Why built this way:** Manual entry of 20+ biomarkers is a UX barrier. OCR solves it. Claude vision handles both text-based PDFs (which render character-by-character) and scanned image PDFs and photos of printed reports.

**Output is intentionally minimal:** Numbers only, no units, no reference ranges. The frontend stores raw numeric values and interprets them contextually per use case. Storing the unit and range would couple the parser to display logic.

---

### Reformulation Checker

**What it does:** Detects when a brand changes its formula. Checks NIH DSLD (authoritative supplement label database), Open Food Facts (crowdsourced, often faster), and web search for official announcements.

**Why three layers:** No single source is reliable alone. DSLD may lag months behind a reformulation. OFF may have the new formula uploaded by a community contributor. A manufacturer press release may announce it before either database is updated. Each layer catches different scenarios.

**Source trust hierarchy for web search:**
- Accepted as confirmation: manufacturer's own website/press release, ConsumerLab, LabDoor, NSF, Informed Sport, credible health journalism
- Accepted as pointer only: Reddit and forums (may direct to an official source — Claude fetches the official source before treating it as confirmed)
- Not accepted: personal blogs, unverified community posts

**OFF tracking additions:** `check-reformulation` now stores `off_code` (barcode) and `off_last_modified` (Unix timestamp of last OFF edit) on every result — the infrastructure to detect OFF-sourced reformulations by comparing timestamps between checks.

---

## SCORING SYSTEM

### Overview

Every product analyzed through `analyze-product` receives two scores:

1. **General Score (0–100):** How good is this product by universal health standards — regardless of who is buying it
2. **Personal Delta (−20 to +20):** How well does this product fit *this specific user* — given their biomarkers, goals, and training context

**Personal Total = General Score + Personal Delta (clamped 0–100)**

The grade and verdict are based on the Personal Total, not the General Score.

---

### Layer 1: General Score

Five categories. Weights differ by product type:

| Category | Food | Supplement | Beverage |
|---|---|---|---|
| Processing Level | 35 | 20 | 30 |
| Nutrient / Efficacy Profile | 25 | 25 | 25 |
| Ingredient Safety | 20 | 20 | 25 |
| Third-Party Certification | 10 | 15 | 10 |
| Research Flags | 10 | 20 | 10 |
| **Total** | **100** | **100** | **100** |

**Why beverage safety weight is higher (25 vs 20):** Beverages are consumed in volume and frequently — the dose of any flagged ingredient is typically higher than from a food serving.

**Why supplement research weight is higher (20 vs 10):** Supplements make specific efficacy claims. A food doesn't claim to boost testosterone; a supplement does. The research category penalizes unsupported claims and rewards products where the evidence actually backs the label dose.

---

#### Category 1: Processing Level (NOVA)

For food and beverage, uses the NOVA classification:

| NOVA Group | Description | Food Score | Beverage Score |
|---|---|---|---|
| NOVA 1 | Whole/minimal processing (fruit, vegetables, water, eggs) | 30–35 | 27–30 |
| NOVA 2 | Culinary ingredients (olive oil, salt, butter, flour) | 22–29 | 20–26 |
| NOVA 3 | Processed foods (canned fish, cheese, cured meats) | 12–21 | 12–19 |
| NOVA 4 | Ultra-processed (most packaged snacks, soft drinks, energy drinks) | 0–11 | 0–11 |

**`nova_confidence` field:**
- `"confirmed"` — NOVA group was in Open Food Facts VERIFIED DATA or product is unambiguously classifiable (e.g., a can of sparkling water with only water and CO2 is clearly NOVA 1)
- `"probable"` — Claude's best-fit classification; product could plausibly be one group either side
- `"contested"` — genuinely ambiguous (e.g., a sports drink with minimal processing but added electrolytes); explanation required in `nova_label`

**Why NOVA confidence matters:** NOVA was designed for population-level epidemiology, not individual products. A "clean" protein bar with whole food ingredients but manufactured via industrial extrusion is technically NOVA 4 — some would dispute that. The confidence field surfaces this ambiguity rather than hiding it.

For supplements, processing score reflects formulation transparency:
- Single ingredient, disclosed dose, named bioavailable form: 17–20
- Multi-ingredient, all doses listed: 12–16
- Proprietary blend with partial disclosure: 6–11
- No doses disclosed: 0–5

---

#### Category 2: Nutrient / Efficacy Profile

For food and beverage, uses the Nutri-Score A–E system:

| Nutri-Score | Description | Score Range |
|---|---|---|
| A | High fiber/protein, low sugar/saturated fat/sodium | 22–25 |
| B | Positive nutritional balance, minor negatives | 17–21 |
| C | Neutral — positives and negatives roughly balanced | 11–16 |
| D | Elevated sugar, saturated fat, or sodium | 5–10 |
| E | Strongly unfavorable nutritional profile | 0–4 |

**`data_quality` label:**
- `"Verified"` — Nutri-Score grade was present in Open Food Facts VERIFIED DATA (directly measured)
- `"Estimated"` — Claude computed from the ingredient list (no verified OFF Nutri-Score available)
- `"Unavailable"` — insufficient data to assign any band (e.g., OFF returned nothing and ingredients are not on label)

**Why this matters:** A "Verified" Nutri-Score is based on actual nutritional analysis of the product. An "Estimated" score is Claude's inference from the ingredient list — directionally correct but less precise. The label tells the user how much to trust the nutrient component of the score.

For supplements, this category scores efficacy instead of nutrition:
- ≥1 RCT or meta-analysis at the labeled dose, in bioavailable form: 20–25
- Correct form, but dose below the effective threshold from evidence: 12–19
- Evidence-backed ingredient, but in a poorly absorbed form: 6–11
- No human trial support at any dose: 0–5

---

#### Category 3: Ingredient Safety

Starts at the maximum (20 or 25). Deducts per flagged ingredient. Floors at 0. Sources: EWG Food Scores, PubMed toxicology, FDA GRAS database.

| Tier | Evidence Threshold | Deduction |
|---|---|---|
| 1 — Established risk | IARC Group 1 or 2A carcinogen, OR ≥2 RCTs showing harm at consumer doses | −8 |
| 2 — Replicated signal | 2+ consistent observational studies; EWG score 7–10 | −5 |
| 3 — Emerging concern | Single RCT or cohort harm signal, contested; EWG score 4–6 | −3 |
| 4 — Theoretical flag | Mechanistic or animal data only; EWG score 1–3 | −1 |

**Hard stop:** If any ingredient is an IARC Group 1 carcinogen (e.g., benzene, aflatoxin), the safety category score is forced to 0 and `hard_stop: true` is set — which also overrides the verdict to "avoid" regardless of total score.

**EWG note:** EWG (Environmental Working Group) is advocacy-based and applies a precautionary principle — it flags ingredients at lower confidence thresholds than regulatory bodies. The platform uses EWG scores as Tier 3/4 signals, not as definitive harm evidence. Claude is instructed to label EWG-sourced flags as advocacy-based.

---

#### Category 4: Third-Party Certification

Starts at 0. Each confirmed certification adds points up to the category maximum:

| Certification | Points | What It Verifies |
|---|---|---|
| NSF Certified for Sport | +4 | Banned substance testing; identity, purity |
| Informed Sport / Informed Choice | +4 | Batch-level prohibited substance testing |
| USP Verified | +3 | Identity, strength, purity, dissolution |
| Clean Label Project | +2 | Heavy metals and contaminant testing |
| USDA Organic (food only) | +2 | Agricultural standards |
| Non-GMO Project | +1 | Non-GMO verification |

**Important:** Claude is explicitly instructed to only count certifications it can confirm via a direct web search result. It does not assume certifications based on brand reputation.

---

#### Category 5: Research Flags

Starts at maximum (10 or 20). Deducts per finding from PubMed.

| Flag | Evidence Threshold | Deduction |
|---|---|---|
| Established inefficacy | ≥1 meta-analysis showing no effect at this dose | −5 |
| Replicated harm signal | ≥2 studies linking this product/combination to harm | −5 |
| Contradicted claim | Single RCT null result; mixed evidence overall | −3 |
| Misleading label | Claim made on label is not supported by the actual dose | −3 |
| Emerging concern | Single harm or null signal, contradicted by other evidence | −2 |

---

### Layer 2: Personal Delta

Four components. Sum is clamped to [−20, +20]. If the raw sum exceeds ±20, `delta_capped: true` is set and `delta_display` includes "maxed out" language.

**P1 — Biomarker Relevance (−10 to +10)**

Scores the product's ingredients against the user's specific lab values. For the demo profile: VO2max 52 mL/kg/min, HRV 68ms, Ferritin 24 ng/mL (low), Testosterone 620 ng/dL.

| Condition | Adjustment |
|---|---|
| Ingredient directly addresses a DEFICIENCY biomarker at this dose | +4 each (cap +8) |
| Ingredient supports a SUBOPTIMAL biomarker | +2 each (cap +6) |
| Ingredient worsens a flagged marker at this dose | −4 |
| Ingredient contraindicated for a flagged condition | −6 |
| Absorption conflict with a supplement for a flagged marker | −3 |

Example: Monster Energy received −6 on P1 because caffeine acutely suppresses HRV — a specifically flagged recovery biomarker for the demo user.

**P2 — Goal Alignment (−6 to +6)**

Scores against the user's stated focus areas: Recovery & HRV, Longevity, Cognitive Performance, Body Composition.

| Condition | Adjustment |
|---|---|
| ≥2 ingredients with RCT evidence for stated goal | +4 |
| 1 ingredient with RCT evidence for stated goal | +2 |
| Neutral | 0 |
| Ingredients actively oppose goal | −3 |
| Product is categorically misaligned | −6 |

**P3 — Training Context (−4 to +4)**

Scores against the user's training profile: functional fitness athlete, strength/conditioning/endurance, 5x/week.

| Condition | Adjustment |
|---|---|
| Timing AND composition optimal for training phase | +4 |
| Composition matched to training phase | +2 |
| Neutral | 0 |
| Counterproductive for training | −2 |
| Banned substance risk for sport | −4 |

**P4 — Dietary Flags (−10 to 0)**

| Condition | Adjustment |
|---|---|
| User-flagged intolerance in product | −5 |
| Hidden animal derivatives (if vegan/vegetarian) | −5 |
| User-flagged allergen in product | −10 |

---

### Grade and Verdict Table

Based on `personal_total`:

| Personal Total | Grade | Verdict |
|---|---|---|
| 85–100 | A | recommend |
| 75–84 | B+ | recommend |
| 65–74 | B | consider |
| 50–64 | C+ | avoid |
| 35–49 | C | avoid |
| < 35 | D or F | avoid |

**Hard stop override:** If any ingredient triggers `hard_stop: true` (IARC Group 1 carcinogen), verdict is forced to "avoid" regardless of total score.

---

## SOURCE INTELLIGENCE LAYER

### What sourceRouter.js Is

`sourceRouter.js` is a standalone Node.js module that owns all decisions about where data comes from. Every API route requires it (`const sr = require('./sourceRouter')`). The intent is that adding a new data source means editing one file — nothing in `server.js` changes.

It exports:
- `SOURCES` — registry of every external source with credibility metadata
- `ROUTING_CHAINS` — ordered priority lists per claim type
- `SUBCATEGORY_CFG` — functional category keyword filters (for alternative product matching)
- `OFF_CHAINS` — per-category OFF fallback chains
- `prompt.*` — prompt fragment builders that inject source routing instructions into Claude prompts
- `tagSource()` — wraps any data object with `_source` metadata
- `detectConflicts()` — identifies when two sources give opposing signals on the same ingredient
- Direct API fetchers: `fetchPubMed`, `fetchOFFProduct`, `fetchUSDAAlternative`, `fetchNIHDSLDAlternative`, `fetchOFFAlternative`, `getMedicineInfo`, `getAlternative`

---

### Source Registry

Every source has: tier (1=highest), access type, domain, credibility label, bias label, and notes.

| Source | Tier | Access | Credibility | Bias | Notes |
|---|---|---|---|---|---|
| Cochrane Library | 1 | web_search | highest | none | Systematic reviews; supersedes individual PubMed studies |
| NIH DSLD | 1 | API | high | none | 90k+ US supplement labels; authoritative ingredient+dose data |
| FDA NDC Directory | 1 | API | highest | regulatory | National Drug Code; authoritative for all US drug products |
| FDA Label Database | 1 | API | highest | regulatory | Full label text: active ingredients, warnings, indications |
| NSF International | 1 | web_search | highest | none | NSF Certified for Sport; most rigorous third-party cert |
| USP Verified | 1 | web_search | highest | none | Identity, strength, purity, performance |
| FDA GRAS | 1 | web_search | high | regulatory | Generally Recognized As Safe database for food additives |
| PubMed / NCBI | 2 | API | high | none | NCBI E-utilities; set NCBI_API_KEY for 10 req/s |
| NIH ODS | 2 | web_search | high | government | Vitamin/mineral fact sheets with UL and RDA values |
| EWG Food Scores | 2 | web_search | moderate | advocacy-based | Additive safety ratings; precautionary principle |
| USDA FoodData Central | 2 | API | high | none | Free API; large US branded foods database |
| ConsumerLab | 2 | subscription | high | none | Subscription only; limited access |
| Informed Sport | 2 | web_search | high | none | Batch-tested for prohibited substances |
| Nutritionix | 1 | API | high | none | US branded food database; requires API key (not yet integrated) |
| Examine.com | 3 | web_search | moderate | none | Evidence-graded ingredient summaries; no API yet |
| Open Food Facts | 3 | API | moderate | crowdsourced | Always filter countries_tags=en:united-states |
| Clean Label Project | 3 | web_search | moderate | none | Heavy metals and contaminant testing |
| Yuka | 3 | web_search | moderate | none | Reference scores only; no official API |
| GreenMedInfo | 4 | web_search | moderate | natural-leaning | Natural interventions underrepresented in PubMed |

---

### Source Priority Chains by Claim Type

**Research & efficacy:**
`Cochrane → PubMed → NIH ODS → Examine → GreenMedInfo`

**Ingredient safety:**
`NIH DSLD → EWG → PubMed → FDA GRAS`

**Certifications:**
`NSF → USP → Informed Sport → Clean Label Project`

**Product data by type:**
- Food: `USDA FoodData Central → Open Food Facts`
- Supplement: `NIH DSLD → USDA FoodData Central → Open Food Facts`
- Beverage: `USDA FoodData Central → Open Food Facts`
- Medicine: `FDA NDC Directory → FDA Label Database`

**Alternative product lookup by type:**
- Food/Beverage: `USDA FoodData Central → Open Food Facts (same category, US-filtered)`
- Supplement: `NIH DSLD → Open Food Facts`
- Medicine: returns `null` — no alternatives for medicine products

---

### Source Tagging

`tagSource(sourceId, data)` wraps any data object returned from an external source with a `_source` metadata block:

```json
"_source": {
  "id": "usda_fdc",
  "label": "USDA FoodData Central",
  "tier": 2,
  "credibility": "high",
  "bias": null
}
```

This enables the frontend to display credibility context alongside any sourced data — e.g., showing "EWG (advocacy-based)" next to an EWG flag, or "USDA FoodData Central" next to a recommended alternative.

**Important:** The frontend currently checks `alt._source?.id === 'usda_fdc'` (not `alt.source`). The old `alt.source` field was removed when sourceRouter was introduced. Any code checking the old pattern will silently fail to show source links.

---

### Conflict Detection

`detectConflicts(claims[])` takes an array of study/claim objects (each with `source`, `ingredient`, `score_impact`, `finding`) and returns:

```json
{
  "hasConflicts": true,
  "conflicts": [{
    "ingredient": "caffeine",
    "sources": [
      { "source": "pubmed", "impact": "positive", "finding": "..." },
      { "source": "ewg",    "impact": "negative", "finding": "..." }
    ],
    "summary": "Conflicting evidence on caffeine: pubmed says positive; ewg says negative"
  }]
}
```

This is designed for future UI use — surfacing "experts disagree on this ingredient" badges. It is not currently called in any active flow but is exported and ready.

---

### Prompt Builders

`sr.prompt.research({ supplements, interactions })` — injects the full source routing chain for research claims into a Claude prompt. Routes: Cochrane first, then PubMed, then NIH ODS (if `supplements: true`), then Examine (if `supplements` or `interactions`), then GreenMedInfo. Every route in the platform that returns study data uses this.

`sr.prompt.safety()` — injects EWG → PubMed → FDA GRAS routing for ingredient safety claims.

`sr.prompt.certifications()` — injects NSF → Informed Sport → USP → Clean Label Project routing for certification verification.

`sr.prompt.productData(type)` — returns the correct source chain string for a given product type. Used in prompt text where Claude needs to know where to look for product data.

`sr.prompt.studySchema()` — returns the standard study JSON schema fragment. Ensures consistent study structure across all routes that return studies.

---

## DATA & AVAILABILITY

### US Market Filter

All Open Food Facts queries include `countries_tags=en:united-states`. This filter:
- Reduces irrelevant international products
- Reduces the chance of returning products with non-US formulations
- Is applied to both the alternative product search (`fetchOFFAlternative`) and the product info fetch (`fetchOFFProduct`)

USDA FoodData Central is US-only by design — all products in the Branded Foods database are US market products.

NIH DSLD is US-only — it covers supplement labels registered in the United States.

### Functional Category Identity Enforcement

When looking for an alternative product, three layers of filtering ensure the returned product is genuinely in the same functional category as the original:

**Layer 1 — Claude assigns `functional_category_tag`:**
Claude identifies the product's functional subcategory using a strict taxonomy with specific brand examples per category. This prevents category bleed at the classification stage:

| Tag | Products | Key Distinguisher |
|---|---|---|
| `en:energy-drinks` | Monster, Red Bull, Bang, Celsius, Ghost | ≥100mg caffeine/serving, marketed for energy/performance |
| `en:caffeinated-sparkling-water` | BUBBL'R, Sparkling Ice +Caffeine, Hiball | Caffeine-added sparkling water, hydration-forward, typically <100mg |
| `en:pre-workout-drinks` | C4 Ultimate, Nitraflex, Total War | Sport-specific ergogenic, often >150mg caffeine + performance stack |
| `en:sports-drinks` | Gatorade, BODYARMOR, Liquid IV, LMNT | Electrolyte/hydration-focused; caffeine not primary function |

**Layer 2 — `SUBCATEGORY_CFG` keyword filters on USDA results:**
Each category has `requireAny` (product name must contain at least one term) and `excludeAny` (product name must not contain any of these). Applied after USDA search, before returning a candidate.

**Layer 3 — Same filters applied to OFF results:**
The identical `requireAny`/`excludeAny` filters are applied to OFF candidates in `fetchOFFAlternative`. This prevents OFF's looser categorization from returning a product that passes the category tag but would fail keyword identity (e.g., BUBBL'R appearing in `en:energy-drinks` results because a contributor tagged it incorrectly).

### Fallback Chain When Primary Sources Return No Results

**For alternative product lookup:**
1. USDA FoodData Central (primary — exact category match + keyword filters)
2. Open Food Facts (fallback — same OFF_CHAINS category, Nutri-Score A first, then B, US-filtered, keyword-filtered)
3. If both return null: `alternative` field is null on the response; Section 1 (Cleaner Alternative) does not render; Section 2 (Evidence-Based Alternative) still renders (it comes from Claude, not a database lookup)

**For product info (ingredients/NOVA/Nutri-Score):**
1. Open Food Facts (pre-analysis prefetch via `search.pl`)
2. If OFF returns 503 or non-JSON: Claude falls back to web_search to find the actual ingredient list
3. If ingredients unavailable anywhere: Claude notes "Not found in Open Food Facts — use web_search to find the real ingredient list"

**For research (PubMed pre-seeding):**
1. NCBI E-utilities esearch → esummary → real PMIDs
2. If NCBI fails or returns empty: Claude proceeds with web_search only (no pre-seeded PMIDs)

---

## LEGAL & LIABILITY

### Disclaimer Language

**Medicine card disclaimer (Shopping List):**
> "⚕ For medical products, consult your healthcare provider before making substitutions."

This appears on every medicine-type product card. It is rendered in place of the full scoring card — medicine products display FDA label data only, no score, no verdict, no alternative.

### Why Medicine Is Treated Differently

Any OTC drug, prescription drug, or FDA-regulated medical product (Advil, Tylenol, Zyrtec, NyQuil, Ozempic, Adderall) is detected at the `analyze-product` step. When Claude assigns `product_type: "medicine"`:

1. Scoring is suppressed entirely — no General Score, no Personal Delta, no grade, no verdict
2. `sr.getMedicineInfo()` calls the openFDA drug label API to retrieve: active ingredients, purpose, indications, warnings, NDC number
3. The frontend renders a distinct purple card with FDA label data only
4. The disclaimer appears prominently on the card
5. No "Consider Instead" section is shown for medicine products

**Why this design:** The scoring system is built for nutritional and supplement products. Applying food-product scoring logic to a drug (e.g., penalizing Tylenol for artificial additives) would produce meaningless and potentially misleading scores. Drug efficacy, safety, and substitution decisions require clinical context that the platform is not designed to provide.

### Where Other Liability Language Should Go (Not Yet Built)

For production, the following disclaimers are needed but not yet in the build:
- Site-wide "not medical advice" footer
- Research tab caveat: "HAI surfaces scientific literature for educational purposes. Consult a healthcare provider before changing your health routine."
- Stack analyzer caveat: "Supplement interactions shown are based on available research and may not reflect your individual clinical situation."

### Dev Bypass Scope

The developer bypass (`DEV_MODE` + `NODE_ENV=development` + `X-Dev-Mode: true` header) skips:
- Weekly usage limits on the client side
- Weekly usage limits on the server side (the 5-analyses/week free tier gate)

It does **not** bypass:
- API authentication (ANTHROPIC_API_KEY is still required)
- Any data validation
- The medicine detection logic
- The alternative lookup logic

The server-side gate requires **both** `process.env.NODE_ENV === 'development'` and the `X-Dev-Mode` header. Setting `DEV_MODE = true` in a production environment has no effect on the server — the `NODE_ENV` check prevents it.

---

## KNOWN ISSUES & TECH DEBT

### Active Bugs

**1. analyze-product response time (intermittent timeout)**
- **Symptom:** Button stays in "Analyzing…" state; server logs show timeout at 180,000ms
- **Root cause:** Claude with `web_search` + `max_uses: 2` + `max_tokens: 8192` can exceed 180s during peak API load
- **Workaround:** Retry — most requests complete well within 180s; timeouts are API latency spikes
- **Proper fix:** Either reduce `max_tokens` (but 8192 is required for full ingredient lists + EBA) or implement streaming response with progressive rendering

**2. Double server run on first Shopping List analysis**
- **Symptom:** Server logs show two `[analyze-product] score X` lines for a single user-initiated request
- **Root cause:** Unknown — likely a double submit in the frontend before the button's disabled state registers, or browser preflight behavior
- **Impact:** Doubled API usage; second result overwrites first (both are equivalent if the same product)
- **Proper fix:** Add a request deduplication key or AbortController to cancel the previous in-flight request when a new one starts

**3. Open Food Facts returning 503 intermittently**
- **Symptom:** `[sourceRouter/OFF] non-JSON for en:energy-drinks status: 503` in logs
- **Root cause:** OFF's v2 API occasionally returns HTTP 503 (Service Unavailable) under load
- **Impact:** Cleaner Alternative section may not render even when a valid alternative exists
- **Mitigation:** Retry logic with exponential backoff (not yet implemented); fallback to USDA is already in place

### Auth Stubs

Every location where real authentication is needed has a `// TODO [AUTH HOOK]` comment. Summary:

| Location | File | What needs replacing |
|---|---|---|
| `USER_TIER` constant | `index.html:3278` | Hardcoded `'free'`; must come from server session |
| `DEV_MODE` constant | `index.html:3420` | Hardcoded `true`; must be `false` in production |
| Usage tracking | `index.html:3283–3313` | localStorage-based; must be server-side per user ID (Redis INCR with weekly TTL) |
| `X-HAI-Tier` / `X-HAI-Usage-Count` headers | `index.html:3433` | Client-provided; never trust for billing in production |
| Server tier check | `server.js:722` | Reads client headers; must read from JWT/session |
| Notifications permission | `index.html:3622` | Gated on `USER_TIER === 'paid'`; needs real tier from auth |

### localStorage Needs Database Replacement

| `localStorage` key | What's stored | When it needs a DB |
|---|---|---|
| `hai:usage` | Weekly usage count + ISO week key | When user accounts exist (usage must be server-authoritative) |
| `hai:saved` | Pinned study objects | When users need cross-device sync |
| Shopping List | In-memory JS array (not even localStorage) | Immediately — currently resets on every page reload |

**Shopping List persistence is the highest priority:** The data is currently held in a JavaScript variable (`let SHOPPING_LIST = []`). It is not saved anywhere. Closing or refreshing the tab loses everything. There are `// TODO: load from database` and `// TODO: persist to database` comments at the relevant locations in `index.html`.

### Feature Stubs

**Source badges on product cards:**
`sourceRouter.js` tags every data object with `_source.id`, `_source.label`, `_source.tier`, `_source.credibility`, and `_source.bias`. This metadata is returned to the frontend on every API response. The frontend does not yet render these badges — there are no source attribution chips on study cards, score breakdown rows, or certification entries.

**Upgrade flow:**
The "Upgrade to Pro" button in the free tier limit banner calls `showToast('Upgrade flow coming soon — stub for auth integration')`. No Stripe or payment integration exists.

**ConsumerLab integration:**
ConsumerLab appears in the SOURCES registry but is marked `access: 'subscription'`. Claude may surface snippets indexed by search engines, but cannot verify freshness. Full integration requires a ConsumerLab API subscription.

**Nutritionix:**
Listed in SOURCES as tier 1 for product data (US branded food database), requires an API key. Not yet used in any route — USDA FoodData Central fills the same role for free. Nutritionix would provide more granular nutritional data if integrated.

### Code TODOs (by file)

**`server.js`:**
- Line 722: `// TODO [AUTH HOOK]: replace with real auth`
- Line 709: Full auth hook comment block explaining exactly how to replace header-based trust with JWT/session

**`index.html`:**
- Line 3273: `// TODO [AUTH HOOK]: Replace USER_TIER with the value from your auth session`
- Line 3320: `// TODO: load from database when auth is implemented`
- Line 3325: `// TODO: persist to database when auth is implemented`
- Line 3348: `// ║  Gate this behind USER_TIER === 'paid'...`
- Line 3622: `// TODO [AUTH HOOK]: swap tier check for real user tier when auth is live`
- Line 588: `<!-- Shown when USER_TIER === 'paid' — TODO [AUTH HOOK]: toggle via real tier -->`

---

*End of audit. This document reflects the build state as of 2026-05-12.*
