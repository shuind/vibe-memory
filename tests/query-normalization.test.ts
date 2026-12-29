import assert from 'node:assert/strict'
import test from 'node:test'
import { phraseCoverage, recentModelQuery, timeBoundary, tokenizeQuery } from '../src/storage/recall-query.ts'

const cases: Array<{ id: string; query: string; terms: string[] }> = [
  { id: 'empty', query: '', terms: [] },
  { id: 'whitespace', query: ' \t\n ', terms: [] },
  { id: 'plain-symbol', query: 'BPF_NOEXIST', terms: ['bpf_noexist'] },
  { id: 'deduplicate', query: 'SQLite sqlite SQLite', terms: ['sqlite'] },
  { id: 'source-key', query: 'codex:session-1234', terms: ['codex:session-1234'] },
  { id: 'windows-path', query: 'C:\\work\\AcTrail', terms: ['c:\\work\\actrail'] },
  { id: 'posix-path', query: '~/work/AcTrail/src/main.rs', terms: ['~/work/actrail/src/main.rs'] },
  { id: 'cpp-syntax', query: 'std::vector<int> C++ C#', terms: ['std::vector<int>', 'c++', 'c#'] },
  { id: 'call-and-index', query: 'fn(x) array[0]', terms: ['fn(x)', 'array[0]'] },
  { id: 'apostrophe', query: "don't O'Reilly", terms: ["don't", "o'reilly"] },
  { id: 'cli-option', query: '--no-sync', terms: ['--no-sync'] },
  { id: 'version', query: '@shuind/vibe-memory 0.4.5', terms: ['@shuind/vibe-memory', '0.4.5'] },
  { id: 'han-latin-boundary', query: '查SQLite选型', terms: ['查', 'sqlite', '选型'] },
  { id: 'han-question', query: '为什么内存占用高', terms: ['为什么内存占用高'] },
  { id: 'existing-cjk-quotes', query: '“内存占用”', terms: ['内存占用'] },
  { id: 'ascii-double-quotes', query: '"SQLite"', terms: ['sqlite'] },
  { id: 'backtick-symbol', query: '`BPF_NOEXIST`', terms: ['bpf_noexist'] },
  { id: 'single-quotes', query: "'vibe-memory'", terms: ['vibe-memory'] },
  { id: 'quoted-words', query: '"memory leak"', terms: ['memory', 'leak'] },
  { id: 'single-quoted-words', query: "'memory leak'", terms: ['memory', 'leak'] },
  { id: 'paren-wrapper', query: '(BPF_NOEXIST)', terms: ['bpf_noexist'] },
  { id: 'bracket-wrapper', query: '[Rust]', terms: ['rust'] },
  { id: 'nested-wrapper', query: '({SQLite})', terms: ['sqlite'] },
  { id: 'quoted-wrapper', query: '("BPF_NOEXIST")', terms: ['bpf_noexist'] },
  { id: 'wrapped-template', query: '(std::vector<int>)', terms: ['std::vector<int>'] },
  { id: 'not-one-wrapper', query: '(foo)(bar)', terms: ['(foo)(bar)'] },
  { id: 'empty-wrappers', query: '[] {} ()', terms: [] },
  { id: 'quoted-han', query: '"内存占用"', terms: ['内存占用'] },
  { id: 'han-quoted-symbol', query: '查找`BPF_NOEXIST`的讨论', terms: ['查找', 'bpf_noexist', '的讨论'] },
  { id: 'quoted-source-key', query: '`codex:session-1234`', terms: ['codex:session-1234'] },
]

for (const fixture of cases) {
  test(`query normalization: ${fixture.id}`, () => {
    assert.deepEqual(tokenizeQuery(fixture.query).terms, fixture.terms)
  })
}

test('Chinese fallback keeps distinct topic pairs and excludes question openers', () => {
  const { pairs } = tokenizeQuery('为什么内存占用高')
  assert.deepEqual(pairs, ['内存', '存占', '占用', '用高'])
  assert.equal(phraseCoverage('内存不足', pairs), 0)
  assert.ok(phraseCoverage('内存占用超过限制', pairs) > 0)
})

test('model mention is not automatically a model filter', () => {
  assert.equal(recentModelQuery('看看 GPT 最近的对话'), 'gpt')
  assert.equal(recentModelQuery('为什么 GPT 上次建议 SQLite'), undefined)
})

test('time boundaries keep local-day behavior and reject invalid calendar days', () => {
  const day = timeBoundary('2026-12-29')
  const parsed = new Date(day)
  assert.equal(parsed.getHours(), 0)
  assert.equal(parsed.getDate(), 29)
  assert.throws(() => timeBoundary('2026-02-30'), /Invalid time/)
  assert.equal(timeBoundary('2026-12-29T00:00:00Z'), Date.UTC(2026, 11, 29))
})
