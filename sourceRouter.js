/**
 * sourceRouter.js — Centralized source intelligence layer
 *
 * Every claim, flag, score, and recommendation on the platform routes through
 * this module. Adding a new source means editing SOURCES and the relevant
 * ROUTING_CHAINS entry — nothing else changes.
 *
 * Exports
 * ───────
 * SOURCES              Registry of every external source with tier + credibility metadata
 * ROUTING_CHAINS       Ordered source lists per claim type
 * prompt.*             Prompt fragment builders for Claude — one per claim type
 * fetch.*              Direct API callers for sources that have free public APIs
 * getAlternative()     Unified alternative product lookup (type-dispatched)
 * getMedicineInfo()    openFDA label lookup for OTC/Rx products
 * tagSource()          Wraps any data object with source credibility metadata
 * detectConflicts()    Surfaces contradictions when multiple sources disagree
 */

'use strict';

// ── SOURCE REGISTRY ───────────────────────────────────────────────────────────
// tier: 1 = highest evidence weight, 4 = lowest
// access: 'api' | 'web_search' | 'subscription'
// bias: null (peer-reviewed/regulatory) | string (note the orientation)
const SOURCES = {
  // Research & efficacy ───────────────────────────────────────────────────────
  cochrane:      { tier: 1, label: 'Cochrane Library',                  access: 'web_search', domain: 'cochranelibrary.com',            credibility: 'highest', bias: null,              note: 'Systematic reviews; supersedes individual PubMed studies when available' },
  pubmed:        { tier: 2, label: 'PubMed / NCBI',                     access: 'api',        domain: 'pubmed.ncbi.nlm.nih.gov',         credibility: 'high',    bias: null,              note: 'NCBI E-utilities; set NCBI_API_KEY for 10 req/s' },
  nih_ods:       { tier: 2, label: 'NIH Office of Dietary Supplements', access: 'web_search', domain: 'ods.od.nih.gov',                  credibility: 'high',    bias: 'government',      note: 'Authoritative vitamin/mineral fact sheets with UL and RDA values' },
  examine:       { tier: 3, label: 'Examine.com',                       access: 'web_search', domain: 'examine.com',                    credibility: 'moderate', bias: null,              note: 'Evidence-graded ingredient summaries; no API yet' },
  greenmedinfo:  { tier: 4, label: 'GreenMedInfo',                      access: 'web_search', domain: 'greenmedinfo.com',               credibility: 'moderate', bias: 'natural-leaning', note: 'Covers integrative/natural interventions underrepresented in PubMed' },

  // Ingredient safety ─────────────────────────────────────────────────────────
  nih_dsld:      { tier: 1, label: 'NIH DSLD',                          access: 'api',        domain: 'api.ods.od.nih.gov/dsld',         credibility: 'high',    bias: null,              note: '90k+ US supplement labels; verified ingredient + dose data' },
  ewg:           { tier: 2, label: 'EWG Food Scores',                   access: 'web_search', domain: 'ewg.org/foodscores',              credibility: 'moderate', bias: 'advocacy-based',  note: 'Additive safety ratings; label as advocacy-based in UI' },
  fda_gras:      { tier: 1, label: 'FDA GRAS',                          access: 'web_search', domain: 'fda.gov/food/food-additives',     credibility: 'high',    bias: 'regulatory',      note: 'Generally Recognized As Safe database for food additives' },

  // Product data ──────────────────────────────────────────────────────────────
  nutritionix:   { tier: 1, label: 'Nutritionix',                       access: 'api',        domain: 'nutritionix.com',                credibility: 'high',    bias: null,              note: 'US branded food database; requires API key' },
  usda_fdc:      { tier: 2, label: 'USDA FoodData Central',             access: 'api',        domain: 'fdc.nal.usda.gov',               credibility: 'high',    bias: null,              note: 'Free API (USDA_API_KEY); large US branded foods database' },
  off:           { tier: 3, label: 'Open Food Facts',                   access: 'api',        domain: 'world.openfoodfacts.org',         credibility: 'moderate', bias: 'crowdsourced',    note: 'Crowdsourced; always filter countries_tags=en:united-states' },

  // Medicine / OTC ────────────────────────────────────────────────────────────
  fda_ndc:       { tier: 1, label: 'FDA NDC Directory',                 access: 'api',        domain: 'api.fda.gov/drug',               credibility: 'highest', bias: 'regulatory',      note: 'National Drug Code; authoritative for all US drug products' },
  fda_label:     { tier: 1, label: 'FDA Label Database',                access: 'api',        domain: 'api.fda.gov/drug/label',         credibility: 'highest', bias: 'regulatory',      note: 'Full label text: active ingredients, warnings, indications' },

  // Certifications ────────────────────────────────────────────────────────────
  nsf:           { tier: 1, label: 'NSF International',                 access: 'web_search', domain: 'nsf.org/certified-products',     credibility: 'highest', bias: null,              note: 'NSF Certified for Sport; most rigorous third-party cert' },
  usp:           { tier: 1, label: 'USP Verified',                      access: 'web_search', domain: 'usp.org/verification-services',  credibility: 'highest', bias: null,              note: 'USP mark; covers identity, strength, purity, performance' },
  informed_sport:{ tier: 2, label: 'Informed Sport',                    access: 'web_search', domain: 'informed.sport',                credibility: 'high',    bias: null,              note: 'Batch-tested for prohibited substances' },
  clean_label:   { tier: 3, label: 'Clean Label Project',               access: 'web_search', domain: 'cleanlabelproject.org',          credibility: 'moderate', bias: null,              note: 'Tests for heavy metals and contaminants' },

  // Legacy / reference ────────────────────────────────────────────────────────
  consumerlab:   { tier: 2, label: 'ConsumerLab',                       access: 'subscription', domain: 'consumerlab.com',             credibility: 'high',    bias: null,              note: 'Subscription only; Claude may surface indexed snippets but cannot verify freshness' },
  yuka:          { tier: 3, label: 'Yuka',                              access: 'web_search', domain: 'yuka.io',                       credibility: 'moderate', bias: null,              note: 'Reference scores only; no official API' },
};

