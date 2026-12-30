/** Popup UI. All chrome.* access is injected via PopupDeps so the view can be tested in jsdom. */
import type { PlatformDescriptor, UiLanguage } from '@benefits-scanner/schema';
import { formatRelativeTime, getMessages, type Messages, resolveLanguage, t } from '../i18n/index.ts';
import type { PlatformGroup, PlatformStatus, Settings, StatusResponse } from '../shared/messages.ts';
import { append, button, clear, el, setAccent } from '../ui/dom.ts';
import { brandMark } from '../ui/mark.ts';
import type { SendFn } from '../ui/offer.ts';
import { type OfferListContext, renderGroups } from '../ui/offer-list.ts';
import { platformName } from '../ui/platforms.ts';

export type PopupTab = 'site' | 'search' | 'saved';

export interface PopupDeps {
  doc: Document;
  root: HTMLElement;
  send: SendFn;
  platforms: readonly PlatformDescriptor[];
  navigatorLanguages: readonly string[];
  getActiveTabId(): Promise<number | undefined>;
  openOptions(): void;
  /** Must call chrome.permissions.request synchronously from the click handler. */
  requestHostPermission(): Promise<boolean>;
  debounceMs?: number;
}

export interface PopupApp {
  /** Re-read settings/status and redraw (e.g. after a language change). */
  refresh(): Promise<void>;
  showTab(tab: PopupTab): Promise<void>;
  readonly state: PopupState;
}

interface PopupState {
  tab: PopupTab;
  query: string;
  filter: Set<string>;
  settings: Settings | null;
  status: StatusResponse | null;
  lang: UiLanguage;
  messages: Messages;
}

export const SEARCH_MIN_CHARS = 2;
const TABS: readonly PopupTab[] = ['site', 'search', 'saved'];

