/**
 * parse5 + css-select + domutils 위의 얇은 조회 API. monitor 가 쓰는 cheerio 1.2.0 의 동작만 옮겼다.
 *
 * cheerio 를 뺀 이유: cheerio 1.2.0 과 cheerio-select 2.1.0(둘 다 최신)은 보안 수정이 없는 parse5 7·
 * domutils 3·css-what 6 에 묶여 있고, cheerio-select 는 css-select 7 에서 없어진 API 를 가져다 쓴다.
 * cheerio 가 수정판 위에서 다시 배포되면 이 파일을 지우고 되돌릴 수 있다.
 *
 * 알려진 차이: css-select 7 의 :has() 는 <template> 안의 요소를 보지 않는다.
 *
 * 위치 의사 클래스(:first, :eq() 등)와 선택자 그룹 처리는 cheerio-select 2.1.0(MIT, Felix Böhm)을
 * 옮긴 것이다. 운영자가 POST/LINK/TITLE_SELECTOR 에 쓸 수 있어 남긴다.
 */
import * as boolbase from 'boolbase';
import { _compileUnsafe, prepareContext, type Options } from 'css-select';
import { isTraversal, parse as parseSelector, SelectorType, type Selector } from 'css-what';
import { hasChildren, isDocument, isTag, type AnyNode, type Document, type Element } from 'domhandler';
import * as DomUtils from 'domutils';
import { serialize } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

type SelectOptions = Options<AnyNode, Element>;
type PseudoSelector = Extract<Selector, { type: SelectorType.Pseudo }>;

// css-select 의 기본 adapter 와 같은 구성(domutils 4 는 isTag 를 내보내지 않는다).
const DOM_ADAPTER = { ...DomUtils, isTag };

const POSITIONALS = new Set(['first', 'last', 'eq', 'gt', 'nth', 'lt', 'even', 'odd']);

// css-select 7 의 :empty 는 공백뿐인 요소도 빈 것으로 본다. cheerio 때처럼 글자가 하나라도 있으면 비지
// 않은 것으로 둔다(:parent 는 :not(:empty) 라 함께 따라온다).
const PSEUDOS = {
  empty: (element: Element): boolean =>
    !element.children.some((child) => isTag(child) || DomUtils.textContent(child) !== ''),
};

const isFilter = (token: Selector): token is PseudoSelector => {
  if (token.type !== SelectorType.Pseudo) {
    return false;
  }
  if (POSITIONALS.has(token.name)) {
    return true;
  }
  return token.name === 'not' && Array.isArray(token.data) && token.data.some((sel) => sel.some(isFilter));
};

/**
 * 맨 위 컴파일에만 relativeSelector:false 를 준다. css-select 5 는 :not·:is·:has 안을 컴파일할 때 이 값을
 * 넘기지 않았는데 7 은 옵션을 펼쳐 복사해 넘긴다. 열거되지 않게 두면 복사에서 빠져 cheerio 와 같아진다.
 */
const nonRelative = (options: SelectOptions): SelectOptions =>
  Object.defineProperty({ ...options }, 'relativeSelector', { value: false, enumerable: false });

const groupSelectors = (selectors: Selector[][]): [plain: Selector[][], filtered: Selector[][]] => [
  selectors.filter((sel) => !sel.some(isFilter)),
  selectors.filter((sel) => sel.some(isFilter)),
];

/** 위치 필터가 앞에서부터 몇 개까지만 보면 되는지. */
const getLimit = (name: string, data: PseudoSelector['data']): number => {
  const num = typeof data === 'string' ? parseInt(data, 10) : NaN;
  switch (name) {
    case 'first':
      return 1;
    case 'nth':
    case 'eq':
      return Number.isFinite(num) ? (num >= 0 ? num + 1 : Infinity) : 0;
    case 'lt':
      return Number.isFinite(num) ? (num >= 0 ? num : Infinity) : 0;
    case 'gt':
      return Number.isFinite(num) ? Infinity : 0;
    default:
      return Infinity;
  }
};