// ── ROUTING CHAINS ────────────────────────────────────────────────────────────
// Ordered arrays of SOURCES keys. The first source with data wins unless
// detectConflicts() is active, in which case all are queried and surfaced.
const ROUTING_CHAINS = {
  research:      ['cochrane', 'pubmed', 'nih_ods', 'examine', 'greenmedinfo'],
  safety:        ['nih_dsld', 'ewg', 'pubmed', 'fda_gras'],
  certification: ['nsf', 'usp', 'informed_sport', 'clean_label'],
  product: {
    food:       ['usda_fdc', 'off'],
    supplement: ['nih_dsld', 'usda_fdc', 'off'],
    beverage:   ['usda_fdc', 'off'],
    medicine:   ['fda_ndc', 'fda_label'],
  },
  availability:  ['usda_fdc', 'off'],
};

// ── PROMPT BUILDERS ───────────────────────────────────────────────────────────
// Each function returns a prompt fragment string ready for template insertion.
// Use promptResearch() for all health claims; promptSafety() for ingredient flags;
// combine with promptCertifications() when scoring certifications.
const prompt = {

  /**
   * Research & efficacy source routing.
   * @param {object} opts
   * @param {boolean} opts.supplements - emphasise NIH ODS + Examine (default false)
   * @param {boolean} opts.interactions - emphasise Examine interaction pages (default false)
   */
  research(opts = {}) {
    const cochrane = `1. COCHRANE (highest weight — supersedes individual studies when found):
   Search cochranelibrary.com for systematic reviews or meta-analyses on this topic.
   If found: list first, set evidence_tier "meta-analysis", source "cochrane".`;

    const pubmed = `2. PUBMED (primary peer-reviewed source):
   Search pubmed.ncbi.nlm.nih.gov for RCTs and meta-analyses. For any PMID provided above, find its full details.
   Set source "pubmed", include real PMID in the pmid field.`;

    const nihOds = opts.supplements
      ? `3. NIH ODS (authoritative supplement data):
   Search ods.od.nih.gov for the relevant vitamin/mineral/supplement fact sheet.
   Cite UL, RDA, and evidence grade if applicable. Set source "nih_ods".`
      : '';

    const examine = opts.supplements || opts.interactions
      ? `${opts.supplements ? '4' : '3'}. EXAMINE.COM (ingredient efficacy + interactions):
   Search examine.com for mechanism of action, dosing evidence, study quality grades, and${opts.interactions ? ' interaction pages for co-administered compounds.' : ' effect-size summaries.'}
   Set source "examine", url "examine.com/supplements/[ingredient]".`
      : `3. EXAMINE.COM (supplement summaries if applicable):
   If the query involves a specific ingredient or supplement, search examine.com for mechanism and dosing evidence.
   Set source "examine".`;

    const greenmed = `${opts.supplements ? '5' : '4'}. GREENMEDINFO (natural interventions):
   Search greenmedinfo.com for natural or integrative intervention data not well-represented in PubMed.
   Set source "greenmedinfo". Label findings as potentially advocacy-oriented in notes.`;

    return [cochrane, pubmed, nihOds, examine, greenmed].filter(Boolean).join('\n\n');
  },

  /**
   * Ingredient safety source routing.
   */
  safety() {
    return `INGREDIENT SAFETY SOURCES — check in this order:
1. EWG (ewg.org/foodscores): ingredient-level additive ratings. Return ewg_score (1–10, 1=best). Label source "ewg". Note: EWG is advocacy-based; scores reflect precautionary principle.
2. PUBMED (pubmed.ncbi.nlm.nih.gov): search for specific ingredient safety RCTs or toxicology studies. Set source "pubmed".
3. FDA GRAS (fda.gov/food/food-additives): for food additives, note GRAS status if determinable. Set source "fda_gras".`;
  },

  /**
   * Certification verification routing.
   */
  certifications() {
    return `CERTIFICATION CHECK — search these in order, record only confirmed results:
1. NSF Certified for Sport (nsf.org/certified-products-systems/consumer-products): +4 pts
2. Informed Sport / Informed Choice (informed.sport): +4 pts
3. USP Verified (usp.org/verification-services/usp-verified-dietary-supplements): +3 pts
4. Clean Label Project (cleanlabelproject.org): +2 pts
5. USDA Organic (for food only): +2 pts | Non-GMO Project: +1 pt
Only count certifications you can confirm with a direct search result. Do not assume.`;
  },

  /**
   * Product data source routing for Claude prompts (when direct API isn't used).
   * @param {'food'|'supplement'|'beverage'|'medicine'} productType
   */
  productData(productType) {
    const chains = {
      food:       'Nutritionix → USDA FoodData Central → Open Food Facts (US-filtered)',
      supplement: 'NIH DSLD → USDA FoodData Central → Open Food Facts (US-filtered)',
      beverage:   'Nutritionix → USDA FoodData Central → Open Food Facts (US-filtered)',
      medicine:   'FDA NDC Directory → FDA Label Database',
    };
    return `PRODUCT DATA CHAIN: ${chains[productType] || chains.food}`;
  },

  /**
   * Study JSON schema fragment — include in any prompt that returns studies[].
   */
  studySchema() {
    return `Studies array schema — every entry must include:
{
  "title": "exact study title",
  "journal": "journal name",
  "year": 2024,
  "pmid": "12345678 or null",
  "source": "cochrane|pubmed|nih_ods|examine|greenmedinfo|ewg|fda_gras",
  "url": "direct URL — pubmed.ncbi.nlm.nih.gov/PMID | cochranelibrary.com full URL | examine.com/supplements/X | ods.od.nih.gov fact sheet URL",
  "evidence_tier": "meta-analysis|rct|cohort|observational|mechanistic|case-study",
  "credibility_label": "Highest — Cochrane systematic review" | "High — peer-reviewed RCT" | "Moderate — observational" | "Moderate — advocacy-based (EWG)" | "Moderate — synthesis (Examine)",
  "finding": "1–2 sentence plain-language finding",
  "score_impact": "positive|negative|neutral",
  "score_impact_reason": "one sentence"
}`;
  },
};

