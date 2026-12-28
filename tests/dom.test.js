import assert from 'node:assert/strict';
import test from 'node:test';

import { loadBoundedHtml } from '../dist/monitor.js';

const $ = loadBoundedHtml(`<ul class="list">
  <li id="a"><h3><a href="/1">가 &amp; 나</a></h3><time>12:30</time></li>
  <li id="b" class="odd"><a href="/2">b</a></li>
  <li id="c"> </li>
  <li id="d"><!--x--></li>
</ul>`);
const ids = (selector) => $(selector).toArray().map((element) => element.attribs.id);

// 기대값은 cheerio 1.2.0 의 결과다. 운영자가 *_SELECTOR 에 쓸 수 있는 문법을 지킨다.
test('selectors keep cheerio semantics: positional, :has, :not and :empty', () => {
  const cases = {
    'li:first': ['a'],
    'li:last': ['d'],
    'li:eq(1)': ['b'],
    'li:eq(-1)': ['d'],
    'li:gt(1)': ['c', 'd'],
    'li:lt(2)': ['a', 'b'],
    'li:even': ['a', 'c'],
    'li:odd': ['b', 'd'],
    'li:gt(0):lt(2)': ['b', 'c'],
    'li:not(:first)': ['b', 'c', 'd'],
    'li:not(.odd, :last)': ['a', 'c'],
    'li:first ~ li': ['b', 'c', 'd'],
    'li:has(> h3 a)': ['a'],
    'li:not(:has(time))': ['b', 'c', 'd'],
    'li:empty': ['d'],
    'li:parent': ['a', 'b', 'c'],
    'li:last, li:first': ['a', 'd'],
  };
  for (const [selector, expected] of Object.entries(cases)) {
    assert.deepEqual(ids(selector), expected, selector);
  }
});

test('find, first, parent, attr and text behave like cheerio', () => {
  assert.equal($('li:first').find('a').first().attr('href'), '/1');
  assert.equal($('li:first').find('> h3').text(), '가 & 나');
  assert.equal($('li:first').find('> a').length, 0);
  assert.equal($('a').parent().parent().length, 2);
  assert.equal($('h3').parent().attr('id'), 'a');
  assert.equal($('time').first().text(), '12:30');
  assert.equal($('a').attr('missing'), undefined);
});

// 음수·경계 위치와 형제 조합의 cheerio 1.2.0 결과. 직관과 다른 것(:lt(-1) 이 전부, :first + li 가 셋)도
// 그대로 따른다. 순서까지 같다.
test('positional boundaries and sibling combinators match cheerio 1.2.0, quirks included', () => {
  const four = loadBoundedHtml('<ul><li id="a"></li><li id="b"></li><li id="c"></li><li id="d"></li></ul>');
  const one = loadBoundedHtml('<ul><li id="a"></li></ul>');
  const cases = [
    ['li:eq(-4)', '', ''],
    ['li:eq(-1)', 'd', ''],
    ['li:lt(-1)', 'abcd', 'a'],
    ['li:gt(-1)', 'abcd', 'a'],
    ['li:first + li', 'bcd', ''],
    ['li:eq(1) + li', 'cd', ''],
    ['li:even + li', 'cbd', ''],
    ['li:first + li, li:last', 'bcd', 'a'],
  ];
  const found = (query, selector) => query(selector).toArray().map((element) => element.attribs.id).join('');
  for (const [selector, many, single] of cases) {
    assert.equal(found(four, selector), many, selector);
    assert.equal(found(one, selector), single, `${selector} (one element)`);
  }
});

// 위치 필터 뒤의 조합자에 중첩 선택자(:parent, :not)가 이어지는 find(). 기대값은 cheerio 1.2.0 의 결과다.
test('nested selectors after a positional filter match cheerio 1.2.0', () => {
  const found = (html, selector) => {
    const query = loadBoundedHtml(html);
    return query('li').first().find(selector).toArray().map((element) => element.name).join(',');
  };
  assert.equal(found('<li></li><h3></h3><div>  ', '+ :lt(1) + :parent'), '');
  assert.equal(found('<li></li><h3></h3><div>t', '+ :gt(-1) ~ :parent'), '');
  assert.equal(found('<li><li></li><span class="x">', '~ :gt(-1) + :not(.x)'), 'span');
});
