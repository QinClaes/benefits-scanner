import { AdapterError, type HttpResponse, type Transport } from '@benefits-scanner/backend/contract';
import { canonicalInstant } from '@benefits-scanner/schema';
import { promotionUrl, SHOP_ORIGIN } from './urls.ts';

export const PAGE_SIZE = 24;
export const MAX_PAGES = 30;

const FIELDS =
  'total_count page_info { current_page total_pages } items { productView { __typename sku name url inStock shortDescription images { url label roles } attributes { name value } } }';
const SKU_FIELDS = 'total_count page_info { current_page total_pages } items { productView { sku } }';

export const QUERIES = Object.freeze({
  category: `query PublicCategory($cp: Int!, $ps: Int!) { productSearch(phrase: "", filter: [{attribute: "categoryPath", eq: "alle-voordelen"}, {attribute: "categoryPath", in: ["alle-voordelen"]}], sort: [{attribute: "position", direction: ASC}], page_size: $ps, current_page: $cp, context: null) { ${FIELDS} } }`,
  search: `query PublicSearch($cp: Int!, $ps: Int!) { productSearch(phrase: "", filter: [{attribute: "visibility", in: ["Search", "Catalog, Search"]}], sort: [{attribute: "relevance", direction: DESC}], page_size: $ps, current_page: $cp, context: null) { ${FIELDS} } }`,
  members: `query PublicCategoryMembers($path: String!, $cp: Int!, $ps: Int!) { productSearch(phrase: "", filter: [{attribute: "categoryPath", eq: $path}], sort: [{attribute: "position", direction: ASC}], page_size: $ps, current_page: $cp, context: null) { ${SKU_FIELDS} } }`,
  menu: 'query PublicMenu { categories(roles: ["show_in_menu"]) { id name urlPath level parentId } }',
});

export type CatalogueMode = 'category' | 'search';

export interface Product {
  sku: string;
  name: string;
  url: string;
  inStock: boolean;
  shortDescription: string;
  attributes: Map<string, string>;
}

export interface Observation {
  product: Product;
  checkedAt: string;
  mode: CatalogueMode;
}

export interface Collection {
  mode: CatalogueMode;
  count: number;
  pages: number;
  products: Observation[];
}

export interface Category {
  name: string;
  path: string;
}

export interface CatalogueClient {
  http: Transport;
  headers: Readonly<Record<string, string>>;
  now: () => Date;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function string(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.length > max) throw new TypeError(`Invalid product ${field}`);
  return value;
}

/** Validate one public `productView`; throws TypeError on anything unexpected. */
export function readProduct(input: unknown): Product {
  if (!isObject(input) || !Array.isArray(input.attributes) || input.attributes.length > 200) {
    throw new TypeError('Invalid product shape');
  }
  const sku = string(input.sku, 256, 'SKU');
  const name = string(input.name, 1000, 'name');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: SKUs with control characters are rejected
  if (!sku.trim() || !name.trim() || /[\u0000-\u001f\u007f]/.test(sku)) {
    throw new TypeError('Empty or invalid product identity');
  }
  const url = promotionUrl(input.url);
  if (!url || new URL(url).origin !== SHOP_ORIGIN) throw new TypeError('Invalid product URL');
  if (typeof input.inStock !== 'boolean') throw new TypeError('Invalid stock flag');
  const attributes = new Map<string, string>();
  for (const attribute of input.attributes) {
    const record = isObject(attribute) ? attribute : {};
    const key = string(record.name, 200, 'attribute name');
    const value = string(record.value, 300_000, 'attribute value');
    if (attributes.has(key)) throw new TypeError('Duplicate product attribute');
    attributes.set(key, value);
  }
  const shortDescription = string(input.shortDescription ?? '', 100_000, 'description');
  return { sku, name, url, inStock: input.inStock, shortDescription, attributes };
}

async function post(
  client: CatalogueClient,
  query: string,
  variables: Record<string, unknown>,
  label: string,
): Promise<{ data: Record<string, unknown>; response: HttpResponse }> {
  const response = await client.http.request({
    url: 'https://catalog-service.adobe.io/graphql',
    method: 'POST',
    headers: { ...client.headers },
    body: JSON.stringify({ query, variables }),
    label,
  });
  if (response.status === 401 || response.status === 403) {
    throw new AdapterError(
      'storefront_headers_rejected',
      `Catalogue GraphQL answered HTTP ${response.status}; the public storefront headers were not accepted`,
    );
  }
  if (response.status !== 200) {
    throw new AdapterError('catalogue_http', `Catalogue GraphQL answered HTTP ${response.status}`);
  }
  if (!/^application\/(?:graphql-response\+)?json\b/i.test(response.headers['content-type'] ?? '')) {
    throw new AdapterError('catalogue_content_type', 'Catalogue GraphQL did not answer with JSON');
  }
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    throw new AdapterError('catalogue_json', 'Catalogue GraphQL answered malformed JSON');
  }
  if (!isObject(json)) throw new AdapterError('catalogue_json', 'Catalogue GraphQL answered a non-object');
  if (json.errors !== undefined && (!Array.isArray(json.errors) || json.errors.length)) {
    const first = Array.isArray(json.errors) && isObject(json.errors[0]) ? json.errors[0].message : undefined;
    throw new AdapterError(
      'graphql_errors',
      `Catalogue GraphQL returned errors${typeof first === 'string' ? `: ${first.slice(0, 200)}` : ''}`,
    );
  }
  if (!isObject(json.data)) throw new AdapterError('graphql_errors', 'Catalogue GraphQL returned no data');
  return { data: json.data, response };
}