// ── SOURCE TAGGING ────────────────────────────────────────────────────────────
/**
 * Wraps any data object with source credibility metadata.
 * @param {string} sourceId - key from SOURCES
 * @param {object} data     - the data to tag
 * @returns {object}        - data with _source metadata attached
 */
function tagSource(sourceId, data) {
  const src = SOURCES[sourceId];
  if (!src) return data;
  return {
    ...data,
    _source: {
      id:          sourceId,
      label:       src.label,
      tier:        src.tier,
      credibility: src.credibility,
      bias:        src.bias,
    },
  };
}

// ── CONFLICT DETECTION ────────────────────────────────────────────────────────
/**
 * Given an array of claims (each with source, ingredient, score_impact),
 * returns any cases where two sources with different tiers disagree on the
 * same ingredient's score_impact.
 *
 * @param {Array<{source: string, ingredient: string, score_impact: string, finding: string}>} claims
 * @returns {{ hasConflicts: boolean, conflicts: Array }}
 */
function detectConflicts(claims = []) {
  const byIngredient = {};
  for (const c of claims) {
    const key = (c.ingredient || '').toLowerCase();
    if (!key) continue;
    if (!byIngredient[key]) byIngredient[key] = [];
    byIngredient[key].push(c);
  }

  const conflicts = [];
  for (const [ingredient, entries] of Object.entries(byIngredient)) {
    if (entries.length < 2) continue;
    const impacts = [...new Set(entries.map(e => e.score_impact).filter(Boolean))];
    if (impacts.length > 1) {
      // Multiple distinct score_impacts for the same ingredient across sources
      conflicts.push({
        ingredient,
        sources:   entries.map(e => ({ source: e.source, impact: e.score_impact, finding: e.finding })),
        summary:   `Conflicting evidence on ${ingredient}: ${entries.map(e => `${e.source} says ${e.score_impact}`).join('; ')}`,
      });
    }
  }

  return { hasConflicts: conflicts.length > 0, conflicts };
}

