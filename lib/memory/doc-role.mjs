// What role a document plays in a body of work: the plan for it or its result.
//
// A question about an outcome ("what did check F5 find?") matches the plan for
// that check as well as its results, and the plan has more words about the
// topic. The plan says what would be decided; the results doc says what was.
// Ranking steps a plan back when a result on the same topic is also a
// candidate (currency-rank.mjs, `plan`). Roles are read from the doc's title
// heading only, so nothing here looks at body text. Pure and deterministic.

const PLAN_TITLE = /\b(?:pre-?registration|pre-?registered|proposal|plan)\b/i;
const RESULT_TITLE = /\b(?:results?|verdicts?|findings?|outcomes?)\b|(?<![\w-])(?:pass|fail|failed)(?![\w-])/i;
const ROLE_WORDS = new Set(['preregistration', 'registration', 'preregistered', 'registered', 'proposal', 'plan', 'result', 'results', 'verdict', 'verdicts', 'finding', 'findings', 'outcome', 'outcomes', 'pass', 'fail', 'failed', 'pre']);
const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'was', 'were', 'are', 'its', 'after', 'before', 'into', 'over', 'not', 'but', 'than', 'then', 'what', 'when', 'how', 'why', 'does', 'did', 'check', 'checks', 'test', 'tests']);
const MIN_SHARED_WORD = 4;

// The doc's title: the first heading segment of the section path.
export function docTitleOf(record) {
  const source = typeof record?.section === 'string' && record.section.trim() !== '' ? record.section : record?.subject;
  return String(source ?? '').split(' > ')[0].trim();
}

// A title with both kinds of word is a result ("Iteration 8 and check F3:
// results" reports on its own plan), so results win.
export function docRole(title) {
  const text = String(title ?? '');
  if (RESULT_TITLE.test(text)) return 'result';
  if (PLAN_TITLE.test(text)) return 'plan';
  return null;
}

// The topic words of a title: lowercase alphanumeric words, without stopwords
// and without the role words that tell a plan from its result.
export function topicTokens(title) {
  const tokens = String(title ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return new Set(tokens.filter((token) => !STOPWORDS.has(token) && !ROLE_WORDS.has(token)));
}

const isIdentifier = (token) => /[a-z]/.test(token) && /[0-9]/.test(token);

// Two titles are on one topic when they share an identifier (`f5`, `s2`, `v3`:
// a letter and a digit, which names one thing) or at least two longer words
// (one common long word is too weak a signal).
export function sameTopic(left, right) {
  const other = topicTokens(right);
  const shared = [...topicTokens(left)].filter((token) => other.has(token));
  if (shared.some(isIdentifier)) return true;
  return shared.filter((token) => token.length >= MIN_SHARED_WORD).length >= 2;
}
