/**
 * Web-API-safe title-to-category estimator for uncategorized open procurement notices.
 *
 * Uses a compact Multinomial Naive Bayes word-count model trained on PASSPort
 * public requests. Only emits an estimated category when posterior confidence
 * meets or exceeds the model threshold, always in a separate field that states
 * status: "estimated", and never overwrites a matched main_commodity_category.
 */

export const TITLE_CATEGORY_MODEL_SCHEMA = "cityscroll.title_category_model.v1";
export const TITLE_CATEGORY_RECEIPT_SCHEMA = "cityscroll.title_category_receipt.v1";
export const ESTIMATED_CATEGORY_STATUS = "estimated";
export const ESTIMATED_CATEGORY_SOURCE = "passport_title_model";
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.86;
export const DEFAULT_MIN_DF = 3;
export const DEFAULT_ALPHA = 0.15;
export const DEFAULT_PRIOR_POWER = 0.5;

const STOP_WORDS = new Set(
  "a an the and or of for to in on with by from as at be is are was were been not no it its this that nyc new york city".split(" "),
);

function isAlphaNum(code) {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isPureDigitsOrEpin(word) {
  let digits = 0;
  let letters = 0;
  for (let i = 0; i < word.length; i += 1) {
    const code = word.charCodeAt(i);
    if (code >= 48 && code <= 57) digits += 1;
    else if (code >= 97 && code <= 122) letters += 1;
  }
  if (digits === word.length) return true;
  // Drop NYC E-PIN tokens like 82627b0015 (digits with 1 embedded letter, length >= 9)
  if (word.length >= 9 && letters === 1 && digits === word.length - 1) return true;
  return false;
}

/** Extract lowercase unigrams and adjacent bigrams from a solicitation title. */
export function tokenizeTitle(title) {
  const norm = String(title || "").normalize("NFKC").toLowerCase();
  const words = [];
  let current = "";
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if (isAlphaNum(code)) {
      current += norm[i];
      continue;
    }
    if (current) {
      if (current.length >= 2 && !STOP_WORDS.has(current) && !isPureDigitsOrEpin(current)) {
        words.push(current);
      }
      current = "";
    }
  }
  if (current && current.length >= 2 && !STOP_WORDS.has(current) && !isPureDigitsOrEpin(current)) {
    words.push(current);
  }
  const tokens = [];
  for (let i = 0; i < words.length; i += 1) {
    tokens.push(words[i]);
    if (i + 1 < words.length && words[i] !== words[i + 1]) {
      tokens.push(`${words[i]} ${words[i + 1]}`);
    }
  }
  return tokens;
}

function incrementCandidate(scores, categoryIndex, delta) {
  scores.set(categoryIndex, (scores.get(categoryIndex) || 0) + delta);
}

function addPostingContributions(flat, alpha, logAlpha, scores) {
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const categoryIndex = flat[i];
    const count = flat[i + 1];
    incrementCandidate(scores, categoryIndex, Math.log(count + alpha) - logAlpha);
  }
}

function scoreCandidates(scores, categories, tokenCount, logAlpha) {
  let bestIndex = -1;
  let bestScore = -Infinity;
  const evaluated = [];
  for (const [categoryIndex, delta] of scores) {
    const entry = categories[categoryIndex];
    if (!entry) continue;
    const score = entry[2] + tokenCount * (logAlpha - entry[3]) + delta;
    evaluated.push(score);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = categoryIndex;
    }
  }
  if (bestIndex < 0) return null;
  let denom = 0;
  for (let i = 0; i < evaluated.length; i += 1) {
    denom += Math.exp(evaluated[i] - bestScore);
  }
  const confidence = denom > 0 ? Math.round((10_000 / denom)) / 10_000 : 0;
  return { bestIndex, confidence };
}

/**
 * Predict the top-1 category and posterior confidence for a solicitation title.
 * Returns null if no known tokens appear in the title, or (when enforceThreshold
 * is true) if confidence falls below threshold.
 */
export function estimateCategoryFromTitle(title, model, {
  threshold = null,
  enforceThreshold = true,
} = {}) {
  if (!model || !Array.isArray(model.categories) || !model.postings || typeof model.postings !== "object") {
    return null;
  }
  const rawTokens = tokenizeTitle(title);
  const matchedTokens = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    if (Object.prototype.hasOwnProperty.call(model.postings, rawTokens[i])) {
      matchedTokens.push(rawTokens[i]);
    }
  }
  if (matchedTokens.length === 0) return null;

  const alpha = Number(model.alpha) || DEFAULT_ALPHA;
  const logAlpha = typeof model.log_alpha === "number" ? model.log_alpha : Math.log(alpha);
  const scores = new Map();
  for (let i = 0; i < matchedTokens.length; i += 1) {
    addPostingContributions(model.postings[matchedTokens[i]], alpha, logAlpha, scores);
  }

  const ranked = scoreCandidates(scores, model.categories, matchedTokens.length, logAlpha);
  if (!ranked) return null;

  const cutoff = typeof threshold === "number"
    ? threshold
    : (typeof model.confidence_threshold === "number" ? model.confidence_threshold : DEFAULT_CONFIDENCE_THRESHOLD);
  if (enforceThreshold && ranked.confidence < cutoff) return null;

  const chosen = model.categories[ranked.bestIndex];
  return {
    status: ESTIMATED_CATEGORY_STATUS,
    code: chosen[0],
    label: chosen[1],
    level: 3,
    confidence: ranked.confidence,
    threshold: cutoff,
    model_version: model.model_version || model.schema || TITLE_CATEGORY_MODEL_SCHEMA,
    source: ESTIMATED_CATEGORY_SOURCE,
  };
}

/**
 * Attach estimated_commodity_category to a single open notice only when the
 * notice does not already carry a matched main_commodity_category and the
 * title model meets its confidence threshold. Never overwrites a matched category.
 */
export function attachEstimatedCategoryToNotice(notice, model, options = {}) {
  if (!notice || typeof notice !== "object") return notice;
  if (notice.main_commodity_category?.status === "matched") {
    return notice;
  }
  const title = notice.short_title || notice.raw_title || notice.display_title || "";
  const estimate = estimateCategoryFromTitle(title, model, options);
  if (!estimate) return notice;
  return {
    ...notice,
    estimated_commodity_category: estimate,
  };
}

/**
 * Attach estimated_commodity_category across a list of open notices and report
 * exact, estimated, and combined coverage shares.
 */
export function attachEstimatedCategories(notices, model, options = {}) {
  const list = Array.isArray(notices) ? notices : [];
  const published = [];
  let exactMatched = 0;
  let estimated = 0;
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i];
    if (row?.main_commodity_category?.status === "matched") {
      exactMatched += 1;
      published.push(row);
      continue;
    }
    const next = attachEstimatedCategoryToNotice(row, model, options);
    if (next?.estimated_commodity_category?.status === ESTIMATED_CATEGORY_STATUS) {
      estimated += 1;
    }
    published.push(next);
  }
  const total = published.length;
  const covered = exactMatched + estimated;
  const uncategorized = total - covered;
  return {
    notices: published,
    summary: {
      total,
      exact_matched: exactMatched,
      estimated,
      covered,
      uncategorized,
      exact_share: total > 0 ? Math.round((10_000 * exactMatched) / total) / 10_000 : 0,
      covered_share: total > 0 ? Math.round((10_000 * covered) / total) / 10_000 : 0,
    },
  };
}