const filterByPosition = (
  name: string,
  elements: Element[],
  data: PseudoSelector['data'],
  options: SelectOptions
): Element[] => {
  const num = typeof data === 'string' ? parseInt(data, 10) : NaN;
  switch (name) {
    case 'last':
      return elements.slice(-1);
    case 'nth':
    case 'eq':
      return Number.isFinite(num) && Math.abs(num) < elements.length ? [elements.at(num)!] : [];
    case 'gt':
      return Number.isFinite(num) ? elements.slice(num + 1) : [];
    case 'even':
      return elements.filter((_, i) => i % 2 === 0);
    case 'odd':
      return elements.filter((_, i) => i % 2 === 1);
    case 'not': {
      const excluded = new Set(filterParsed(data as Selector[][], elements, options));
      return elements.filter((element) => !excluded.has(element));
    }
    default:
      // first·lt 는 getLimit 에서 이미 잘랐다.
      return elements;
  }
};

const findElements = (root: AnyNode | AnyNode[], selectors: Selector[][], options: SelectOptions): Element[] => {
  const query = _compileUnsafe<AnyNode, Element>(selectors, options, root);
  const elements = prepareContext(root, DOM_ADAPTER as never, query.shouldTestNextSiblings) as AnyNode[];
  return DomUtils.find((node) => isTag(node) && query(node), elements, true, Infinity) as Element[];
};

const filterElements = (elements: AnyNode | AnyNode[], selectors: Selector[][], options: SelectOptions): Element[] => {
  const tags = (Array.isArray(elements) ? elements : [elements]).filter(isTag);
  if (tags.length === 0) {
    return tags;
  }
  const query = _compileUnsafe<AnyNode, Element>(selectors, options);
  return tags.filter((element) => query(element));
};

const findFilterElements = (
  root: AnyNode | AnyNode[],
  selector: Selector[],
  options: SelectOptions,
  queryForSelector: boolean
): Element[] => {
  const filterIndex = selector.findIndex(isFilter);
  const sub = selector.slice(0, filterIndex);
  const filter = selector[filterIndex] as PseudoSelector;
  const limit = getLimit(filter.name, filter.data);
  if (limit === 0) {
    return [];
  }

  let candidates: Element[];
  if (sub.length === 0) {
    const nodes = Array.isArray(root) ? root : hasChildren(root) ? root.children : [];
    candidates = nodes.filter(isTag);
  } else if (queryForSelector || sub.some(isTraversal)) {
    candidates = findElements(root, [sub], options);
  } else {
    candidates = filterElements(root, [sub], options);
  }

  let result = filterByPosition(filter.name, candidates.slice(0, limit), filter.data, options);
  if (result.length === 0 || selector.length === filterIndex + 1) {
    return result;
  }

  const remaining = selector.slice(filterIndex + 1);
  const hasTraversal = remaining.some(isTraversal);
  let nextOptions = options;
  if (hasTraversal) {
    const head = remaining[0]!;
    if (isTraversal(head)) {
      if (head.type === SelectorType.Sibling || head.type === SelectorType.Adjacent) {
        result = prepareContext(result, DOM_ADAPTER as never, true) as Element[];
      }
      // 조합자로 시작하는 선택자는 컴파일할 수 없다.
      remaining.unshift({ type: SelectorType.Universal, namespace: null });
    }
    const considered = result;
    nextOptions = nonRelative({ ...options, rootFunc: (element) => considered.includes(element) });
  } else if (options.rootFunc && options.rootFunc !== boolbase.trueFunc) {
    const reset = { ...options, rootFunc: boolbase.trueFunc };
    nextOptions = options.relativeSelector === false ? nonRelative(reset) : reset;
  }

  if (remaining.some(isFilter)) {
    return findFilterElements(result, remaining, nextOptions, false);
  }
  return hasTraversal
    ? findElements(result, [remaining], nextOptions)
    : filterElements(result, [remaining], nextOptions);
};

