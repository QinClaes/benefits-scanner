/** Options + onboarding UI. All chrome.* access is injected via OptionsDeps for testability. */
import type { PlatformDescriptor, UiLanguage } from '@benefits-scanner/schema';
import { formatRelativeTime, getMessages, type Messages, resolveLanguage, t } from '../i18n/index.ts';
import type {
  PlatformStatus,
  Settings,
  StatusResponse,
  ToastMode,
  UiLanguageSetting,
} from '../shared/messages.ts';
import { button, clear, el, setAccent } from '../ui/dom.ts';
import { brandMark } from '../ui/mark.ts';
import type { SendFn } from '../ui/offer.ts';
import { settingError } from '../ui/platforms.ts';

export interface OptionsDeps {
  doc: Document;
  root: HTMLElement;
  send: SendFn;
  platforms: readonly PlatformDescriptor[];
  navigatorLanguages: readonly string[];
  version: string;
  /** Must call chrome.permissions.request synchronously from the click handler. */
  requestHostPermission(): Promise<boolean>;
  removeHostPermission(): Promise<boolean>;
  confirm(message: string): boolean;
  /** Close the onboarding tab when done (optional). */
  closeWindow?(): void;
}

export interface OptionsApp {
  refresh(): Promise<void>;
  /** Apply a `settings.v1` storage change; re-renders only when it differs from what we already show. */
  onSettingsChanged(value: unknown): void;
  readonly state: OptionsState;
}

export type OnboardingStep = 'welcome' | 'platforms' | 'settings' | 'access' | 'done';
const STEPS: readonly OnboardingStep[] = ['welcome', 'platforms', 'settings', 'access', 'done'];

interface OptionsState {
  settings: Settings | null;
  status: StatusResponse | null;
  lang: UiLanguage;
  messages: Messages;
  step: OnboardingStep | null;
  /** Unsaved per-platform drafts (invalid values are not persisted). */
  drafts: Record<string, Record<string, string>>;
}

const LANGUAGE_CHOICES: readonly UiLanguageSetting[] = ['auto', 'nl', 'fr', 'en', 'de'];
const TOAST_CHOICES: readonly ToastMode[] = ['every_visit', 'daily', 'badge_only'];

let uid = 0;
const nextId = (prefix: string) => `${prefix}-${++uid}`;

