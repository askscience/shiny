import { setLayout } from '../desktop.js';
import { select, slider, segmented, toggleRow, revealRegion, disposeMotion } from '../../ui/index.js';
import { t } from '../i18n.js';
import { getDesktopLayout, setDesktopLayout, getWearable, setWearable } from '../preferences.js';
import { el, field, sliderField } from './controls.js';
import { BAR_MIN, BAR_MAX } from '../desktop/workspaceRules.js';

/** Build the desktop section with resources owned by its current mount. */
export function createDesktopSection({ on, cleanups, resources }) {
  function buildDesktop() {
    const layout = getDesktopLayout();

    const mode = segmented({
      label: t('settings.desktop.layout', null, 'Layout'),
      value: layout.mode,
      options: [
        { value: 'master', label: t('settings.desktop.mode.tiling', null, 'Tiling'), icon: 'ui/grid' },
        { value: 'columns', label: t('settings.desktop.mode.columns', null, 'Columns'), icon: 'ui/layers' },
        { value: 'windows', label: t('settings.desktop.mode.windows', null, 'Windows'), icon: 'ui/monitor' },
      ],
      onChange: (value) => {
        setDesktopLayout({ ...getDesktopLayout(), mode: value });
        syncTilingControls();
      },
    });
    cleanups.push(() => mode.destroy());

    const orientation = select({
      options: [
        { value: 'left', label: t('common.left', null, 'Left') },
        { value: 'right', label: t('common.right', null, 'Right') },
        { value: 'top', label: t('common.top', null, 'Top') },
        { value: 'bottom', label: t('common.bottom', null, 'Bottom') },
      ],
      onChange: (value) => setDesktopLayout({ ...getDesktopLayout(), orientation: value }),
    });
    orientation.select.value = layout.orientation;

    const ratioControl = slider({
      min: 25, max: 85, step: 5, value: Math.round(layout.master_ratio * 100),
      onInput: (value) => {
        ratio.value.textContent = `${value}%`;
        setDesktopLayout({ ...getDesktopLayout(), master_ratio: value / 100 });
      },
    });
    const ratio = sliderField(t('settings.desktop.masterSize', null, 'Main window size'), `${Math.round(layout.master_ratio * 100)}%`, ratioControl);

    const gapControl = slider({
      min: 0, max: 40, step: 2, value: layout.gap,
      onInput: (value) => {
        gap.value.textContent = `${value}px`;
        setLayout({ gap: value });
      },
    });
    const gap = sliderField(t('settings.desktop.gap', null, 'Gap'), `${layout.gap}px`, gapControl);
    gap.wrap.appendChild(el('p', 'settings-hint', t('settings.desktop.gapHint', null, 'The space between windows and around them: the top bar\'s margins, the gap by the workspace switcher and the distance to the screen edges.')));

    const dotsControl = slider({
      min: BAR_MIN, max: BAR_MAX, step: 1, value: layout.workspace_dots,
      onInput: (value) => {
        dots.value.textContent = String(value);
        setLayout({ workspace_dots: value });
      },
    });
    const dots = sliderField(t('settings.desktop.workspaceDots', null, 'Workspaces in the bar'), String(layout.workspace_dots), dotsControl);

    const tilingControls = el('div', 'settings-tiling-controls');
    cleanups.push(() => disposeMotion(tilingControls));
    tilingControls.append(field(t('settings.desktop.masterSide', null, 'Main window side'), orientation), ratio.wrap);

    // The gap is not a tiling-only value: it also frames the top bar and the
    // window-to-screen edges in every layout, Windows included. Only the
    // master controls disappear with the floating layout.
    const syncTilingControls = () => {
      revealRegion(tilingControls, mode.value !== 'windows');
    };
    syncTilingControls();

    const shortcuts = el('p', 'settings-hint');
    shortcuts.innerHTML = t('settings.desktop.shortcuts', null, 'Shortcuts: <strong>Alt+Enter</strong> full screen · <strong>Alt+H/L</strong> focus · <strong>Alt+,/.</strong> workspace · <strong>Alt+1..9</strong> jump · <strong>Alt+N</strong> new · <strong>Alt+Shift+N</strong> remove.');

    // The wearable face replaces the whole desktop (wearable.js); its own
    // settings button is the way back.
    const wearable = toggleRow({
      label: t('settings.desktop.wearable', null, 'Wearable'),
      hint: t('settings.desktop.wearableHint', null, 'A clock over the assistant\'s animation, no windows, always listening for its name.'),
      checked: getWearable(),
      onChange: (on) => setWearable(on),
    });

    return [
      wearable,
      field(t('settings.desktop.layout', null, 'Layout'), mode, {
        details: tilingControls,
        hint: t('settings.desktop.layoutHint', null, 'Tiling snaps windows into workspaces; Columns lines them up side by side; Windows floats them as draggable, resizable desktop windows.'),
      }),
      gap.wrap,
      dots.wrap,
      shortcuts,
    ];
  }

  /* ── Window surface & top bar (shown in the Appearance panel) ── */


  return buildDesktop();
}