export async function mountPopup(deps: PopupDeps): Promise<PopupApp> {
  const { doc, root, send } = deps;
  const originals = new Set<string>();
  const state: PopupState = {
    tab: 'site',
    query: '',
    filter: new Set(),
    settings: null,
    status: null,
    lang: 'en',
    messages: getMessages('en'),
  };
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchSeq = 0;
  let panel: HTMLElement = el(doc, 'div');
  let footer: HTMLElement = el(doc, 'footer');
  const live = el(doc, 'p', { className: 'sr-only', attrs: { role: 'status', 'aria-live': 'polite' } });

  const announce = (text: string) => {
    live.textContent = '';
    live.textContent = text;
  };
  const m = () => state.messages;
  const enabled = () => state.settings?.enabledPlatforms ?? [];
  const listCtx = (): OfferListContext => ({
    doc,
    send,
    lang: state.lang,
    messages: state.messages,
    platforms: deps.platforms,
    originals,
    openOptions: deps.openOptions,
    announce,
    onSavedChange: () => {
      if (state.tab === 'saved') void renderPanel();
    },
  });

  function emptyState(title: string, body: string, actions: HTMLElement[] = []): HTMLElement {
    return el(doc, 'div', { className: 'empty' }, [
      el(doc, 'p', { className: 'empty-title', text: title }),
      body ? el(doc, 'p', { className: 'empty-body', text: body }) : null,
      actions.length ? el(doc, 'div', { className: 'empty-actions' }, actions) : null,
    ]);
  }

  function accessCard(): HTMLElement {
    const grant = button(
      doc,
      t(m(), 'popup.access.grant'),
      () => {
        deps
          .requestHostPermission()
          .then(async (granted) => {
            if (!granted) {
              announce(t(m(), 'popup.access.denied'));
              return;
            }
            await refresh();
          })
          .catch(() => announce(t(m(), 'common.error')));
      },
      { className: 'btn primary' },
    );
    return el(doc, 'div', { className: 'card notice' }, [
      el(doc, 'p', { className: 'notice-title', text: t(m(), 'popup.access.title') }),
      el(doc, 'p', { text: t(m(), 'popup.access.body') }),
      el(doc, 'div', { className: 'empty-actions' }, [grant]),
    ]);
  }

  function platformNotices(): HTMLElement | null {
    const items: HTMLElement[] = [];
    for (const p of state.status?.platforms ?? []) {
      if (!p.enabled) continue;
      const name = platformName(deps.platforms, p.platformId, state.lang);
      if (p.missingSettings) {
        items.push(
          el(doc, 'li', { className: 'notice-line' }, [
            el(doc, 'span', { text: t(m(), 'popup.needsSettings', { platform: name }) }),
            ' ',
            button(doc, t(m(), 'popup.needsSettingsCta'), deps.openOptions, { className: 'link-button' }),
          ]),
        );
      }
      const descriptor = deps.platforms.find((d) => d.id === p.platformId);
      if (p.health === 'empty' && descriptor?.kind === 'energy') {
        items.push(
          el(doc, 'li', {
            className: 'notice-line muted',
            text: t(m(), 'popup.platformEmpty', { platform: name }),
          }),
        );
      }
    }
    return items.length ? el(doc, 'ul', { className: 'notices' }, items) : null;
  }

  async function renderSite(target: HTMLElement): Promise<void> {
    if (state.status && !state.status.hostPermission) target.append(accessCard());
    const notices = platformNotices();
    if (notices) target.append(notices);
    const tabId = await deps.getActiveTabId();
    const res = await send('getTabMatches', tabId === undefined ? {} : { tabId });
    if (!res.hostname) {
      target.append(emptyState(t(m(), 'popup.site.unsupported'), ''));
      return;
    }
    const groups = res.groups.filter((g) => g.offers.length > 0);
    target.append(
      el(doc, 'h2', {
        className: 'panel-title',
        text: t(m(), 'popup.site.heading', { hostname: res.hostname }),
      }),
    );
    if (groups.length === 0) {
      target.append(
        emptyState(t(m(), 'popup.site.none'), t(m(), 'popup.site.noneHint'), [
          button(doc, t(m(), 'popup.tab.search'), () => void showTab('search'), { className: 'btn' }),
        ]),
      );
      return;
    }
    target.append(renderGroups(listCtx(), groups));
  }

  function renderResults(target: HTMLElement, groups: readonly PlatformGroup[], query: string): void {
    clear(target);
    if (groups.every((g) => g.offers.length === 0)) {
      target.append(emptyState(t(m(), 'popup.search.none', { query }), ''));
      return;
    }
    target.append(renderGroups(listCtx(), groups));
  }

  function runSearch(results: HTMLElement): void {
    const query = state.query.trim();
    const seq = ++searchSeq;
    if (query.length < SEARCH_MIN_CHARS) {
      clear(results);
      results.append(el(doc, 'p', { className: 'hint', text: t(m(), 'popup.search.hint') }));
      return;
    }
    const platformIds = [...state.filter].filter((id) => enabled().includes(id));
    send('search', platformIds.length ? { query, platformIds } : { query })
      .then((res) => {
        if (seq === searchSeq) renderResults(results, res.groups, query);
      })
      .catch(() => {
        if (seq === searchSeq) {
          clear(results);
          results.append(el(doc, 'p', { className: 'error', text: t(m(), 'common.error') }));
        }
      });
  }

  function renderSearch(target: HTMLElement): void {
    const inputId = 'bs-search';
    const input = el(doc, 'input', {
      className: 'search-input',
      attrs: {
        id: inputId,
        type: 'search',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: t(m(), 'popup.search.placeholder'),
      },
    });
    input.value = state.query;
    const results = el(doc, 'div', { className: 'results', attrs: { 'aria-live': 'polite' } });
    input.addEventListener('input', () => {
      state.query = input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runSearch(results), deps.debounceMs ?? 200);
    });

    const chips = el(doc, 'div', {
      className: 'chips',
      attrs: { role: 'group', 'aria-label': t(m(), 'popup.search.filter') },
    });
    const paintChips = () => {
      for (const chip of chips.querySelectorAll<HTMLButtonElement>('button')) {
        const id = chip.dataset.platform ?? '';
        const pressed = id === '' ? state.filter.size === 0 : state.filter.has(id);
        chip.setAttribute('aria-pressed', String(pressed));
      }
    };
    const chip = (label: string, id: string, accent?: string) => {
      const node = button(
        doc,
        '',
        () => {
          if (id === '') state.filter.clear();
          else if (state.filter.has(id)) state.filter.delete(id);
          else state.filter.add(id);
          paintChips();
          runSearch(results);
        },
        { className: 'chip', dataset: { platform: id } },
      );
      if (accent) {
        setAccent(node, accent);
        node.append(el(doc, 'span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }));
      }
      node.append(el(doc, 'span', { text: label }));
      return node;
    };
    if (enabled().length > 1) {
      chips.append(chip(t(m(), 'popup.search.all'), ''));
      for (const id of enabled()) {
        chips.append(
          chip(
            platformName(deps.platforms, id, state.lang),
            id,
            deps.platforms.find((p) => p.id === id)?.accentColor,
          ),
        );
      }
      paintChips();
    }

    append(target, [
      el(doc, 'label', { className: 'sr-only', text: t(m(), 'popup.search.label'), attrs: { for: inputId } }),
      input,
      chips.childElementCount ? chips : null,
      results,
    ]);
    runSearch(results);
    queueMicrotask(() => input.focus());
  }

  async function renderSaved(target: HTMLElement): Promise<void> {
    const res = await send('getSaved', {});
    const groups = res.groups.filter((g) => g.offers.length > 0);
    if (groups.length === 0) {
      target.append(emptyState(t(m(), 'popup.saved.none'), ''));
      return;
    }
    target.append(renderGroups(listCtx(), groups));
  }

  function statusText(p: PlatformStatus): string {
    if (p.error) return t(m(), `sync.error.${p.error}`);
    if (p.health === 'empty') return t(m(), 'sync.health.empty');
    if (p.health && p.health !== 'healthy') return t(m(), `sync.health.${p.health}`);
    const when = p.lastSuccessAt ?? p.updatedAt;
    return when
      ? t(m(), 'sync.updated', { time: formatRelativeTime(state.lang, when) })
      : t(m(), 'sync.never');
  }

  function renderFooter(): HTMLElement {
    const node = el(doc, 'footer', { className: 'footer' });
    const rows = el(doc, 'ul', {
      className: 'sync-list',
      attrs: { 'aria-label': t(m(), 'popup.footer.status') },
    });
    for (const p of state.status?.platforms ?? []) {
      if (!p.enabled) continue;
      const row = el(doc, 'li', { className: 'sync-row', dataset: { platform: p.platformId } }, [
        el(doc, 'span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }),
        el(doc, 'span', {
          className: 'sync-name',
          text: platformName(deps.platforms, p.platformId, state.lang),
        }),
        el(doc, 'span', { className: p.error ? 'sync-state error' : 'sync-state', text: statusText(p) }),
      ]);
      setAccent(row, deps.platforms.find((d) => d.id === p.platformId)?.accentColor);
      rows.append(row);
    }
    const sync = button(
      doc,
      t(m(), 'sync.now'),
      () => {
        sync.disabled = true;
        sync.textContent = t(m(), 'sync.syncing');
        send('syncNow', { force: true })
          .then(async (status) => {
            state.status = status;
            announce(
              status.platforms.some((p) => p.enabled && p.error) ? t(m(), 'sync.failed') : t(m(), 'sync.now'),
            );
            await render();
          })
          .catch(() => {
            announce(t(m(), 'sync.failed'));
            sync.disabled = false;
            sync.textContent = t(m(), 'sync.now');
          });
      },
      { className: 'btn' },
    );
    if (enabled().length === 0) sync.disabled = true;
    if (rows.childElementCount > 0) node.append(rows);
    node.append(el(doc, 'div', { className: 'footer-actions' }, [sync]));
    return node;
  }

  async function renderPanel(): Promise<void> {
    const target = el(doc, 'div', {
      className: 'panel',
      attrs: { id: 'bs-panel', role: 'tabpanel', 'aria-labelledby': `bs-tab-${state.tab}`, tabindex: '-1' },
    });
    panel.replaceWith(target);
    panel = target;
    if (enabled().length === 0) {
      target.append(
        emptyState(t(m(), 'popup.noPlatforms.title'), t(m(), 'popup.noPlatforms.body'), [
          button(doc, t(m(), 'popup.noPlatforms.cta'), deps.openOptions, { className: 'btn primary' }),
        ]),
      );
      return;
    }
    try {
      if (state.tab === 'site') await renderSite(target);
      else if (state.tab === 'search') renderSearch(target);
      else await renderSaved(target);
    } catch {
      if (panel !== target) return;
      target.append(
        emptyState(t(m(), 'common.error'), '', [
          button(doc, t(m(), 'common.retry'), () => void renderPanel(), { className: 'btn' }),
        ]),
      );
    }
  }

  function renderTabs(): HTMLElement {
    const list = el(doc, 'div', { className: 'tabs', attrs: { role: 'tablist' } });
    const labels: Record<PopupTab, string> = {
      site: t(m(), 'popup.tab.site'),
      search: t(m(), 'popup.tab.search'),
      saved: t(m(), 'popup.tab.saved'),
    };
    for (const tab of TABS) {
      const selected = tab === state.tab;
      const node = button(doc, labels[tab], () => void showTab(tab), {
        className: 'tab',
        attrs: {
          id: `bs-tab-${tab}`,
          role: 'tab',
          'aria-selected': String(selected),
          'aria-controls': 'bs-panel',
          tabindex: selected ? '0' : '-1',
        },
      });
      list.append(node);
    }
    list.addEventListener('keydown', (event) => {
      const index = TABS.indexOf(state.tab);
      let next: number | null = null;
      if (event.key === 'ArrowRight') next = (index + 1) % TABS.length;
      if (event.key === 'ArrowLeft') next = (index + TABS.length - 1) % TABS.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = TABS.length - 1;
      if (next === null) return;
      event.preventDefault();
      const tab = TABS[next] as PopupTab;
      void showTab(tab).then(() => doc.getElementById(`bs-tab-${tab}`)?.focus());
    });
    return list;
  }

  async function render(): Promise<void> {
    clear(root);
    doc.documentElement.lang = state.lang;
    doc.title = t(m(), 'common.appName');
    const settingsButton = button(doc, '', deps.openOptions, {
      className: 'icon-button',
      attrs: { 'aria-label': t(m(), 'common.settings'), title: t(m(), 'common.settings') },
    });
    settingsButton.append(gearIcon(doc));
    const header = el(doc, 'header', { className: 'header' }, [
      brandMark(doc, 'mark'),
      el(doc, 'h1', { className: 'app-name', text: t(m(), 'common.appName') }),
      settingsButton,
    ]);
    panel = el(doc, 'div');
    footer = renderFooter();
    root.append(header, renderTabs(), panel, footer, live);
    await renderPanel();
  }

  async function showTab(tab: PopupTab): Promise<void> {
    if (tab === state.tab && panel.isConnected && root.querySelector('.tabs')) {
      return;
    }
    state.tab = tab;
    for (const node of root.querySelectorAll<HTMLButtonElement>('[role="tab"]')) {
      const selected = node.id === `bs-tab-${tab}`;
      node.setAttribute('aria-selected', String(selected));
      node.tabIndex = selected ? 0 : -1;
    }
    await renderPanel();
  }

  async function refresh(): Promise<void> {
    const [settings, status] = await Promise.all([
      send('getSettings', {}),
      send('getStatus', {}).catch(() => null),
    ]);
    state.settings = settings;
    state.status = status;
    state.lang = resolveLanguage(settings.uiLanguage, deps.navigatorLanguages);
    state.messages = getMessages(state.lang);
    await render();
  }

  await refresh();
  return { refresh, showTab, state };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function gearIcon(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'icon');
  const ring = doc.createElementNS(SVG_NS, 'circle');
  ring.setAttribute('cx', '12');
  ring.setAttribute('cy', '12');
  ring.setAttribute('r', '3');
  const outer = doc.createElementNS(SVG_NS, 'path');
  outer.setAttribute(
    'd',
    'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z',
  );
  svg.append(ring, outer);
  return svg;
}
