/**
 * coreWidgets.js — the widgets the desktop has without any plugin: the
 * clock with the weather (the same reading as the top bar, hudLeft.js).
 * Same shape as a plugin's `web/widget.js` entry plus its widgets.json line.
 */
import { icon } from '../../ui/icon.js';
import { widgetHead } from '../../ui/components/widget.js';
import { getLocale, t } from '../i18n.js';
import { getWeatherState } from '../hudLeft.js';
import { formatLocationTime } from '../clockShared.js';
import { forecastDayLabel, tempText, weatherIconStem, weatherLabel } from '../weatherShared.js';

function div(className, text) {
  const el = document.createElement('div');
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

const clock = {
  id: 'clock',
  name: 'Clock and weather',
  description: 'The time, the date and the weather where you are',
  icon: 'hud/clock',
  sizes: ['2x1', '2x2', '4x2'],
  default: '2x2',
  mount(el, ctx) {
    el.classList.add('core-clock-widget');
    let size = ctx.size;
    let timer = 0;

    function draw() {
      const now = new Date();
      const locale = getLocale();
      const w = getWeatherState();
      const zone = w?.timezone || undefined;
      el.textContent = '';
      el.dataset.size = `${size.w}x${size.h}`;
      const date = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: zone }).format(now);
      if (size.h > 1) el.append(widgetHead({ icon: 'ui/calendar', label: date }));
      const time = div('core-clock-time', formatLocationTime(now, zone, locale));
      el.append(time);
      if (size.h === 1) {
        const line = div('core-clock-line', date);
        if (w?.current) line.textContent = `${date} · ${tempText(w.current.temp)}`;
        el.append(line);
        return;
      }
      if (!w?.current) {
        el.append(div('core-clock-line', t('widgets.core.clock.noWeather', null, 'Weather not available')));
        return;
      }
      const today = w.daily?.[0];
      const now2 = div('core-clock-weather');
      now2.append(icon(`insights/${weatherIconStem(w.current.code)}`, { size: 30 }));
      const txt = div('core-clock-weather-text');
      txt.append(div('core-clock-temp', `${tempText(w.current.temp)} ${weatherLabel(w.current.code)}`));
      if (today) {
        txt.append(div('core-clock-range', t('widgets.core.clock.range', { max: tempText(today.max), min: tempText(today.min) }, `Max ${tempText(today.max)} · Min ${tempText(today.min)}`)));
      }
      now2.append(txt);
      el.append(now2);
      if (size.w >= 4 && Array.isArray(w.daily) && w.daily.length > 1) {
        const days = div('core-clock-days');
        w.daily.slice(1, 5).forEach((d, i) => {
          const day = div('core-clock-day');
          day.append(div('core-clock-day-name', forecastDayLabel(d.date, i + 1, locale)));
          day.append(icon(`insights/${weatherIconStem(d.code)}`, { size: 20 }));
          day.append(div('core-clock-day-temp', `${tempText(d.max)} / ${tempText(d.min)}`));
          days.append(day);
        });
        el.append(days);
      }
    }

    function tick() {
      clearTimeout(timer);
      draw();
      // Wake on the next minute.
      timer = setTimeout(tick, 60000 - (Date.now() % 60000) + 50);
    }

    const onWeather = () => draw();
    window.addEventListener('weather:update', onWeather);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    tick();
    return {
      resize(next) { size = next; draw(); },
      unmount() {
        clearTimeout(timer);
        off();
        window.removeEventListener('weather:update', onWeather);
      },
    };
  },
};

export const CORE_WIDGETS = [clock];