// ── DIRECT API FETCHERS ───────────────────────────────────────────────────────

/**
 * PubMed NCBI E-utilities — fetches structured article summaries to ground prompts.
 * Results are injected as context so Claude cites real PMIDs instead of hallucinating.
 * @param {string} query
 * @param {number} maxResults
 */
async function fetchPubMed(query, maxResults = 6) {
  try {
    const apiKey = process.env.NCBI_API_KEY ? `&api_key=${process.env.NCBI_API_KEY}` : '';
    const searchRes  = await fetch(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi` +
      `?db=pubmed&term=${encodeURIComponent(query)}&retmax=${maxResults}&sort=relevance&retmode=json${apiKey}`
    );
    const searchData = await searchRes.json();
    const ids = searchData.esearchresult?.idlist || [];
    if (!ids.length) return [];

    const summaryRes  = await fetch(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi` +
      `?db=pubmed&id=${ids.join(',')}&retmode=json${apiKey}`
    );
    const summaryData = await summaryRes.json();
    const result = summaryData.result || {};

    return ids.map(id => {
      const s = result[id];
      if (!s) return null;
      return {
        pmid:    id,
        title:   s.title || '',
        journal: s.fulljournalname || s.source || '',
        year:    (s.pubdate || '').split(' ')[0] || '',
        authors: (s.authors || []).slice(0, 2).map(a => a.name).join(', '),
      };
    }).filter(Boolean);
  } catch (e) {
    console.warn('[sourceRouter] PubMed fetch failed:', e.message);
    return [];
  }
}

/**
 * Open Food Facts — product lookup by name.
 * Returns ingredients, lastModified timestamp, category, and OFF code.
 */
async function fetchOFFProduct(name) {
  try {
    const url =
      `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(name)}` +
      `&json=1&page_size=3&fields=code,product_name,ingredients_text,categories_tags,nutriscore_grade,nova_group,last_modified_t`;
    const res  = await fetch(url);
    if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) return null;
    const data = await res.json();
    const hit  = (data.products || [])[0];
    if (!hit) return null;

    const cats = (hit.categories_tags || []).join(' ').toLowerCase();
    const category = cats.includes('supplement') || cats.includes('vitamin') ? 'supplement'
                   : cats.includes('beverage')   || cats.includes('drink')   ? 'beverage'
                   : 'food';

    return {
      offCode:      hit.code                || null,
      offName:      hit.product_name        || '',
      ingredients:  hit.ingredients_text    || '',
      nutriscore:   hit.nutriscore_grade    || null,
      novaGroup:    hit.nova_group          || null,
      lastModified: hit.last_modified_t     || null,
      categoryTags: hit.categories_tags     || [],
      category,
    };
  } catch (e) {
    console.warn('[sourceRouter] OFF product fetch failed:', e.message);
    return null;
  }
}

