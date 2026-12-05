/**
 * templates.js — Word's starting documents ("New from template").
 *
 * The same set the PDF app offered for writing (blank, letter, invoice,
 * report, notes), written in the user's language from Word's catalogues. The
 * server gives each its design (src/templates.rs: theme, header, page
 * numbers); the agent's `doc_create { template }` uses the English
 * skeletons there.
 */

export const TEMPLATE_LIST = [
  { id: 'blank', icon: 'ui/doc', name: 'Blank', sub: 'An empty page' },
  { id: 'letter', icon: 'ui/mail', name: 'Letter', sub: 'Date, greeting and signature' },
  { id: 'invoice', icon: 'ui/calc', name: 'Invoice', sub: 'Items, quantities and total' },
  { id: 'report', icon: 'ui/heading', name: 'Report', sub: 'Summary, details, conclusions' },
  { id: 'notes', icon: 'ui/list', name: 'Notes', sub: 'A quick list' },
];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The starting HTML and title of template `id`. `t(key, vars, fallback)` is
 * the i18n lookup; `locale` formats today's date.
 */
export function templateDocument(id, t, locale) {
  let today;
  try {
    today = new Date().toLocaleDateString(locale || undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  } catch (_) {
    today = new Date().toLocaleDateString();
  }
  const tr = (key, fallback) => esc(t(`plugin.word.tpl.${key}`, null, fallback));
  switch (id) {
    case 'letter':
      return {
        title: t('plugin.word.tpl.letterTitle', null, 'Subject of the letter'),
        html: `<p>${esc(today)}</p>
<p>${tr('letterGreeting', 'Dear …,')}</p>
<p>${tr('letterBody', 'Write the letter here.')}</p>
<p>${tr('letterClosing', 'Kind regards,')}<br>${tr('letterName', 'Name Surname')}</p>`,
      };
    case 'invoice':
      return {
        title: t('plugin.word.tpl.invoiceTitle', null, 'Invoice no. 1'),
        html: `<p><strong>${tr('invoiceFrom', 'From')}:</strong> ${tr('invoiceFromValue', 'Your name, address')}<br>
<strong>${tr('invoiceTo', 'To')}:</strong> ${tr('invoiceToValue', 'Customer, address')}<br>
<strong>${tr('invoiceDate', 'Date')}:</strong> ${esc(today)}</p>
<table><thead><tr><th>${tr('invoiceItem', 'Item')}</th><th>${tr('invoiceQty', 'Qty')}</th><th>${tr('invoicePrice', 'Price')}</th></tr></thead>
<tbody><tr><td>${tr('invoiceService', 'Service')}</td><td>1</td><td>100,00 €</td></tr>
<tr><td><strong>${tr('invoiceTotal', 'Total')}</strong></td><td></td><td><strong>100,00 €</strong></td></tr></tbody></table>
<p>${tr('invoiceTerms', 'Payment within 30 days.')}</p>`,
      };
    case 'report':
      return {
        title: t('plugin.word.tpl.reportTitle', null, 'Report title'),
        html: `<p>${tr('reportLead', 'Two or three sentences on what this is about.')}</p>
<h2>${tr('reportDetails', 'Details')}</h2>
<ul><li>${tr('reportPoint1', 'First point')}</li><li>${tr('reportPoint2', 'Second point')}</li></ul>
<h2>${tr('reportConclusions', 'Conclusions')}</h2>
<p>${tr('reportEnd', 'What follows from this.')}</p>`,
      };
    case 'notes':
      return {
        title: t('plugin.word.tpl.notesTitle', null, 'Notes'),
        html: `<p>${esc(today)}</p><ul><li><br></li></ul>`,
      };
    default:
      return { title: '', html: '<p><br></p>' };
  }
}
