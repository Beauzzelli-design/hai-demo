// override:true ensures .env always wins, even if ANTHROPIC_API_KEY is already
// set (empty) in the shell environment — which happens when the var is exported
// but unset in the current shell session.
require('dotenv').config({ path: require('path').join(__dirname, '.env'), override: true });
const express = require('express');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn('\n⚠️  No ANTHROPIC_API_KEY found. Copy .env.example to .env and add your key.\n');
}

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY || 'missing'
});

// ── Source intelligence — all routing, fetchers, and tagging live here ────────
const sr = require('./sourceRouter');


// Demo profile — in production this comes from the user's account
const DEMO_PROFILE = {
  name: 'Beau',
  training: 'Functional fitness athlete — strength, conditioning, and endurance. Trains 5x per week.',
  focus_areas: ['Recovery & HRV', 'Longevity', 'Cognitive Performance', 'Body Composition'],
  biomarkers: 'VO2max: 52 mL/kg/min (elite range), HRV: 68ms (good), Ferritin: 24 ng/mL (low — below the 30 ng/mL athletic performance threshold), Testosterone: 620 ng/dL (normal mid-range)'
};

// ── QUERY ENDPOINT ─────────────────────────────────────────────────────────
// Called by the Research Query view. Makes a live call to Claude with web
// search enabled, which searches PubMed for real peer-reviewed studies.
app.post('/api/query', async (req, res) => {
  const { question } = req.body;
  if (!question) return res.status(400).json({ error: 'Question is required' });

  // Pre-fetch structured PubMed summaries via NCBI E-utilities to ground the prompt.
  // Claude still uses web_search to find details/abstracts; these PMIDs reduce hallucination.
  const pubmedHits = await sr.fetchPubMed(question, 6);
  const pubmedContext = pubmedHits.length
    ? `\nRecent PubMed papers on this topic (real PMIDs — analyse these and find their full details):\n` +
      pubmedHits.map(p => `  [PMID ${p.pmid}] "${p.title}" — ${p.journal} (${p.year})`).join('\n') + '\n'
    : '';

  const prompt = `You are a health research engine. The user asks: "${question}"

User profile: ${DEMO_PROFILE.training}
Biomarkers: ${DEMO_PROFILE.biomarkers}
Focus areas: ${DEMO_PROFILE.focus_areas.join(', ')}
${pubmedContext}
${sr.prompt.research({ supplements: true })}

Return ONLY a valid JSON object. No markdown. Start with { and end with }.

{
  "consensus_summary": "2-3 sentences synthesizing the weight of evidence across all sources, noting if sources disagree",
  "evidence_quality": "strong|moderate|mixed|limited",
  "studies": [
    {
      "title": "exact study title",
      "journal": "journal name",
      "year": 2024,
      "pmid": "12345678",
      "source": "pubmed|cochrane|greenmedinfo|examine",
      "url": "direct URL to this study — pubmed.ncbi.nlm.nih.gov/PMID for PubMed; cochranelibrary.com full review URL for Cochrane; examine.com/supplements/X for Examine; direct page URL for others",
      "evidence_tier": "meta-analysis|rct|cohort|observational|mechanistic",
      "sample_size": "n=XXX",
      "duration": "X weeks or months",
      "population": "who was studied",
      "key_finding": "1-2 sentence plain language finding",
      "effect_size_description": "small|moderate|large|not reported",
      "effect_size_detail": "specific numbers if available",
      "limitations": "the single most important limitation",
      "funding_type": "government|industry|academic|foundation|undisclosed",
      "funding_detail": "specific funder if disclosed",
      "replication_status": "well-replicated|preliminary|single-study|mixed",
      "is_actionable": true,
      "protocol": ["Step 1", "Step 2", "Step 3"],
      "relevance_note": "one sentence connecting to the user's specific biomarkers or training profile"
    }
  ]
}

Ordering rule: Cochrane results first, then PubMed RCTs, then PubMed cohort/observational, then GreenMedInfo, then Examine summaries.`;

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4000,
      tools: [{
        type: 'web_search_20250305',
        name: 'web_search',
        max_uses: 4
      }],
      messages: [{ role: 'user', content: prompt }]
    });

    // Extract the final text block (appears after any tool_use blocks)
    let jsonText = '';
    for (const block of response.content) {
      if (block.type === 'text') {
        jsonText = block.text;
      }
    }

    // Pull JSON out of the response (handles any stray text)
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.status(500).json({ error: 'Could not parse research results — try rephrasing your question.' });
    }

    const data = JSON.parse(jsonMatch[0]);
    res.json(data);

  } catch (error) {
    console.error('Query error:', error.message);
    if (error.status === 401) {
      return res.status(401).json({ error: 'Invalid API key. Check your .env file.' });
    }
    res.status(500).json({ error: error.message });
  }
});