// ── FUNCTIONAL CATEGORY CONFIGS ───────────────────────────────────────────────
// Used by both USDA and OFF alternative finders to enforce functional identity.
// requireAny: product name must contain at least one of these terms (or list is empty = no constraint)
// excludeAny: product name must NOT contain any of these terms
const SUBCATEGORY_CFG = {
  'en:energy-drinks': {
    usdaQuery: 'energy drink', usdaCategory: 'Energy Drinks',
    requireAny: ['energy', 'performance', 'focus', 'boost', 'celsius', 'bang ', 'reign', 'ghost', 'c4 ', 'raze', 'alani', 'prime energy'],
    excludeAny: ['sparkling water', 'seltzer', 'mineral water', 'bubbl', 'hiball', 'h2o'],
    sortBy: 'sugars',
  },
  'en:caffeinated-sparkling-water': {
    usdaQuery: 'caffeinated sparkling water', usdaCategory: 'Water',
    requireAny: ['sparkling', 'water', 'seltzer', 'bubbl'],
    excludeAny: ['energy drink', 'pre-workout', 'pre workout'],
    sortBy: 'sugars',
  },
  'en:pre-workout-drinks': {
    usdaQuery: 'pre workout drink', usdaCategory: 'Energy Drinks',
    requireAny: ['pre-workout', 'pre workout', 'preworkout', 'pump', 'c4', 'ghost', 'nitraflex'],
    excludeAny: ['sparkling water', 'seltzer', 'bubbl'],
    sortBy: 'sugars',
  },
  'en:sports-drinks': {
    usdaQuery: 'sports drink electrolyte', usdaCategory: 'Sports Drinks',
    requireAny: ['electrolyte', 'hydration', 'gatorade', 'powerade', 'bodyarmor', 'liquid iv', 'lmnt', 'nuun', 'pedialyte'],
    excludeAny: ['energy drink', 'pre-workout'],
    sortBy: 'sugars',
  },
  'en:sodas':           { usdaQuery: 'soda',           usdaCategory: 'Soft Drinks',              requireAny: [], excludeAny: [], sortBy: 'sugars'  },
  'en:juices':          { usdaQuery: 'juice',           usdaCategory: 'Juice',                    requireAny: [], excludeAny: [], sortBy: 'sugars'  },
  'en:coffees':         { usdaQuery: 'coffee',          usdaCategory: 'Coffee',                   requireAny: [], excludeAny: [], sortBy: 'sugars'  },
  'en:sparkling-waters':{ usdaQuery: 'sparkling water', usdaCategory: 'Water',                    requireAny: ['sparkling','seltzer','carbonated'], excludeAny: [], sortBy: 'sugars' },
  'en:protein-bars':    { usdaQuery: 'protein bar',     usdaCategory: 'Protein Bars',             requireAny: [], excludeAny: [], sortBy: 'protein' },
  'en:cereal-bars':     { usdaQuery: 'cereal bar',      usdaCategory: 'Protein Bars',             requireAny: [], excludeAny: [], sortBy: 'protein' },
  'en:yogurts':         { usdaQuery: 'greek yogurt',    usdaCategory: 'Yogurt',                   requireAny: [], excludeAny: [], sortBy: 'protein' },
  'en:chips-and-crisps':{ usdaQuery: 'chips',           usdaCategory: 'Chips',                    requireAny: [], excludeAny: [], sortBy: 'sugars'  },
  'en:chocolates':      { usdaQuery: 'dark chocolate',  usdaCategory: 'Chocolate',                requireAny: [], excludeAny: [], sortBy: 'sugars'  },
  'en:ice-creams':      { usdaQuery: 'ice cream',       usdaCategory: 'Ice Cream',                requireAny: [], excludeAny: [], sortBy: 'sugars'  },
  'en:cereals':         { usdaQuery: 'cereal',          usdaCategory: 'Ready-to-Eat Cereal',      requireAny: [], excludeAny: [], sortBy: 'sugars'  },
};