const filterBySelector = (selector: Selector[], elements: Element[], options: SelectOptions): Element[] => {
  if (selector.some(isTraversal)) {
    let root: AnyNode = (options as { root?: AnyNode }).root ?? elements[0]!;
    while (root.parent) {
      root = root.parent;
    }
    selector.push({ type: SelectorType.Pseudo, name: 'scope', data: null });
    return findFilterElements(root, selector, nonRelative({ ...options, context: elements }), true);
  }
  return findFilterElements(elements, selector, options, false);
};

/** `:not()` 안에 위치 필터가 있을 때의 걸러내기. 원래 순서를 지킨다. */
const filterParsed = (selectors: Selector[][], elements: Element[], options: SelectOptions): Element[] => {
  if (elements.length === 0) {
    return [];
  }
  const [plain, filtered] = groupSelectors(selectors);
  const found = new Set(plain.length > 0 ? filterElements(elements, plain, options) : []);
  for (const selector of filtered) {
    if (found.size === elements.length) {
      break;
    }
    for (const element of filterBySelector(selector, elements, options)) {
      found.add(element);
    }
  }
  return elements.filter((element) => found.has(element));
};

const select = (selector: string, root: AnyNode[], options: SelectOptions): Element[] => {
  const [plain, filtered] = groupSelectors(parseSelector(selector));
  const results = filtered.map((sel) => findFilterElements(root, sel, options, true));
  if (plain.length > 0) {
    results.push(findElements(root, plain, options));
  }
  return results.length <= 1 ? (results[0] ?? []) : (DomUtils.uniqueSort(results.flat()) as Element[]);
};

export class Selection {
  constructor(
    private readonly nodes: AnyNode[],
    private readonly document: Document
  ) {}

  get length(): number {
    return this.nodes.length;
  }

  private wrap(nodes: AnyNode[]): Selection {
    return new Selection(nodes, this.document);
  }

  find(selector: string): Selection {
    if (!selector) {
      return this.wrap([]);
    }
    // cheerio 처럼 `> a`·`+ a`·`~ a`·`:scope` 로 시작하면 현재 노드에서, 아니면 자식 요소에서 찾는다.
    const elements = /^\s*(?:[+~]|:scope\b)/.test(selector)
      ? this.nodes
      : DomUtils.uniqueSort(
          this.nodes.flatMap((node) => (hasChildren(node) ? node.children.filter(isTag) : []))
        );
    const options = { context: this.nodes, root: this.document, pseudos: PSEUDOS } as SelectOptions;
    return this.wrap(select(selector, elements, options));
  }

  first(): Selection {
    return this.wrap(this.nodes.slice(0, 1));
  }

  parent(): Selection {
    const parents = new Set<AnyNode>();
    for (const { parent } of this.nodes) {
      if (parent && !isDocument(parent)) {
        parents.add(parent);
      }
    }
    return this.wrap([...parents]);
  }

  attr(name: string): string | undefined {
    const node = this.nodes[0];
    return node && isTag(node) && Object.hasOwn(node.attribs, name) ? node.attribs[name] : undefined;
  }

  text(): string {
    return this.nodes.map((node) => DomUtils.textContent(node)).join('');
  }

  toArray(): Element[] {
    return this.nodes as Element[];
  }

  each(visit: (index: number, element: Element) => void): void {
    this.toArray().forEach((element, index) => visit(index, element));
  }

  some(test: (element: Element) => boolean): boolean {
    return this.toArray().some(test);
  }

  remove(): void {
    for (const node of this.nodes) {
      DomUtils.removeElement(node);
    }
  }
}

export type DomQuery = {
  (target: string | AnyNode | Selection): Selection;
  root(): Selection;
  /** 문서 전체를 직렬화한다. */
  html(): string;
};

export const createQuery = (document: Document): DomQuery => {
  const root = new Selection([document], document);
  const query = (target: string | AnyNode | Selection): Selection => {
    if (target instanceof Selection) {
      return target;
    }
    return typeof target === 'string' ? root.find(target) : new Selection([target], document);
  };
  return Object.assign(query, { root: () => root, html: () => serialize(document, { treeAdapter: adapter }) });
};