interface Page {
  items: unknown[];
  checkedAt: string;
}

/** Pages through one productSearch query, enforcing every count/pagination invariant. */
async function paginate(
  client: CatalogueClient,
  query: string,
  variables: Record<string, unknown>,
  label: string,
  onPage: (page: Page) => void,
  allowEmpty = false,
): Promise<{ count: number; pages: number }> {
  let expectedCount = 0;
  let totalPages = 1;
  let seen = 0;
  for (let cp = 1; cp <= totalPages; cp++) {
    const { data } = await post(client, query, { ...variables, ps: PAGE_SIZE, cp }, `${label}:p${cp}`);
    const checkedAt = canonicalInstant(client.now().getTime());
    const search = data.productSearch;
    if (!isObject(search))
      throw new AdapterError('graphql_errors', 'Catalogue GraphQL returned no productSearch');
    const count = search.total_count;
    if (allowEmpty && count === 0 && cp === 1 && Array.isArray(search.items) && !search.items.length) {
      return { count: 0, pages: 0 };
    }
    if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > PAGE_SIZE * MAX_PAGES) {
      throw new AdapterError(
        'catalogue_count',
        `Empty or excessive catalogue count (${String(count)}) for ${label}`,
      );
    }
    const info = isObject(search.page_info) ? search.page_info : {};
    if (info.current_page !== cp || info.total_pages !== Math.ceil((count as number) / PAGE_SIZE)) {
      throw new AdapterError('catalogue_pagination', `Invalid catalogue pagination for ${label} page ${cp}`);
    }
    if (cp === 1) {
      expectedCount = count as number;
      totalPages = info.total_pages as number;
    }
    if (count !== expectedCount || info.total_pages !== totalPages) {
      throw new AdapterError('catalogue_pagination', `Catalogue changed during pagination of ${label}`);
    }
    const expectedLength = cp === totalPages ? expectedCount - PAGE_SIZE * (cp - 1) : PAGE_SIZE;
    if (!Array.isArray(search.items) || search.items.length !== expectedLength) {
      throw new AdapterError('catalogue_pagination', `Incomplete catalogue page ${cp} for ${label}`);
    }
    seen += search.items.length;
    onPage({ items: search.items, checkedAt });
  }
  if (seen !== expectedCount)
    throw new AdapterError('catalogue_pagination', `Incomplete inventory for ${label}`);
  return { count: expectedCount, pages: totalPages };
}

const productView = (item: unknown): unknown => (isObject(item) ? item.productView : undefined);

export async function collectCatalogue(client: CatalogueClient, mode: CatalogueMode): Promise<Collection> {
  const products: Observation[] = [];
  const seen = new Set<string>();
  const { count, pages } = await paginate(
    client,
    QUERIES[mode],
    {},
    `catalogue:${mode}`,
    ({ items, checkedAt }) => {
      for (const item of items) {
        let product: Product;
        try {
          product = readProduct(productView(item));
        } catch (error) {
          throw new AdapterError('invalid_product', `Catalogue ${mode}: ${(error as Error).message}`);
        }
        if (seen.has(product.sku)) {
          throw new AdapterError('catalogue_pagination', `Duplicate SKU across ${mode} catalogue pages`);
        }
        seen.add(product.sku);
        products.push({ product, checkedAt, mode });
      }
    },
  );
  return { mode, count, pages, products };
}

/** Dutch menu categories below `alle-voordelen`, as published by the storefront itself. */
export async function collectCategories(client: CatalogueClient): Promise<Category[]> {
  const { data } = await post(client, QUERIES.menu, {}, 'catalogue:menu');
  if (!Array.isArray(data.categories)) throw new AdapterError('graphql_errors', 'Catalogue menu missing');
  const categories = new Map<string, string>();
  for (const entry of data.categories) {
    if (!isObject(entry) || typeof entry.urlPath !== 'string' || typeof entry.name !== 'string') {
      throw new AdapterError('graphql_errors', 'Invalid catalogue menu entry');
    }
    const path = entry.urlPath;
    if (!/^alle-voordelen\/[a-z0-9-]{1,80}$/.test(path)) continue;
    const name = entry.name.replace(/\s+/g, ' ').trim();
    if (!name || name.length > 100)
      throw new AdapterError('graphql_errors', 'Invalid catalogue category name');
    categories.set(path, name);
  }
  if (!categories.size || categories.size > 40) {
    throw new AdapterError(
      'catalogue_count',
      `Unexpected number of catalogue categories (${categories.size})`,
    );
  }
  return [...categories].map(([path, name]) => ({ path, name })).sort((a, b) => a.path.localeCompare(b.path));
}

export async function collectCategoryMembers(client: CatalogueClient, category: Category): Promise<string[]> {
  const skus: string[] = [];
  await paginate(
    client,
    QUERIES.members,
    { path: category.path },
    `catalogue:${category.path}`,
    ({ items }) => {
      for (const item of items) {
        const view = productView(item);
        const sku = isObject(view) ? view.sku : undefined;
        if (typeof sku !== 'string' || !sku || sku.length > 256) {
          throw new AdapterError('invalid_product', `Invalid SKU in category ${category.path}`);
        }
        if (skus.includes(sku))
          throw new AdapterError('catalogue_pagination', `Duplicate SKU in ${category.path}`);
        skus.push(sku);
      }
    },
    true,
  );
  return skus;
}