// OFF fallback chains — tried in order; never falls back to generic categories.
// Mapping: functional_category_tag → [OFF category tags to try]
const OFF_CHAINS = {
  'en:energy-drinks':               ['en:energy-drinks'],
  'en:pre-workout-drinks':          ['en:energy-drinks'],
  'en:caffeinated-sparkling-water': ['en:sparkling-waters'],
  'en:sports-drinks':               ['en:sports-drinks'],
  'en:sparkling-waters':            ['en:sparkling-waters'],
  'en:sodas':                       ['en:sodas'],
  'en:coffees':                     ['en:coffees'],
  'en:teas':                        ['en:teas'],
  'en:juices':                      ['en:juices'],
  'en:non-alcoholic-beverages':     ['en:non-alcoholic-beverages'],
  'en:protein-bars':                ['en:protein-bars', 'en:cereal-bars'],
  'en:cereal-bars':                 ['en:cereal-bars',  'en:protein-bars'],
  'en:chocolates':                  ['en:chocolates'],
  'en:chips-and-crisps':            ['en:chips-and-crisps'],
  'en:yogurts':                     ['en:yogurts'],
  'en:ice-creams':                  ['en:ice-creams'],
  'en:cereals':                     ['en:cereals'],
  'en:breads':                      ['en:breads'],
  'en:snacks':                      ['en:snacks'],
};

// TOP_LEVEL_CATEGORIES excluded from OFF search axes (too broad)
const OFF_TOO_BROAD = new Set([
  'en:beverages','en:foods','en:drinks','en:groceries',
  'en:plant-based-foods','en:meals','en:snacks-general','en:sugary-snacks',
]);

/**
 * USDA FoodData Central alternative lookup.
 * Returns null when no product passes the functional identity filters.
 */
async function fetchUSDAAlternative(functionalCategoryTag) {
  const USDA_API_KEY = process.env.USDA_API_KEY || '';
  if (!USDA_API_KEY) { console.warn('[sourceRouter] USDA_API_KEY not set'); return null; }
  const cfg = SUBCATEGORY_CFG[functionalCategoryTag];
  if (!cfg) return null;

  try {
    const url =
      `https://api.nal.usda.gov/fdc/v1/foods/search` +
      `?query=${encodeURIComponent(cfg.usdaQuery)}&dataType=Branded&pageSize=50&api_key=${USDA_API_KEY}`;
    const res = await fetch(url);
    if (!res.ok) { console.warn('[sourceRouter/USDA] status:', res.status); return null; }
    const data = await res.json();

    const scored = (data.foods || [])
      .filter(f => {
        if (!f.description || !f.ingredients || !f.fdcId) return false;
        if (!(f.brandedFoodCategory || '').toLowerCase().includes(cfg.usdaCategory.toLowerCase().split(' ')[0])) return false;
        const desc = f.description.toLowerCase();
        if (cfg.excludeAny.length && cfg.excludeAny.some(kw => desc.includes(kw))) return false;
        if (cfg.requireAny.length && !cfg.requireAny.some(kw => desc.includes(kw))) return false;
        return true;
      })
      .map(f => {
        const n = name => (f.foodNutrients || []).find(x => x.nutrientName?.toLowerCase().includes(name))?.value ?? null;
        return { ...f, sugars: n('total sugars') ?? n('sugars'), protein: n('protein') };
      })
      .sort((a, b) =>
        cfg.sortBy === 'protein' ? (b.protein ?? 0) - (a.protein ?? 0) : (a.sugars ?? 999) - (b.sugars ?? 999)
      );

    const best = scored[0];
    if (!best) {
      console.log('[sourceRouter/USDA] no product after functional filters for:', functionalCategoryTag);
      return null;
    }

    const qualityNote = cfg.sortBy === 'protein'
      ? (best.protein != null ? `${best.protein}g protein` : '')
      : (best.sugars  != null ? `${best.sugars}g sugar`    : '');

    console.log('[sourceRouter/USDA] matched:', best.description, '|', qualityNote);
    return tagSource('usda_fdc', {
      name:                best.description,
      brand:               best.brandOwner || best.brandName || '',
      fdc_id:              best.fdcId,
      fdc_url:             `https://fdc.nal.usda.gov/fdc-app.html#/?fdcId=${best.fdcId}`,
      ingredients_preview: (best.ingredients || '').slice(0, 120),
      note:                `${qualityNote ? qualityNote + ' — ' : ''}USDA Branded Foods Database`,
    });
  } catch (e) {
    console.warn('[sourceRouter/USDA] failed:', e.message);
    return null;
  }
}