// ── BRAND LOOKUP ENDPOINT ──────────────────────────────────────────────────
// 1. Searches Open Food Facts for real product ingredients
// 2. Passes ingredients to Claude with web search to score against PubMed
app.post('/api/brand-lookup', async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Product name is required' });

  // Step 1 — fetch from Open Food Facts (ingredients only — preserve user's product name)
  let ingredientText = '';
  let offFoundName = '';
  let category = 'Food';

  try {
    const offUrl = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(name)}&json=1&page_size=3&fields=product_name,ingredients_text,categories_tags`;
    const offRes = await fetch(offUrl);
    const offData = await offRes.json();
    const product = offData.products && offData.products[0];
    if (product) {
      offFoundName = product.product_name || '';
      ingredientText = product.ingredients_text || '';
      const cats = (product.categories_tags || []).join(' ').toLowerCase();
      if (cats.includes('supplement') || cats.includes('vitamin')) category = 'Supplement';
      else if (cats.includes('beverage') || cats.includes('drink')) category = 'Beverage';
      else category = 'Food';
    }
  } catch (e) {
    console.warn('Open Food Facts fetch failed:', e.message);
  }

  // Step 2 — score with Claude using the two-layer General Score rubric
  // (brand-lookup is a generic deep-dive; no personal layer since it has no user context)
  const scoringPrompt = `You are HAI's scoring engine. Apply the HAI General Score to this product.

PRODUCT: "${name}"
${offFoundName && offFoundName.toLowerCase() !== name.toLowerCase() ? `Open Food Facts matched: "${offFoundName}" — use ingredients below but keep product name as "${name}"` : ''}
INGREDIENTS: "${ingredientText || 'Not found in Open Food Facts — use web_search to find the real ingredient list'}"
DETECTED CATEGORY: ${category}

PRODUCT TYPE: Detect and use "food", "supplement", or "beverage" to choose weights:
  FOOD:       processing(35) nutrients(25) safety(20) certs(10) research(10)
  SUPPLEMENT: processing(20) efficacy(25)  safety(20) certs(15) research(20)
  BEVERAGE:   processing(30) nutrients(25) safety(25) certs(10) research(10)

━━━ CATEGORY 1: PROCESSING LEVEL ━━━
NOVA 1 (whole/minimal): food 30-35, bev 27-30 | NOVA 2 (culinary ingredients): food 22-29, bev 20-26
NOVA 3 (processed): food 12-21, bev 12-19 | NOVA 4 (ultra-processed): food 0-11, bev 0-11
Supplement: single disclosed ingredient 17-20 | multi disclosed 12-16 | prop blend partial 6-11 | no doses 0-5
nova_label: "NOVA X — confirmed|probable|contested"

━━━ CATEGORY 2: NUTRIENT/EFFICACY PROFILE ━━━
Food/bev — Nutri-Score band: A=22-25, B=17-21, C=11-16, D=5-10, E=0-4
data_quality: "Verified" (from OFF data) | "Estimated" (from ingredients) | "Unavailable"
Supplement — efficacy profile: RCT at labeled dose 20-25 | under-dosed 12-19 | wrong form 6-11 | no evidence 0-5

━━━ CATEGORY 3: INGREDIENT SAFETY (EWG methodology) ━━━
Start at max. Deduct per flag. Search ewg.org for ingredient-level scores.
Tier 1 established risk (IARC 1/2A or ≥2 RCTs showing harm): −8 | Tier 2 replicated signal: −5
Tier 3 emerging concern (single RCT, contested): −3 | Tier 4 theoretical (animal/mechanistic): −1
hard_stop: true if IARC Group 1 carcinogen → score = 0

━━━ CATEGORY 4: CERTIFICATIONS ━━━
Search nsf.org, usp.org, informed-sport.com, cleanlabelproject.org.
NSF/Informed Sport: +4 each | USP: +3 | Clean Label Project: +2 | USDA Organic: +2 | Non-GMO: +1

━━━ CATEGORY 5: RESEARCH FLAGS ━━━
Start at max. Search PubMed. Deduct:
Established inefficacy (meta-analysis, no effect at this dose): −5
Replicated harm: −5 | Contradicted claim: −3 | Misleading label: −3 | Emerging concern: −2

${sr.prompt.research({ supplements: true })}

${sr.prompt.certifications()}

Return ONLY valid JSON. No markdown. Start with { end with }.

{
  "product_name": "clean formatted product name",
  "product_type": "food|supplement|beverage",
  "category": "${category}",
  "ingredients": ["ingredient with dose if known"],
  "certifications": [],
  "badge": null,
  "general_score": {
    "total": 72,
    "processing": { "score": 24, "max": 35, "nova_group": 3, "nova_confidence": "confirmed|probable|contested", "nova_label": "NOVA 3 — probable", "note": "one sentence" },
    "nutrients":   { "score": 15, "max": 25, "band": "C", "data_quality": "Verified|Estimated|Unavailable", "note": "one sentence" },
    "safety":      { "score": 18, "max": 20, "flags": [{ "ingredient": "name", "tier": 3, "deduction": -3, "note": "reason", "hard_stop": false }], "note": "one sentence" },
    "certifications": { "score": 4, "max": 10, "found": [], "note": "one sentence" },
    "research":    { "score": 8, "max": 10, "flags": [], "note": "one sentence" }
  },
  "score": 72,
  "grade": "B",
  "notes": "2-3 sentence plain-language summary",
  "why_scored": "1-2 sentences on primary scoring drivers",
  "studies": [
    {
      "ingredient": "specific ingredient",
      "title": "exact PubMed title",
      "journal": "journal name",
      "year": 2023,
      "pmid": "12345678",
      "source": "pubmed|examine|nsf|usp|consumerlab",
      "url": "direct URL",
      "evidence_tier": "meta-analysis|rct|cohort|observational|mechanistic",
      "finding": "1-2 sentence finding",
      "score_impact": "positive|negative|neutral",
      "score_impact_reason": "one sentence"
    }
  ]
}

grade: 85-100=A | 75-84=B+ | 65-74=B | 50-64=C+ | 35-49=C | <35=D/F
score = general_score.total
badge: null | "Proprietary Blend" | "Undisclosed Doses" | "Artificial Additives" | "Clean Label"
Include 3-5 studies that most directly drove the score.`;

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 3000,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
      messages: [{ role: 'user', content: scoringPrompt }]
    });

    let jsonText = '';
    for (const block of response.content) {
      if (block.type === 'text') jsonText = block.text;
    }

    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ error: 'Could not score product — try again.' });

    const data = JSON.parse(jsonMatch[0]);
    data.product_name = name; // always preserve the user's original search name
    if (!Array.isArray(data.certifications)) data.certifications = [];
    // Normalize top-level score for backwards-compatible renderers
    if (data.general_score?.total != null) data.score = data.general_score.total;
    res.json(data);

  } catch (error) {
    console.error('Brand lookup error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── PROTOCOL ENHANCE ENDPOINT ─────────────────────────────────────────────
// Takes a saved protocol and finds complementary interventions from PubMed.
// Also flags if any newer literature contradicts the source study.
app.post('/api/protocol-enhance', async (req, res) => {
  const { study_title, pmid, goal, steps } = req.body;
  if (!study_title) return res.status(400).json({ error: 'study_title is required' });

  const prompt = `You are HAI, a health intelligence engine. A user is actively following this protocol:

Source study: "${study_title}" (PMID: ${pmid || 'unknown'})
Goal: "${goal || 'general health optimization'}"
Current protocol steps: ${(steps || []).join(' | ')}

Your job has two parts.

${sr.prompt.research({ supplements: true })}

COMPLEMENTARY INTERVENTIONS → Use the source routing above. Cochrane first, then Examine, then PubMed.

ALERT CHECK → Search pubmed.ncbi.nlm.nih.gov for studies published after the source study (PMID: ${pmid || 'unknown'}) that strongly support OR contradict its main finding.

PART 1 — Find 2 to 3 complementary interventions that peer-reviewed literature supports for this same goal. These must be ADDITIVE — do not repeat anything already in the protocol steps above. Think broadly: co-factors that improve absorption, lifestyle interventions, or synergistic nutrients backed by RCT or meta-analysis evidence.

For example:
- If the protocol is about iron/ferritin, consider: Vitamin C timing, hepcidin-lowering strategies, avoiding absorption blockers, or EPO-supporting nutrients like B12/folate.
- If the protocol is about sleep/HRV, consider: light exposure timing, temperature, or adaptogens.
- If about VO2max, consider: Zone 2 training specifics, beetroot/nitrates, heat adaptation.

Always return 2–3 enhancements. Do not return an empty array.

PART 2 — Flag any studies that contradict or meaningfully update the source study's finding.

Return ONLY a valid JSON object. No markdown. Start with { and end with }.

{
  "source_alert": null,
  "enhancements": [
    {
      "intervention": "Vitamin C (Ascorbic Acid)",
      "rationale": "one sentence: why this complements the existing protocol goal",
      "form": "specific form recommended and why",
      "dosage": "specific dose, timing, and notes",
      "pmid": "real PubMed PMID or null",
      "url": "direct URL — cochranelibrary.com full review URL, pubmed.ncbi.nlm.nih.gov/PMID, or examine.com/supplements/X",
      "study_title": "exact study title",
      "journal": "journal name",
      "year": 2023,
      "source": "cochrane|examine|pubmed",
      "evidence_tier": "meta-analysis|rct|cohort|observational|mechanistic",
      "ingredient_key": "clean ingredient name for brand matching, e.g. Vitamin C"
    }
  ]
}

source_alert should be null if no contradicting evidence found, or a string like:
"A 2024 meta-analysis in Sleep Medicine Reviews (PMID: XXXXXXXX) found that [finding] — review your protocol."

Ordering rule: Cochrane enhancements first, then PubMed RCTs, then Examine summaries.
CRITICAL: Always include 2–3 enhancements with genuine peer-reviewed backing. Return an empty enhancements array only if you genuinely cannot find any relevant literature after searching all three sources.`;

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 2500,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
      messages: [{ role: 'user', content: prompt }]
    });

    let jsonText = '';
    for (const block of response.content) {
      if (block.type === 'text') jsonText = block.text;
    }

    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ error: 'Could not generate enhancements — try again.' });

    res.json(JSON.parse(jsonMatch[0]));
  } catch (error) {
    console.error('Protocol enhance error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── SUPPLEMENT STACK ANALYZER ─────────────────────────────────────────────
// Checks the user's full supplement stack for redundancies, interactions,
// and gaps given their specific biomarkers. Uses PubMed web search.
app.post('/api/analyze-stack', async (req, res) => {
  const { stack, biomarkers } = req.body;
  if (!stack || stack.length < 1) return res.status(400).json({ error: 'Stack is empty' });

  const stackList = stack.map(s => `${s.name}${s.dose ? ' — ' + s.dose : ''}`).join('\n');
  const bioStr = Object.entries(biomarkers || {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ') || 'none provided';

  const prompt = `You are HAI, a clinical nutrition intelligence engine. Analyze this supplement stack.

CURRENT STACK:
${stackList}

USER BIOMARKERS: ${bioStr}

Perform a rigorous 3-part analysis using the best available source for each type of question. You have web search — use it intelligently:

${sr.prompt.research({ supplements: true, interactions: true })}

REDUNDANCIES & INTERACTIONS → Use Examine.com first (interaction pages), fall back to NIH ODS and PubMed.
BIOMARKER GAPS → NIH ODS (ods.od.nih.gov) first for clinical thresholds + repletion doses, then Examine.com.
PERFORMANCE GAPS → Examine.com for effect-size summaries, PubMed for a specific RCT PMID.
MECHANISM CITATIONS → PubMed for a real PMID whenever backing a specific claim.
  Search: "pubmed.ncbi.nlm.nih.gov [mechanism] [supplement] RCT" or "pubmed.ncbi.nlm.nih.gov [supplement] interaction"

CLINICAL INTERACTION SEVERITY → If a caution or avoid interaction exists, check naturalmedicines.therapeuticresearch.com or the NIH ODS drug-interaction pages to confirm severity before flagging.

Return ONLY a valid JSON object. No markdown. Start with { and end with }.

{
  "stack_score": 78,
  "grade": "B+",
  "summary": "2-3 sentences: overall assessment, top strength, top concern of this stack",
  "score_breakdown": [
    {
      "factor": "Starting baseline",
      "impact": 100,
      "type": "neutral",
      "detail": "All stacks start at 100 before adjustments."
    },
    {
      "factor": "Synergy: Magnesium + Vitamin D",
      "impact": 5,
      "type": "bonus",
      "detail": "Co-administration improves bioavailability of both; confirmed by examine.com and 2022 meta-analysis."
    },
    {
      "factor": "Interaction risk: Calcium × Iron",
      "impact": -15,
      "type": "penalty",
      "detail": "Calcium competes with non-heme iron absorption; simultaneous dosing reduces uptake by 30-50% per NIH ODS."
    }
  ],
  "redundancies": [
    {
      "supplements": ["Supplement A", "Supplement B"],
      "shared_ingredient": "the overlapping active ingredient",
      "combined_dose": "total combined dose if calculable, or 'dose unknown'",
      "risk": "low|moderate|high",
      "recommendation": "specific: what to keep, what to drop, or how to restructure"
    }
  ],
  "interactions": [
    {
      "supplements": ["Supplement A", "Supplement B"],
      "type": "synergistic|caution|avoid",
      "mechanism": "1-sentence mechanistic explanation",
      "finding": "1-2 sentence plain-language description backed by evidence",
      "source": "examine.com|pubmed|nih-ods|natural-medicines",
      "pmid": "real PMID or null",
      "url": "direct URL — pubmed.ncbi.nlm.nih.gov/PMID, examine.com page, ods.od.nih.gov fact sheet, or naturalmedicines page",
      "study_title": "study title or null",
      "recommendation": "specific actionable instruction — dose spacing, combination timing, or substitution"
    }
  ],
  "gaps": [
    {
      "gap_type": "biomarker_driven|performance|recovery|general",
      "biomarker_key": "ferritin or null",
      "biomarker_context": "one sentence connecting the user's specific value to this gap, or null",
      "supplement": "specific supplement name",
      "form": "specific form and why it matters (e.g. glycinate not oxide)",
      "dose": "exact dose, timing, and any notes",
      "rationale": "why this is the highest-impact missing piece given the stack + biomarkers",
      "source": "examine.com|pubmed|nih-ods|natural-medicines",
      "pmid": "real PMID",
      "url": "direct URL — pubmed.ncbi.nlm.nih.gov/PMID, examine.com/supplements/X, or ods.od.nih.gov fact sheet URL",
      "study_title": "exact study title"
    }
  ]
}

Scoring rules:
- Start at 100. Deduct for: dangerous interactions (-20 each), moderate interaction risks (-10), redundancies with dose risk (-10), undisclosed proprietary blends (-5), missing critical co-factors for flagged biomarkers (-8), missing general performance gaps (-5)
- Add for: evidence-backed synergies (+5 each), correct bioavailable forms throughout (+3), stack directly addresses flagged biomarkers (+5)
- grade: 90+=A, 80-89=B+, 70-79=B, 60-69=C+, 50-59=C, below 50=D
- score_breakdown MUST list every individual deduction and bonus. Start with a "Starting baseline" entry (impact: 100, type: "neutral"). All impacts must sum to the final stack_score. Include the source that informed each entry.

Analysis rules:
- Redundancies: only flag meaningful mechanistic or ingredient overlap — not generic "both support health"
- Interactions: use examine.com as primary source. Include synergistic pairs. Flag caution/avoid only with clinical significance confirmed by a reputable source
- Gaps: max 3. Focus on highest-impact gaps given the user's actual biomarkers. If biomarkers show a deficiency, prioritize addressing it even if a supplement is already in the stack (e.g. if iron is in the stack but vitamin C is not, flag vitamin C timing as a gap)
- Return [] for any category with no genuine findings`;

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 3500,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }],
      messages: [{ role: 'user', content: prompt }]
    });

    let jsonText = '';
    for (const block of response.content) {
      if (block.type === 'text') jsonText = block.text;
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ error: 'Could not analyze stack — try again.' });
    res.json(JSON.parse(jsonMatch[0]));
  } catch (err) {
    console.error('Stack analyze error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── LAB REPORT PARSER ─────────────────────────────────────────────────────
// Accepts a base64-encoded PDF or image, sends to Claude vision,
// returns a structured biomarker JSON object.
app.post('/api/parse-lab-report', async (req, res) => {
  const { fileBase64, mediaType, fileName } = req.body;
  if (!fileBase64) return res.status(400).json({ error: 'No file data provided' });

  const prompt = `You are a clinical lab report parser. Extract every numeric biomarker result from this document.

Return ONLY a valid JSON object — no markdown, no explanation. Keys must match exactly from this list where present:
ferritin, hemoglobin, hematocrit, rbc, iron, tibc, transferrin_sat,
vitamin_d, b12, folate, tsh, free_t3, free_t4,
testosterone, dhea_s, cortisol, shbg,
glucose, hba1c, insulin,
triglycerides, hdl, ldl, total_cholesterol, apob, lpa,
crp, homocysteine, uric_acid, alt, ast, ggt, albumin, egfr

Rules:
- Values must be numbers only (no units, no ranges)
- Omit any biomarker not present in the document
- If a value is flagged H or L but is still a number, include it
- Use the first/most recent result if duplicates exist

Example: {"ferritin": 24, "hemoglobin": 14.2, "testosterone": 620, "vitamin_d": 38}`;

  try {
    const isPDF = mediaType === 'application/pdf';
    const messageContent = isPDF
      ? [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: fileBase64 } },
          { type: 'text', text: prompt }
        ]
      : [
          { type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: fileBase64 } },
          { type: 'text', text: prompt }
        ];

    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1000,
      messages: [{ role: 'user', content: messageContent }]
    });

    const text = response.content[0].text;
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(422).json({ error: 'Could not extract biomarkers — try a clearer image or a text-based PDF.' });

    const biomarkers = JSON.parse(jsonMatch[0]);
    const count = Object.values(biomarkers).filter(v => v !== null && v !== undefined).length;
    res.json({ biomarkers, count, fileName: fileName || 'lab report' });

  } catch (err) {
    console.error('Lab parse error:', err.message);
    if (err.status === 401) return res.status(401).json({ error: 'Invalid API key.' });
    res.status(500).json({ error: err.message });
  }
});

// ── REFORMULATION CHECKER ─────────────────────────────────────────────────
// Three-layer check for ingredient changes on a tracked brand:
//   1. NIH DSLD API  — authoritative supplement label database
//   2. Open Food Facts — crowdsourced, often faster than DSLD
//   3. Web search — official sources only (manufacturer, lab, news outlet)
//      Reddit and forum posts are only used when they link to one of the above.
app.post('/api/check-reformulation', async (req, res) => {
  const { brandId, brandName, storedIngredients } = req.body;
  if (!brandName) return res.status(400).json({ error: 'brandName is required' });

  const stored = (storedIngredients || []).join(', ');

  // ── Layer 1: NIH DSLD ────────────────────────────────────────────────────
  let dsldIngredients = null;
  let dsldProductName = null;
  try {
    const dsldSearch = await fetch(
      `https://api.ods.od.nih.gov/dsld/v9/browse-products?q=${encodeURIComponent(brandName)}&pageSize=3`,
      { headers: { 'Accept': 'application/json' } }
    );
    if (dsldSearch.ok) {
      const dsldData = await dsldSearch.json();
      const hit = (dsldData.products || dsldData.data || [])[0];
      if (hit) {
        dsldProductName = hit.brandName || hit.productName || hit.name || null;
        // Fetch full product to get ingredient list
        const productId = hit.id || hit.dsldId || hit.productId;
        if (productId) {
          const detail = await fetch(
            `https://api.ods.od.nih.gov/dsld/v9/products/${productId}`,
            { headers: { 'Accept': 'application/json' } }
          );
          if (detail.ok) {
            const d = await detail.json();
            const rawIngredients = d.ingredients || d.otherIngredients || d.ingredientsList || [];
            dsldIngredients = Array.isArray(rawIngredients)
              ? rawIngredients.map(i => i.name || i.ingredient || i).filter(Boolean).join(', ')
              : String(rawIngredients);
          }
        }
      }
    }
  } catch (e) {
    console.warn('DSLD fetch failed:', e.message);
  }

  // ── Layer 2: Open Food Facts (via shared helper — includes last_modified_t) ─
  const offResult      = await sr.fetchOFFProduct(brandName);
  const offIngredients = offResult?.ingredients || null;
  const offLastMod     = offResult?.lastModified || null;
  const offCode        = offResult?.offCode       || null;

  // ── Layer 3 + Claude analysis ────────────────────────────────────────────
  const dsldContext = dsldIngredients
    ? `NIH DSLD current ingredients: ${dsldIngredients}`
    : 'NIH DSLD: no match found';
  const offModNote  = offLastMod
    ? ` (last modified: ${new Date(offLastMod * 1000).toISOString().split('T')[0]})`
    : '';
  const offContext  = offIngredients
    ? `Open Food Facts current ingredients${offModNote}: ${offIngredients}`
    : 'Open Food Facts: no match found';

  const prompt = `You are HAI's reformulation detection engine. Determine whether the brand "${brandName}" has changed its formula since it was last verified.

STORED INGREDIENT SNAPSHOT (what HAI has on file):
${stored || 'No ingredients on file'}

LIVE DATA SOURCES:
${dsldContext}
${offContext}

YOUR TASK:
1. Compare the stored snapshot against the live sources above.
2. Search the web for official announcements of formula changes:
   - Search: "${brandName} reformulation 2026" and "${brandName} new formula 2026"
   - Search: "${brandName} ingredient change" site:consumerlab.com OR site:examine.com OR site:labdoor.com
   - ONLY treat a web result as confirmation if it comes from:
     a) The manufacturer's own website or press release
     b) A third-party testing organization (ConsumerLab, LabDoor, NSF, Informed Sport)
     c) A credible health journalism outlet (not a forum, not Reddit, not a personal blog)
   - Reddit and community forum posts may POINT you toward an official source — fetch that source to confirm. Do not treat the Reddit post itself as confirmation.
3. Assess whether any detected change is MEANINGFUL (active ingredient added/removed/changed, dose changed, form changed) vs cosmetic (label formatting, order of ingredients, minor excipient swap).

Return ONLY valid JSON. No markdown. Start with { and end with }.

{
  "changed": true,
  "confidence": "confirmed",
  "summary": "1-2 sentence plain-language description of what changed and why it matters",
  "changes": [
    {
      "type": "removed|added|dose_changed|form_changed|excipient_changed",
      "ingredient": "the ingredient in question",
      "was": "what it was before",
      "now": "what it is now",
      "significance": "high|medium|low",
      "significance_reason": "one sentence: why this matters or doesn't"
    }
  ],
  "source": "dsld|open-food-facts|manufacturer|consumerlab|labdoor|nsf|press|none",
  "source_url": "URL of the official source that confirmed the change, or null",
  "source_detail": "one sentence describing where the confirmation came from",
  "last_verified": "${new Date().toISOString().split('T')[0]}",
  "recommendation": "one sentence: what the user should do — reorder, switch brands, or nothing if change is cosmetic"
}

Confidence levels:
- "confirmed" — change is backed by DSLD diff, OFF diff, or an official web source listed above
- "likely" — two independent unofficial signals agree, but no official source found
- "unconfirmed" — only one unverified signal; do not flag this as a real change
- "no_change" — no meaningful difference detected

If confidence is "unconfirmed" or "no_change", set changed: false and return minimal fields.
If you cannot find any meaningful signal, return { "changed": false, "confidence": "no_change", "last_verified": "${new Date().toISOString().split('T')[0]}" }.`;

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1500,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }],
      messages: [{ role: 'user', content: prompt }]
    });

    let jsonText = '';
    for (const block of response.content) {
      if (block.type === 'text') jsonText = block.text;
    }

    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ error: 'Could not parse reformulation result.' });

    const result = JSON.parse(jsonMatch[0]);
    result.brandId         = brandId;
    result.brandName       = brandName;
    result.off_code        = offCode;
    result.off_last_modified = offLastMod;
    res.json(result);

  } catch (err) {
    console.error('Reformulation check error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── ANALYZE PRODUCT ENDPOINT ─────────────────────────────────────────────
// Shopping List Tracker — quick buy/skip verdict for a single product.
// Intentionally separate from /api/brand-lookup (which does a deep-dive
// multi-study analysis). This route is optimised for a fast, decision-focused
// answer: "Should I add this to my shopping list?"
//
// ╔══════════════════════════════════════════════════════════════════╗
// ║  TIER GATING — AUTH STUB                                        ║
// ║                                                                  ║
// ║  When real user accounts exist, replace the three lines below   ║
// ║  that read from request headers with:                            ║
// ║    1. Extract user ID from JWT/session:                          ║
// ║         const userId = req.user?.id  (via auth middleware)       ║
// ║    2. Look up tier from DB or cache:                             ║
// ║         const tier = await db.getUserTier(userId)                ║
// ║    3. Track usage server-side per user (Redis INCR with weekly   ║
// ║         TTL, or a DB row). Never trust the client count header   ║
// ║         for billing in production.                               ║
// ║                                                                  ║
// ║  Until then the client sends tier and usage count in headers     ║
// ║  and the server trusts them — this is intentional demo behavior. ║
// ╚══════════════════════════════════════════════════════════════════╝
const FREE_TIER_WEEKLY_LIMIT = 5;

app.post('/api/analyze-product', async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Product name is required' });

  // Developer bypass — only honoured in development, never in production
  const devMode = process.env.NODE_ENV === 'development' &&
                  req.headers['x-dev-mode'] === 'true';
  if (devMode) console.log('[dev-bypass] tier limit skipped for:', req.body?.name);

  // TODO [AUTH HOOK]: replace with real auth — see comment block above
  const tier       = (req.headers['x-hai-tier'] || 'free').toLowerCase();
  const usageCount = parseInt(req.headers['x-hai-usage-count'] || '0', 10);

  if (!devMode && tier === 'free' && usageCount >= FREE_TIER_WEEKLY_LIMIT) {
    return res.status(429).json({
      error: 'tier_limit',
      message: `Free tier limit reached (${FREE_TIER_WEEKLY_LIMIT} analyses/week). Upgrade to Pro for unlimited analyses and push notifications.`,
      limit: FREE_TIER_WEEKLY_LIMIT,
      tier: 'free'
    });
  }

  // Step 1 — Open Food Facts: ingredients + categories (categories used for alternative lookup)
  let ingredientText = '';
  let categoryTags   = [];
  let offNutriscore  = null;
  let offNova        = null;
  try {
    const offUrl = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(name)}&json=1&page_size=3&fields=product_name,ingredients_text,categories_tags,nutriscore_grade,nova_group`;
    const offRes  = await fetch(offUrl);
    if (!offRes.ok || !(offRes.headers.get('content-type') || '').includes('json')) {
      throw new Error(`OFF returned non-JSON (status ${offRes.status})`);
    }
    const offData = await offRes.json();
    const product = offData.products && offData.products[0];
    if (product) {
      ingredientText = product.ingredients_text  || '';
      categoryTags   = product.categories_tags   || [];
      offNutriscore  = product.nutriscore_grade   || null; // 'a'–'e' if available
      offNova        = product.nova_group         || null; // 1–4 if available
    }
  } catch (e) {
    console.warn('OFF fetch failed for analyze-product:', e.message);
  }

  // Inject verified OFF data into prompt so Claude doesn't have to guess
  const offDataContext = [
    offNutriscore ? `Open Food Facts Nutri-Score: ${offNutriscore.toUpperCase()} (VERIFIED)` : '',
    offNova       ? `Open Food Facts NOVA group: ${offNova} (VERIFIED)` : '',
  ].filter(Boolean).join('\n');

  const w = `FOOD: processing(35) nutrients(25) safety(20) certs(10) research(10)
SUPPLEMENT: processing(20) efficacy(25) safety(20) certs(15) research(20)
BEVERAGE: processing(30) nutrients(25) safety(25) certs(10) research(10)`;

  const prompt = `You are HAI's two-layer scoring engine. Apply the HAI Scoring System precisely.

PRODUCT: "${name}"
INGREDIENTS: "${ingredientText || 'Not found in Open Food Facts — use web_search to find the real ingredient list'}"
${offDataContext ? 'VERIFIED OFF DATA:\n' + offDataContext : ''}

USER PROFILE:
Training: ${DEMO_PROFILE.training}
Biomarkers: ${DEMO_PROFILE.biomarkers}
Goals: ${DEMO_PROFILE.focus_areas.join(', ')}

STEP 1 — Detect product_type: "food", "supplement", "beverage", or "medicine"
medicine = any OTC drug, prescription drug, or FDA-regulated medical product (e.g. Advil, Tylenol, Zyrtec, NyQuil, Ozempic, Adderall). If product_type is "medicine", still complete the JSON but all scoring fields may be null — the server will fetch FDA label data separately.

STEP 2 — LAYER 1: GENERAL SCORE (0–100)
Weight table for detected product_type:
${w}

CATEGORY 1 — PROCESSING LEVEL (max = weight above)

FOR FOOD/BEVERAGE (NOVA):
  NOVA 1: food 30–35 | bev 27–30
  NOVA 2: food 22–29 | bev 20–26
  NOVA 3: food 12–21 | bev 12–19
  NOVA 4: food 0–11  | bev 0–11
  nova_confidence: "confirmed" (NOVA in VERIFIED OFF DATA or unambiguous) | "probable" (best-fit but contested category) | "contested" (genuinely ambiguous — explain in note)
  If nova_group in VERIFIED OFF DATA, use it directly (confidence = "confirmed").
  nova_label format: "NOVA 3 — probable"

FOR SUPPLEMENTS (formulation transparency):
  Single ingredient, disclosed dose, bioavailable form, minimal fillers: 17–20
  Multi-ingredient, all doses disclosed, named forms:                    12–16
  Proprietary blend, partial disclosure:                                  6–11
  Proprietary blend, no dose information:                                  0–5

CATEGORY 2 — NUTRIENT / EFFICACY PROFILE (max = weight above)

FOR FOOD/BEVERAGE (Nutri-Score A–E):
  A (high fiber/protein, low sugar/sat-fat/sodium): 22–25
  B (positive balance, minor negatives):            17–21
  C (neutral):                                      11–16
  D (higher sugar, sat-fat, or sodium):              5–10
  E (strongly negative):                              0–4
  data_quality: "Verified" (nutriscore_grade in VERIFIED OFF DATA) | "Estimated" (computed from ingredients) | "Unavailable" (insufficient data)

FOR SUPPLEMENTS (efficacy):
  ≥1 RCT/meta-analysis at labeled dose, bioavailable form: 20–25
  Correct form, dose below effective threshold:             12–19
  Evidence-backed ingredient, poorly absorbed form:          6–11
  No human trial support at any dose:                         0–5

CATEGORY 3 — INGREDIENT SAFETY (max = weight above)
Start at max. Deduct per flagged ingredient. Stack. Floor 0. Search ewg.org/foodscores.

  Tier 1 — Established risk (−8): IARC Group 1/2A, or ≥2 RCTs/meta-analyses showing harm at consumer doses
  Tier 2 — Replicated signal (−5): 2+ consistent observational studies; EWG score 7–10
  Tier 3 — Emerging concern (−3): single RCT/cohort harm signal, contested; EWG score 4–6
  Tier 4 — Theoretical flag (−1): mechanistic/animal data only; EWG score 1–3
  IARC Group 1 carcinogen: set safety score to 0, hard_stop: true

CATEGORY 4 — THIRD-PARTY CERTIFICATION (max = weight above)
Search nsf.org, usp.org, informed-sport.com, cleanlabelproject.org.
  NSF Certified for Sport / Informed Sport / Informed Choice: +4 each
  USP Verified: +3 | Clean Label Project: +2 | USDA Organic (food): +2 | Non-GMO Project: +1

CATEGORY 5 — RESEARCH FLAGS (max = weight above)
Start at max. Deduct per finding. Search PubMed.
  Established inefficacy (−5): ≥1 meta-analysis showing no effect at this dose
  Replicated harm signal (−5): ≥2 studies linking product/combination to harm
  Contradicted claim (−3): single RCT null; mixed evidence
  Misleading label (−3): claim unsupported by actual label dose
  Emerging concern (−2): single harm/null signal, contradicted by other evidence

STEP 3 — LAYER 2: PERSONAL DELTA (±20 hard cap)
Sum P1+P2+P3+P4, clamp to [−20, +20].

P1 — BIOMARKER RELEVANCE (−10 to +10) | Biomarkers: ${DEMO_PROFILE.biomarkers}
  +4 per ingredient directly addressing a DEFICIENCY biomarker at this dose (cap +8)
  +2 per ingredient supporting a SUBOPTIMAL biomarker (cap +6)
  −4 ingredient worsens a flagged marker at this dose
  −6 ingredient contraindicated for a flagged condition
  −3 absorption conflict with a supplement for a flagged marker

P2 — GOAL ALIGNMENT (−6 to +6) | Goals: ${DEMO_PROFILE.focus_areas.join(', ')}
  +4 ≥2 ingredients with RCT evidence for stated goal
  +2 1 ingredient with RCT evidence for stated goal
   0 neutral
  −3 ingredients actively oppose goal
  −6 categorically misaligned product

P3 — TRAINING CONTEXT (−4 to +4) | Training: ${DEMO_PROFILE.training}
  +4 timing AND composition optimal for training phase
  +2 composition matched to training phase
   0 neutral
  −2 counterproductive for training
  −4 banned substance risk for sport

P4 — DIETARY FLAGS (−10 to 0)
  −5 user-flagged intolerance in product
  −5 hidden animal derivatives (if vegan/vegetarian)
  −10 user-flagged allergen in product

STEP 4 — Final computation
general_total = sum of 5 category scores
personal_delta = sum of P1+P2+P3+P4, clamped to [−20, +20]
personal_total = general_total + personal_delta, clamped to [0, 100]
delta_capped = true if raw sum was outside [−20, +20]
delta_display: "+8 — well-matched to your profile" | "+20 — maxed out, exceptionally matched to your profile" | "−12 — conflicts with your current biomarker priorities" | "0 — neutral for your profile"

Grade (personal_total): 85–100 → A | 75–84 → B+ | 65–74 → B | 50–64 → C+ | 35–49 → C | <35 → D/F
Verdict (personal_total): ≥75 → "recommend" | 65–74 → "consider" | <65 → "avoid"
OVERRIDE to "avoid" if any hard_stop: true

${sr.prompt.research({ supplements: true })}

${sr.prompt.safety()}

functional_category_tag: the most specific functional subcategory for this product. Use ONLY these values — distinguish carefully:
  en:energy-drinks              — high-caffeine (≥100mg/serving), marketed for energy/performance (Monster, Red Bull, Bang, Celsius, Ghost, C4 Energy, Reign, Alani Nu)
  en:caffeinated-sparkling-water — caffeine-added sparkling water, hydration-forward, typically <100mg caffeine (BUBBL'R, Sparkling Ice +Caffeine, Hiball, Recess)
  en:pre-workout-drinks         — sport-specific ergogenic drinks, often >150mg caffeine + additional performance ingredients (C4 Ultimate pre-workout, Nitraflex, Total War)
  en:sports-drinks              — electrolyte/hydration-focused, no caffeine as primary function (Gatorade, Powerade, BODYARMOR, Liquid IV, LMNT, Nuun)
  en:sparkling-waters           — unflavored or flavored sparkling water, no caffeine (LaCroix, Topo Chico, Bubly, Spindrift)
  en:sodas                      — carbonated soft drinks (Coca-Cola, Pepsi, Dr Pepper)
  en:juices                     — fruit/vegetable juice
  en:coffees                    — coffee beverages
  en:teas                       — tea beverages
  en:protein-bars               — bars with protein as primary macronutrient claim
  en:cereal-bars                — grain/oat-based bars
  en:chocolates | en:chips-and-crisps | en:yogurts | en:ice-creams | en:cereals | en:breads | en:snacks
  Supplements: null
  Medicine: null
  If none fits: null

Return ONLY valid JSON. No markdown. Start with { end with }.

{
  "product_name": "clean formatted product name",
  "product_type": "food|supplement|beverage|medicine",
  "functional_category_tag": "en:energy-drinks (null for medicine or supplements)",
  "category": "Food|Supplement|Beverage",

  "general_score": {
    "total": 68,
    "processing": {
      "score": 24, "max": 35,
      "nova_group": 3,
      "nova_confidence": "confirmed|probable|contested",
      "nova_label": "NOVA 3 — probable",
      "note": "one sentence"
    },
    "nutrients": {
      "score": 15, "max": 25,
      "band": "C",
      "data_quality": "Verified|Estimated|Unavailable",
      "note": "one sentence"
    },
    "safety": {
      "score": 18, "max": 20,
      "flags": [
        { "ingredient": "Sucralose", "tier": 3, "deduction": -3, "note": "emerging gut microbiome signal in 2023 RCT", "hard_stop": false }
      ],
      "note": "one sentence"
    },
    "certifications": {
      "score": 4, "max": 10,
      "found": [],
      "note": "one sentence"
    },
    "research": {
      "score": 8, "max": 10,
      "flags": [],
      "note": "one sentence"
    }
  },

  "personal_score": {
    "total": 76,
    "delta": 8,
    "delta_capped": false,
    "delta_display": "+8 — well-matched to your profile",
    "breakdown": [
      { "category": "biomarker", "factor": "Supports low ferritin", "adjustment": 8, "detail": "Iron 18mg directly targets ferritin 24 ng/mL — below the 30 ng/mL athletic threshold" },
      { "category": "goal",      "factor": "Body composition",       "adjustment": 2, "detail": "Leucine content supports muscle protein synthesis goal" },
      { "category": "biomarker", "factor": "High sodium conflict",   "adjustment": -2, "detail": "480mg sodium not ideal for cardiovascular health goal" }
    ]
  },

  "grade": "B",
  "score": 76,
  "verdict": "recommend|consider|avoid",
  "verdict_reason": "one sentence: the single most important reason",
  "badge": null,
  "red_flags": [],
  "ewg_score": null,
  "user_relevance": "one sentence connecting to specific biomarkers or training goals",
  "notes": "2–3 sentences plain-language assessment",
  "why_scored": "1 sentence primary scoring driver",
  "ingredients": ["key ingredient with dose if known"],
  "studies": [
    {
      "ingredient": "specific ingredient",
      "title": "exact study title",
      "journal": "journal name",
      "year": 2024,
      "pmid": "12345678 or null",
      "source": "cochrane|pubmed|nih_ods|examine|greenmedinfo|ewg|fda_gras",
      "url": "direct URL — pubmed.ncbi.nlm.nih.gov/PMID | cochranelibrary.com URL | examine.com/supplements/X",
      "evidence_tier": "meta-analysis|rct|cohort|observational|mechanistic",
      "credibility_label": "Highest — Cochrane systematic review|High — peer-reviewed RCT|Moderate — observational|Moderate — advocacy-based (EWG)|Moderate — synthesis (Examine)",
      "finding": "1–2 sentence plain-language finding",
      "score_impact": "positive|negative|neutral",
      "score_impact_reason": "one sentence"
    }
  ],

  "evidence_based_alternative": {
    "functional_benefit": "what the user is functionally getting from this product — e.g. 'caffeine-driven energy and focus', 'electrolyte replenishment', 'protein synthesis support'",
    "recommendation": "the cleanest, most minimally processed way to achieve the same effect — e.g. 'Black coffee or matcha', 'Coconut water + pinch of sea salt', 'Whole food protein sources (eggs, Greek yogurt)'",
    "rationale": "2–3 lines neutral framing: Research suggests [recommendation] delivers [functional_benefit] with fewer additives. Include what specifically makes it cleaner (fewer additives, lower NOVA, no synthetic sweeteners, etc.)",
    "study": {
      "title": "exact study title from the research hierarchy — prefer Cochrane or RCT",
      "source": "cochrane|pubmed|nih_ods|examine|greenmedinfo",
      "url": "direct URL",
      "evidence_tier": "meta-analysis|rct|cohort|observational|mechanistic",
      "credibility_label": "Highest — Cochrane systematic review|High — peer-reviewed RCT|Moderate — observational|Moderate — synthesis (Examine)"
    }
  }
}

evidence_based_alternative: always populate for non-medicine products. Identify the core functional benefit the user gets from this product, then recommend the single cleanest minimally-processed way to achieve that same effect. Use the research source hierarchy: Cochrane → PubMed → NIH ODS → Examine → GreenMedInfo. Cite exactly one study. Frame neutrally — no moralising.
badge: null | "Proprietary Blend" | "Undisclosed Doses" | "Artificial Additives" | "Clean Label"
red_flags: short strings surfacing the most important concerns — empty array if none`;

  const TIMEOUT_MS = 180_000;
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), TIMEOUT_MS);

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 8192,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }],
      messages: [{ role: 'user', content: prompt }],
    }, { signal: timeoutController.signal });

    clearTimeout(timeoutId);

    let jsonText = '';
    for (const block of response.content) {
      if (block.type === 'text') jsonText = block.text;
    }

    // Find the outermost JSON object by tracking brace depth
    let data;
    const start = jsonText.indexOf('{');
    if (start === -1) {
      console.error('[analyze-product] No JSON in response. Raw:', jsonText.slice(0, 800));
      return res.status(500).json({ error: 'Claude returned no parseable JSON — try again.' });
    }
    let depth = 0, end = -1;
    for (let i = start; i < jsonText.length; i++) {
      if (jsonText[i] === '{') depth++;
      else if (jsonText[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end === -1) {
      console.error('[analyze-product] Unclosed JSON. Raw (tail):', jsonText.slice(-300));
      return res.status(500).json({ error: 'Claude returned malformed JSON — try again.' });
    }
    const jsonSlice = jsonText.slice(start, end + 1);
    try {
      data = JSON.parse(jsonSlice);
    } catch (parseErr) {
      console.error('[analyze-product] JSON parse failed:', parseErr.message);
      console.error('[analyze-product] Offending slice (around error):',
        jsonSlice.slice(Math.max(0, parseInt(parseErr.message.match(/position (\d+)/)?.[1] ?? '0') - 80),
                        parseInt(parseErr.message.match(/position (\d+)/)?.[1] ?? '0') + 80));
      return res.status(500).json({ error: 'Claude returned malformed JSON — try again.' });
    }
    data.product_name = name;

    const productType = data.product_type || 'food';

    if (productType === 'medicine') {
      data.is_medicine   = true;
      data.medicine_info = await sr.getMedicineInfo(name);
      data.alternative   = null;
      data.score         = null;
      data.grade         = null;
      data.verdict       = null;
      console.log('[analyze-product] medicine — FDA lookup complete for:', name);
    } else {
      if (data.personal_score?.total != null) data.score = data.personal_score.total;
      const personalTotal = data.personal_score?.total ?? data.score ?? 100;

      if (personalTotal < 65) {
        console.log('[analyze-product] score', personalTotal, '— seeking alternative | type:', productType, '| category:', data.functional_category_tag);
        data.alternative = await sr.getAlternative(productType, data.functional_category_tag, name);
      } else {
        data.alternative = null;
      }
    }

    res.json(data);

  } catch (error) {
    clearTimeout(timeoutId);

    if (error.name === 'AbortError' || error.message?.includes('abort')) {
      console.error('[analyze-product] Timed out after', TIMEOUT_MS, 'ms for product:', name);
      return res.status(504).json({ error: `Analysis timed out after ${TIMEOUT_MS / 1000}s — the Claude API did not respond in time. Try again.` });
    }

    // Log the full error so nothing is hidden
    console.error('[analyze-product] Error for product:', name);
    console.error('  status:', error.status ?? 'n/a');
    console.error('  message:', error.message);
    console.error('  error body:', JSON.stringify(error.error ?? error.body ?? null));
    console.error('  stack:', error.stack);

    const status  = error.status ?? 500;
    const message = error.error?.message ?? error.message ?? 'Unknown error';
    res.status(status).json({ error: message, status, type: error.error?.type ?? null });
  }
});

// ── START ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════╗
║   HAI — Health Intelligence Demo                 ║
║   Open in browser: http://localhost:${PORT}          ║
╚══════════════════════════════════════════════════╝
`);
});
