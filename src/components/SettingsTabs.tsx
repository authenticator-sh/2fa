import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { SettingsTabLabel } from '@/components/SettingsSection';

/**
 * The tabs across the top of Settings, and the panels under them.
 *
 * Settings was one column of seven sections, and by 1.16 it scrolled for three
 * popups' height: the password was above the fold, the choice of where the
 * extension opens was a long way under it, and nothing said the second existed.
 * The sections are the same ones; the tabs sort them into four places with
 * names.
 *
 * The strip is content-sized and scrolls sideways as a last resort. Four equal
 * segments would be 72px each at the 320px popup, and "Безопасность" or
 * "Bezpieczeństwo" alone is wider than that. The paddings are what they are
 * for Polish: measured at 320px in all 21 languages (2026-11-30), its four
 * labels are the widest set and fit with 3px to spare.
 */

export interface SettingsTabItem<T extends string> {
  id: T;
  label: string;
}

interface SettingsTabsProps<T extends string> {
  /** Names the strip for screen readers. */
  label: string;
  /** Prefix for the ids that tie a tab to its panel. */
  idBase: string;
  tabs: readonly SettingsTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
}

/** The id of the panel a tab opens, and of the tab itself. */
export const settingsPanelId = (idBase: string, id: string) => `${idBase}-panel-${id}`;
export const settingsTabId = (idBase: string, id: string) => `${idBase}-tab-${id}`;

export function SettingsTabs<T extends string>({ label, idBase, tabs, value, onChange }: SettingsTabsProps<T>) {
  const stripRef = useRef<HTMLDivElement>(null);

  // The chosen tab is brought into view: the strip may have scrolled it under
  // the edge, and a tab opened from elsewhere (the header's cloud opens
  // Backup) has not been clicked at all.
  useEffect(() => {
    const chosen = stripRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    chosen?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [value]);

  // A mouse wheel only scrolls up and down, and the strip only scrolls
  // sideways (the group strip over the list does the same). Only when there is
  // somewhere to scroll to, so the wheel is not swallowed for nothing.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (event: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      strip.scrollLeft += event.deltaY;
    };
    // Not React's onWheel: React listens passively, and preventDefault there
    // is ignored.
    strip.addEventListener('wheel', onWheel, { passive: false });
    return () => strip.removeEventListener('wheel', onWheel);
  }, []);

  // The arrows move between tabs and choose as they go, the way a tab strip is
  // expected to. Read from the page, not from `tabs`: the Mac and iPhone apps
  // hide a tab that has nothing behind it there, and the arrows have to step
  // over it.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const shown = [...(stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].filter(
      tab => tab.style.display !== 'none' && !tab.hidden
    );
    const at = shown.findIndex(tab => tab === document.activeElement);
    if (at === -1) return;
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step = event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
    const next =
      event.key === 'Home' ? shown[0] : event.key === 'End' ? shown[shown.length - 1] : step ? shown[(at + step + shown.length) % shown.length] : null;
    if (!next) return;
    event.preventDefault();
    next.focus();
    const id = next.dataset.settingsTab as T | undefined;
    if (id) onChange(id);
  };

  return (
    // The header's bottom rule moves here while Settings is open, so the title
    // and the tabs read as one bar.
    <div data-ui="toolbar" className="flex-shrink-0 border-b border-gray-200 bg-white dark:border-dark-700 dark:bg-dark-900">
      <div
        ref={stripRef}
        role="tablist"
        aria-label={label}
        onKeyDown={onKeyDown}
        className="flex overflow-x-auto scrollbar-hide px-1"
      >
        {tabs.map(tab => {
          const chosen = tab.id === value;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={settingsTabId(idBase, tab.id)}
              data-settings-tab={tab.id}
              aria-selected={chosen}
              aria-controls={settingsPanelId(idBase, tab.id)}
              // One stop in the tab order for the whole strip; the arrows do
              // the rest.
              tabIndex={chosen ? 0 : -1}
              onClick={() => onChange(tab.id)}
              className={`relative flex-auto whitespace-nowrap px-1.5 pb-2.5 pt-1.5 text-center text-[13px] font-medium transition-colors ${
                chosen
                  ? 'text-accent-600 dark:text-accent-300'
                  : 'text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'
              }`}
            >
              {tab.label}
              {/* The mark under the chosen tab, in the tab's own colour. Colour
                  alone would not do: the two greys and the accent are close in
                  the dark theme, and aria-selected is not something you see. */}
              <span
                aria-hidden="true"
                className={`absolute inset-x-1.5 bottom-0 h-0.5 rounded-full ${chosen ? 'bg-current' : 'bg-transparent'}`}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface SettingsPanelProps {
  idBase: string;
  id: string;
  /** The tab's label: a section called the same thing drops its visible title. */
  label: string;
  active: boolean;
  children: ReactNode;
}

/**
 * One tab's sections. Hidden rather than unmounted while another tab is up: a
 * password half typed into "Change password" survives a look at another tab,
 * cloud backup does not ask the server again on every return, and the Pro
 * card's "seen" is counted once per opening of Settings, as it was.
 */
export function SettingsPanel({ idBase, id, label, active, children }: SettingsPanelProps) {
  return (
    <div
      role="tabpanel"
      id={settingsPanelId(idBase, id)}
      aria-labelledby={settingsTabId(idBase, id)}
      data-settings-panel={id}
      hidden={!active}
      className="space-y-5"
    >
      <SettingsTabLabel.Provider value={label}>{children}</SettingsTabLabel.Provider>
    </div>
  );
}