/**
 * NIH DSLD supplement alternative lookup.
 */
async function fetchNIHDSLDAlternative(productName) {
  try {
    const query = productName.replace(/\d+\s*(mg|mcg|iu|g|ml)\b/gi, '').trim();
    const url = `https://api.ods.od.nih.gov/dsld/v9/products?query=${encodeURIComponent(query)}&limit=10`;
    const res = await fetch(url);
    if (!res.ok) { console.warn('[sourceRouter/DSLD] status:', res.status); return null; }
    const data = await res.json();

    const products = data.data || data.products || data.results || [];
    const best = products.find(p => p.productName || p.name || p.title);
    if (!best) return null;

    const name  = (best.productName || best.name || best.title || '').trim();
    const brand = best.brandName || best.company || best.manufacturer || '';
    const id    = best.dsldId || best.id || best.productId;

    console.log('[sourceRouter/DSLD] matched:', name, 'by', brand);
    return tagSource('nih_dsld', {
      name,
      brand,
      dsld_id:             id,
      dsld_url:            id ? `https://dsld.od.nih.gov/product-details/${id}` : 'https://dsld.od.nih.gov',
      ingredients_preview: (best.servingSize || best.servingDescription || best.labelStatement || '').toString().slice(0, 120),
      note:                'NIH Dietary Supplement Label Database — verified label data',
    });
  } catch (e) {
    console.warn('[sourceRouter/DSLD] failed:', e.message);
    return null;
  }
}

/**
 * Open Food Facts alternative lookup.
 * Uses OFF_CHAINS for strict category containment + SUBCATEGORY_CFG keyword filters.
 * Always filters to US products (countries_tags=en:united-states).
 */
async function fetchOFFAlternative(functionalCategoryTag, productType) {
  if (productType === 'supplement') return null;

  const chain = OFF_CHAINS[functionalCategoryTag];
  if (!chain) {
    console.log('[sourceRouter/OFF] no chain for:', functionalCategoryTag);
    return null;
  }

  const cfg    = SUBCATEGORY_CFG[functionalCategoryTag] || {};
  const fields = 'code,product_name,brands,nutriscore_grade,nova_group,ingredients_text,categories_tags,countries_tags';
  const passes = [{ nutriscore: 'a', maxNova: 4 }, { nutriscore: 'b', maxNova: 4 }];

  for (const category of chain) {
    for (const pass of passes) {
      try {
        const url =
          `https://world.openfoodfacts.org/api/v2/search` +
          `?categories_tags=${encodeURIComponent(category)}` +
          `&nutrition_grades_tags=${pass.nutriscore}` +
          `&countries_tags=en%3Aunited-states` +
          `&sort_by=unique_scans_n&page_size=20&fields=${fields}`;

        const res = await fetch(url);
        if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) {
          console.warn('[sourceRouter/OFF] non-JSON for', category, 'status:', res.status);
          continue;
        }
        const data = await res.json();

        const candidates = (data.products || []).filter(p => {
          const name = (p.product_name || '').toLowerCase();
          if (!name || !p.nutriscore_grade || !p.ingredients_text) return false;
          if (p.nova_group != null && p.nova_group > pass.maxNova) return false;
          if (!(p.countries_tags || []).includes('en:united-states')) return false;
          if (!(p.categories_tags || []).includes(category)) return false;
          // Apply same functional identity filters as USDA to block OFF mislabelling
          if (cfg.excludeAny?.length && cfg.excludeAny.some(kw => name.includes(kw))) return false;
          if (cfg.requireAny?.length && !cfg.requireAny.some(kw => name.includes(kw))) return false;
          return true;
        });

        for (const best of candidates) {
          const resolvedName = (best.product_name || '').trim();
          const resolvedUrl  = best.code ? `https://world.openfoodfacts.org/product/${best.code}` : null;
          if (!resolvedName || !resolvedUrl) continue;

          console.log('[sourceRouter/OFF] matched:', resolvedName, '| nutriscore:', best.nutriscore_grade);
          return tagSource('off', {
            name:                resolvedName,
            brand:               best.brands || '',
            off_code:            best.code,
            nutriscore_grade:    (best.nutriscore_grade || '').toUpperCase(),
            nova_group:          best.nova_group ?? null,
            off_url:             resolvedUrl,
            ingredients_preview: (best.ingredients_text || '').slice(0, 120),
            note:                `Nutri-Score ${(best.nutriscore_grade || '').toUpperCase()}${best.nova_group ? ', NOVA ' + best.nova_group : ''} — Open Food Facts`,
          });
        }
      } catch (e) {
        console.warn('[sourceRouter/OFF] failed for', category, ':', e.message);
      }
    }
  }

  console.log('[sourceRouter/OFF] exhausted chain for', functionalCategoryTag);
  return null;
}

