// Commit rules for this repository. Based on the common commit rules; the two values below are set for this project.
const REQUIRE_DCO = true; // every commit needs a "Signed-off-by:" line (git commit -s)
const PROJECT_ID_PATTERNS = ['\\b[A-Z]{2,5}-\\d{2}\\b', '\\bD-\\d{1,3}\\b']; // ids that must never appear in git text

const planNumbering = new RegExp(
  [
    '\\(\\s*\\d+\\s*[-.]\\s*\\d+\\s*\\)', // a scope like (1-0) or (01.02)
    '\\b(phase|plan|task)[\\s-]?\\d+\\b', // phase 3, plan-2, task 4
    ...PROJECT_ID_PATTERNS,
  ].join('|'),
  'i',
);

module.exports = {
  extends: ['@commitlint/config-conventional'],
  plugins: [
    {
      rules: {
        'no-plan-references': (parsed) => {
          const text = parsed.raw || '';
          return [
            !planNumbering.test(text),
            'commit text must not contain plan, phase, task, requirement or decision numbering (for example feat(1-0): or phase 3)',
          ];
        },
      },
    },
  ],
  rules: {
    'no-plan-references': [2, 'always'],
    'subject-case': [2, 'always', 'lower-case'],
    'subject-full-stop': [2, 'never', '.'],
    'header-max-length': [2, 'always', 72],
    'subject-empty': [2, 'never'],
    'type-empty': [2, 'never'],
    ...(REQUIRE_DCO ? { 'signed-off-by': [2, 'always', 'Signed-off-by:'] } : {}),
  },
};