export async function mountOptions(deps: OptionsDeps): Promise<OptionsApp> {
  const { doc, root, send } = deps;
  const state: OptionsState = {
    settings: null,
    status: null,
    lang: 'en',
    messages: getMessages('en'),
    step: null,
    drafts: {},
  };
  const live = el(doc, 'p', { className: 'sr-only', attrs: { role: 'status', 'aria-live': 'polite' } });
  const m = () => state.messages;
  const announce = (text: string) => {
    live.textContent = '';
    live.textContent = text;
  };
  const statusOf = (id: string): PlatformStatus | undefined =>
    state.status?.platforms.find((p) => p.platformId === id);
  const enabled = () => state.settings?.enabledPlatforms ?? [];

  async function patch(p: Partial<Settings>, quiet = false): Promise<void> {
    try {
      state.settings = await send('setSettings', { patch: p });
      const lang = resolveLanguage(state.settings.uiLanguage, deps.navigatorLanguages);
      if (lang !== state.lang) {
        state.lang = lang;
        state.messages = getMessages(lang);
        render();
      }
      if (!quiet) announce(t(m(), 'options.saved'));
    } catch {
      announce(t(m(), 'common.error'));
    }
  }

  async function grantAccess(after: () => void): Promise<void> {
    try {
      const granted = await deps.requestHostPermission();
      if (state.status) state.status = { ...state.status, hostPermission: granted };
      else state.status = await send('getStatus', {});
      if (!granted) announce(t(m(), 'popup.access.denied'));
      after();
    } catch {
      announce(t(m(), 'common.error'));
    }
  }

  // ------------------------------------------------------------------ shared pieces

  function platformCard(p: PlatformDescriptor, interactive: boolean): HTMLElement {
    const id = `platform-${p.id}`;
    const checkbox = el(doc, 'input', { attrs: { type: 'checkbox', id, name: 'platform', value: p.id } });
    checkbox.checked = enabled().includes(p.id);
    if (interactive) {
      checkbox.addEventListener('change', () => {
        const set = new Set(enabled());
        if (checkbox.checked) set.add(p.id);
        else set.delete(p.id);
        const ordered = deps.platforms.map((d) => d.id).filter((x) => set.has(x));
        void patch({ enabledPlatforms: ordered }).then(() => {
          if (state.step === null) render();
          else renderStepControls();
        });
      });
    }
    const status = statusOf(p.id);
    const empty = p.kind === 'energy' && (!status || status.health === 'empty' || status.health === null);
    const card = el(doc, 'label', { className: 'platform-card', attrs: { for: id } }, [
      checkbox,
      el(doc, 'span', { className: 'platform-swatch', attrs: { 'aria-hidden': 'true' } }),
      el(doc, 'span', { className: 'platform-body' }, [
        el(doc, 'span', { className: 'platform-name' }, [
          el(doc, 'span', { text: p.name[state.lang] }),
          empty ? el(doc, 'span', { className: 'badge', text: t(m(), 'settings.platform.noOffers') }) : null,
        ]),
        el(doc, 'span', { className: 'platform-desc', text: p.description[state.lang] }),
      ]),
    ]);
    setAccent(card, p.accentColor);
    return card;
  }

  function settingsFields(p: PlatformDescriptor): HTMLElement | null {
    if (p.settings.length === 0) return null;
    const fieldset = el(doc, 'fieldset', { className: 'platform-settings', dataset: { platform: p.id } });
    setAccent(fieldset, p.accentColor);
    fieldset.append(
      el(doc, 'legend', {}, [
        el(doc, 'span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }),
        ' ',
        t(m(), 'settings.platform.settingsTitle', { platform: p.name[state.lang] }),
      ]),
    );
    for (const setting of p.settings) {
      const inputId = `setting-${p.id}-${setting.key}`;
      const helpId = `${inputId}-help`;
      const errorId = `${inputId}-error`;
      const saved = state.settings?.platformSettings[p.id]?.[setting.key] ?? '';
      const draft = state.drafts[p.id]?.[setting.key];
      const input = el(doc, 'input', {
        attrs: {
          id: inputId,
          type: 'text',
          name: setting.key,
          inputmode: 'url',
          autocomplete: 'off',
          autocapitalize: 'none',
          spellcheck: 'false',
          maxlength: String(setting.maxLength),
          'aria-describedby': `${helpId} ${errorId}`,
        },
      });
      input.value = draft ?? saved;
      if (setting.required) input.required = true;
      const suffix =
        p.link.kind === 'tenant-path' && setting.key === 'tenant'
          ? p.link.hostTemplate.replace('{tenant}', '')
          : null;
      const error = el(doc, 'p', { className: 'field-error', attrs: { id: errorId } });
      const validate = (): boolean => {
        const value = input.value.trim().toLowerCase();
        const key = settingError(setting, value);
        error.textContent = key ? t(m(), key, { max: setting.maxLength, platform: p.name[state.lang] }) : '';
        input.setAttribute('aria-invalid', String(Boolean(key) && value !== ''));
        return key === null;
      };
      input.addEventListener('input', () => {
        state.drafts[p.id] = { ...state.drafts[p.id], [setting.key]: input.value };
        validate();
      });
      input.addEventListener('change', () => {
        const value = input.value.trim().toLowerCase();
        input.value = value;
        if (!validate() && value !== '') return;
        const current = { ...(state.settings?.platformSettings[p.id] ?? {}) };
        if (value === '') delete current[setting.key];
        else current[setting.key] = value;
        delete state.drafts[p.id]?.[setting.key];
        void patch({ platformSettings: { ...(state.settings?.platformSettings ?? {}), [p.id]: current } });
      });
      fieldset.append(
        el(doc, 'label', {
          className: 'field-label',
          text: setting.label[state.lang],
          attrs: { for: inputId },
        }),
        el(doc, 'div', { className: 'field-row' }, [
          input,
          suffix ? el(doc, 'span', { className: 'field-suffix', text: suffix }) : null,
        ]),
        el(doc, 'p', { className: 'field-help', text: setting.help[state.lang], attrs: { id: helpId } }),
        error,
      );
      if (input.value) validate();
    }
    return fieldset;
  }

  function accessBlock(onChange: () => void): HTMLElement {
    const granted = state.status?.hostPermission ?? false;
    const block = el(doc, 'div', { className: 'access' });
    block.append(
      el(doc, 'p', {
        className: granted ? 'access-state on' : 'access-state off',
        text: t(m(), granted ? 'settings.access.on' : 'settings.access.off'),
      }),
    );
    if (granted) {
      block.append(
        button(
          doc,
          t(m(), 'settings.access.revoke'),
          () => {
            deps
              .removeHostPermission()
              .then(async () => {
                state.status = await send('getStatus', {});
                onChange();
              })
              .catch(() => announce(t(m(), 'common.error')));
          },
          { className: 'btn' },
        ),
      );
    } else {
      block.append(
        button(doc, t(m(), 'settings.access.grant'), () => void grantAccess(onChange), {
          className: 'btn primary',
        }),
      );
    }
    return block;
  }

  function section(title: string, body: readonly (Node | null | string)[], intro?: string): HTMLElement {
    const headingId = nextId('section');
    return el(doc, 'section', { className: 'section', attrs: { 'aria-labelledby': headingId } }, [
      el(doc, 'h2', { className: 'section-title', text: title, attrs: { id: headingId } }),
      intro ? el(doc, 'p', { className: 'section-intro', text: intro }) : null,
      ...body,
    ]);
  }

  function radioGroup<T extends string>(
    name: string,
    choices: readonly T[],
    current: T,
    label: (value: T) => string,
    onPick: (value: T) => void,
  ): HTMLElement {
    const group = el(doc, 'div', { className: 'radios', attrs: { role: 'radiogroup' } });
    for (const value of choices) {
      const id = `${name}-${value}`;
      const input = el(doc, 'input', { attrs: { type: 'radio', name, id, value } });
      input.checked = value === current;
      input.addEventListener('change', () => {
        if (input.checked) onPick(value);
      });
      group.append(
        el(doc, 'label', { className: 'radio', attrs: { for: id } }, [
          input,
          el(doc, 'span', { text: label(value) }),
        ]),
      );
    }
    return group;
  }

  function syncLine(p: PlatformStatus): string {
    if (p.error) return t(m(), `sync.error.${p.error}`);
    if (p.health === 'empty') return t(m(), 'sync.health.empty');
    if (p.health && p.health !== 'healthy') return t(m(), `sync.health.${p.health}`);
    const when = p.lastSuccessAt ?? p.updatedAt;
    return when
      ? t(m(), 'sync.updated', { time: formatRelativeTime(state.lang, when) })
      : t(m(), 'sync.never');
  }

  // ------------------------------------------------------------------ onboarding

  let stepNav: HTMLElement = el(doc, 'div');

  function stepIndex(): number {
    return state.step ? STEPS.indexOf(state.step) : 0;
  }

  function goto(step: OnboardingStep): void {
    state.step = step;
    renderOnboarding();
    doc.getElementById('onboarding-title')?.focus();
  }

  function renderStepControls(): void {
    const index = stepIndex();
    const nav = el(doc, 'div', { className: 'step-nav' });
    const hint = el(doc, 'p', { className: 'step-hint' });
    if (index > 0 && state.step !== 'done') {
      nav.append(
        button(doc, t(m(), 'onboarding.back'), () => goto(STEPS[index - 1] as OnboardingStep), {
          className: 'btn',
        }),
      );
    }
    nav.append(el(doc, 'span', { className: 'spacer' }));
    if (state.step === 'welcome') {
      nav.append(
        button(doc, t(m(), 'onboarding.welcome.start'), () => goto('platforms'), {
          className: 'btn primary',
        }),
      );
    } else if (state.step === 'platforms') {
      const next = button(doc, t(m(), 'onboarding.next'), () => goto('settings'), {
        className: 'btn primary',
      });
      if (enabled().length === 0) {
        next.disabled = true;
        hint.textContent = t(m(), 'onboarding.platforms.none');
      }
      nav.append(next);
    } else if (state.step === 'settings') {
      nav.append(button(doc, t(m(), 'onboarding.next'), () => goto('access'), { className: 'btn primary' }));
    } else if (state.step === 'access') {
      if (state.status?.hostPermission) {
        nav.append(button(doc, t(m(), 'onboarding.next'), () => goto('done'), { className: 'btn primary' }));
      } else {
        nav.append(button(doc, t(m(), 'onboarding.access.later'), () => goto('done'), { className: 'btn' }));
      }
    } else if (state.step === 'done') {
      nav.append(
        button(
          doc,
          t(m(), 'onboarding.done.close'),
          () => {
            state.step = null;
            void patch({ onboardingDone: true }, true).then(() => {
              send('syncNow', {}).catch(() => undefined);
              render();
              deps.closeWindow?.();
            });
          },
          { className: 'btn primary' },
        ),
      );
    }
    const wrap = el(doc, 'div', { className: 'step-controls' }, [hint, nav]);
    stepNav.replaceWith(wrap);
    stepNav = wrap;
  }

  function renderOnboarding(): void {
    clear(root);
    const index = stepIndex();
    const body = el(doc, 'div', { className: 'step-body' });
    const title = (key: string) =>
      el(doc, 'h1', {
        className: 'step-title',
        text: t(m(), key),
        attrs: { id: 'onboarding-title', tabindex: '-1' },
      });
    switch (state.step) {
      case 'welcome':
        body.append(
          brandMark(doc, 'mark hero-mark'),
          title('onboarding.welcome.title'),
          el(doc, 'p', { className: 'lead', text: t(m(), 'onboarding.welcome.body') }),
          el(doc, 'p', { className: 'privacy-note', text: t(m(), 'onboarding.welcome.privacy') }),
        );
        break;
      case 'platforms':
        body.append(
          title('onboarding.platforms.title'),
          el(doc, 'p', { className: 'lead', text: t(m(), 'onboarding.platforms.body') }),
          el(
            doc,
            'div',
            { className: 'platform-grid' },
            deps.platforms.map((p) => platformCard(p, true)),
          ),
        );
        break;
      case 'settings': {
        const fields = deps.platforms
          .filter((p) => enabled().includes(p.id))
          .map(settingsFields)
          .filter((x): x is HTMLElement => x !== null);
        body.append(
          title('onboarding.settings.title'),
          el(doc, 'p', {
            className: 'lead',
            text: t(m(), fields.length ? 'onboarding.settings.body' : 'onboarding.settings.nothing'),
          }),
          ...fields,
        );
        break;
      }
      case 'access':
        body.append(
          title('onboarding.access.title'),
          el(doc, 'p', { className: 'lead', text: t(m(), 'onboarding.access.body') }),
          el(doc, 'p', { className: 'privacy-note', text: t(m(), 'onboarding.access.privacy') }),
          state.status?.hostPermission
            ? el(doc, 'p', { className: 'access-state on', text: t(m(), 'onboarding.access.granted') })
            : button(doc, t(m(), 'settings.access.grant'), () => void grantAccess(() => renderOnboarding()), {
                className: 'btn primary large',
              }),
        );
        break;
      case 'done':
        body.append(
          title('onboarding.done.title'),
          el(doc, 'p', { className: 'lead', text: t(m(), 'onboarding.done.body') }),
        );
        break;
      default:
        break;
    }
    const progress = el(doc, 'p', {
      className: 'step-progress',
      text: t(m(), 'onboarding.step', { current: index + 1, total: STEPS.length }),
    });
    const dots = el(
      doc,
      'ol',
      { className: 'step-dots', attrs: { 'aria-hidden': 'true' } },
      STEPS.map((s, i) => el(doc, 'li', { className: i <= index ? 'on' : '', dataset: { step: s } })),
    );
    stepNav = el(doc, 'div');
    root.append(
      el(doc, 'div', { className: 'onboarding card', dataset: { step: state.step ?? '' } }, [
        el(doc, 'div', { className: 'step-head' }, [dots, progress]),
        body,
        stepNav,
      ]),
      live,
    );
    renderStepControls();
  }

  // ------------------------------------------------------------------ regular settings view

  function renderSettingsView(): void {
    clear(root);
    const settings = state.settings;
    if (!settings) return;

    const header = el(doc, 'header', { className: 'page-header' }, [
      brandMark(doc, 'mark'),
      el(doc, 'h1', { className: 'page-title', text: t(m(), 'options.title') }),
    ]);

    const platformList = el(
      doc,
      'div',
      { className: 'platform-grid' },
      deps.platforms.map((p) => platformCard(p, true)),
    );
    const fieldsets = deps.platforms
      .filter((p) => settings.enabledPlatforms.includes(p.id))
      .map(settingsFields)
      .filter((x): x is HTMLElement => x !== null);

    const languageSelectId = 'ui-language';
    const languageSelect = el(doc, 'select', { attrs: { id: languageSelectId, name: 'uiLanguage' } });
    for (const choice of LANGUAGE_CHOICES) {
      const option = el(doc, 'option', {
        text: t(m(), `settings.language.${choice}`),
        attrs: { value: choice },
      });
      if (choice !== 'auto') option.lang = choice;
      option.selected = choice === settings.uiLanguage;
      languageSelect.append(option);
    }
    languageSelect.addEventListener('change', () => {
      void patch({ uiLanguage: languageSelect.value as UiLanguageSetting });
    });

    const toastGroup = radioGroup(
      'toastMode',
      TOAST_CHOICES,
      settings.toastMode,
      (v) => t(m(), `settings.toast.${v}`),
      (v) => void patch({ toastMode: v }),
    );

    const translateId = 'translate-offers';
    const translate = el(doc, 'input', {
      attrs: { type: 'checkbox', id: translateId, name: 'translateOffers' },
    });
    translate.checked = settings.translateOffers;
    translate.addEventListener('change', () => void patch({ translateOffers: translate.checked }));

    const syncRows = el(doc, 'ul', { className: 'sync-table' });
    for (const p of state.status?.platforms ?? []) {
      if (!p.enabled) continue;
      const d = deps.platforms.find((x) => x.id === p.platformId);
      const row = el(doc, 'li', { className: 'sync-row', dataset: { platform: p.platformId } }, [
        el(doc, 'span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }),
        el(doc, 'span', { className: 'sync-name', text: d?.name[state.lang] ?? p.platformId }),
        el(doc, 'span', { className: p.error ? 'sync-state error' : 'sync-state', text: syncLine(p) }),
      ]);
      setAccent(row, d?.accentColor);
      syncRows.append(row);
    }
    const syncButton = button(
      doc,
      t(m(), 'sync.now'),
      () => {
        syncButton.disabled = true;
        syncButton.textContent = t(m(), 'sync.syncing');
        send('syncNow', { force: true })
          .then((status) => {
            state.status = status;
            render();
          })
          .catch(() => {
            announce(t(m(), 'sync.failed'));
            syncButton.disabled = false;
            syncButton.textContent = t(m(), 'sync.now');
          });
      },
      { className: 'btn' },
    );
    if (settings.enabledPlatforms.length === 0) syncButton.disabled = true;

    const reset = button(
      doc,
      t(m(), 'settings.reset.button'),
      () => {
        if (!deps.confirm(t(m(), 'settings.reset.confirm'))) return;
        send('resetAll', {})
          .then(async () => {
            state.drafts = {};
            await refresh();
            announce(t(m(), 'settings.reset.done'));
          })
          .catch(() => announce(t(m(), 'common.error')));
      },
      { className: 'btn danger' },
    );

    root.append(
      header,
      section(
        t(m(), 'settings.platforms.title'),
        [platformList, ...fieldsets],
        t(m(), 'settings.platforms.body'),
      ),
      section(t(m(), 'settings.language.title'), [
        el(doc, 'label', {
          className: 'sr-only',
          text: t(m(), 'settings.language.title'),
          attrs: { for: languageSelectId },
        }),
        languageSelect,
      ]),
      section(t(m(), 'settings.toast.title'), [
        toastGroup,
        el(doc, 'p', { className: 'field-help', text: t(m(), 'settings.toast.help') }),
      ]),
      section(t(m(), 'settings.translate.title'), [
        el(doc, 'label', { className: 'switch', attrs: { for: translateId } }, [
          translate,
          el(doc, 'span', { text: t(m(), 'settings.translate.label') }),
        ]),
        el(doc, 'p', { className: 'field-help', text: t(m(), 'settings.translate.help') }),
        state.lang === 'nl'
          ? el(doc, 'p', { className: 'field-help', text: t(m(), 'settings.translate.dutchNote') })
          : null,
      ]),
      section(t(m(), 'settings.access.title'), [accessBlock(() => render())]),
      section(t(m(), 'settings.sync.title'), [
        syncRows.childElementCount ? syncRows : null,
        state.status?.indexReceivedAt
          ? el(doc, 'p', {
              className: 'field-help',
              text: t(m(), 'settings.sync.checked', {
                time: formatRelativeTime(state.lang, state.status.indexReceivedAt),
              }),
            })
          : null,
        el(doc, 'div', { className: 'section-actions' }, [syncButton]),
      ]),
      section(t(m(), 'settings.privacy.title'), [el(doc, 'p', { text: t(m(), 'settings.privacy.body') })]),
      section(
        t(m(), 'settings.reset.title'),
        [el(doc, 'div', { className: 'section-actions' }, [reset])],
        t(m(), 'settings.reset.body'),
      ),
      el(doc, 'footer', {
        className: 'page-footer',
        text: t(m(), 'settings.version', { version: deps.version }),
      }),
      live,
    );
  }

  function render(): void {
    const focusedId = (doc.activeElement as HTMLElement | null)?.id;
    doc.documentElement.lang = state.lang;
    doc.title = t(m(), 'options.title');
    if (state.step !== null) renderOnboarding();
    else renderSettingsView();
    if (focusedId) doc.getElementById(focusedId)?.focus();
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
    if (!settings.onboardingDone && state.step === null) state.step = 'welcome';
    if (settings.onboardingDone) state.step = null;
    render();
  }

  function onSettingsChanged(value: unknown): void {
    if (JSON.stringify(value) === JSON.stringify(state.settings)) return;
    void refresh();
  }

  await refresh();
  return { refresh, onSettingsChanged, state };
}