/**
 * openFDA drug label lookup — medicine/OTC products only.
 * Returns FDA label data: active ingredient, purpose, indications, warnings, NDC.
 */
async function getMedicineInfo(productName) {
  const tryFDA = async (field, value) => {
    try {
      const url = `https://api.fda.gov/drug/label.json?search=${field}:"${encodeURIComponent(value)}"&limit=1`;
      const res = await fetch(url);
      if (!res.ok) return null;
      return (await res.json()).results?.[0] ?? null;
    } catch { return null; }
  };

  const label =
    await tryFDA('openfda.brand_name',    productName) ||
    await tryFDA('openfda.generic_name',  productName) ||
    await tryFDA('openfda.substance_name',productName);

  if (!label) {
    console.warn('[sourceRouter/FDA] no label found for:', productName);
    return null;
  }

  const first = arr => (arr || [])[0] || '';
  const clip  = (s, n) => s.slice(0, n);

  return tagSource('fda_label', {
    fda_brand_name:       first(label.openfda?.brand_name),
    fda_generic_name:     first(label.openfda?.generic_name),
    fda_ndc:              first(label.openfda?.product_ndc),
    fda_active_ingredient:clip(first(label.active_ingredient), 250),
    fda_purpose:          clip(first(label.purpose), 200),
    fda_indications:      clip(first(label.indications_and_usage), 350),
    fda_warnings:         clip(first(label.warnings || label.warnings_and_cautions), 350),
    fda_label_url:        label.openfda?.application_number
      ? `https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=${first(label.openfda.application_number).replace(/\D/g,'')}`
      : 'https://www.accessdata.fda.gov/scripts/cder/daf/',
  });
}

/**
 * Unified alternative product lookup — dispatches by product type.
 * Applies the full source chain: USDA (food/bev) or DSLD (supplement), then OFF as fallback.
 * Returns null for medicine or when no qualifying product is found.
 *
 * @param {'food'|'supplement'|'beverage'|'medicine'} productType
 * @param {string} functionalCategoryTag - e.g. 'en:energy-drinks'
 * @param {string} productName           - original product name for DSLD query
 */
async function getAlternative(productType, functionalCategoryTag, productName) {
  if (productType === 'medicine') return null;

  if (productType === 'supplement') {
    return (
      await fetchNIHDSLDAlternative(productName) ||
      await fetchOFFAlternative(functionalCategoryTag, productType)
    );
  }

  // food or beverage
  return (
    await fetchUSDAAlternative(functionalCategoryTag) ||
    await fetchOFFAlternative(functionalCategoryTag, productType)
  );
}

// ── EXPORTS ───────────────────────────────────────────────────────────────────
module.exports = {
  SOURCES,
  ROUTING_CHAINS,
  SUBCATEGORY_CFG,
  OFF_CHAINS,
  prompt,
  tagSource,
  detectConflicts,
  fetchPubMed,
  fetchOFFProduct,
  fetchUSDAAlternative,
  fetchNIHDSLDAlternative,
  fetchOFFAlternative,
  getMedicineInfo,
  getAlternative,
};
