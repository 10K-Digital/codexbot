import test from 'node:test';
import assert from 'node:assert/strict';
import {routineEditor} from '../dist/routine-editor.mjs';
import {messages} from '../dist/translations.mjs';

class MockNode {
 constructor(tag, attrs = {}, text = '') {
  this.tag = tag;
  this.attrs = {...attrs};
  this.textContent = text;
  this.children = [];
  this.disabled = false;
  this.checked = false;
  if (tag === 'textarea') this.value = text;
  else if ('value' in attrs) this.value = attrs.value;
 }
 get valueAsNumber() {
  if (this.attrs.type !== 'number') return NaN;
  if (this.value === '' || this.value == null) return NaN;
  return Number(this.value);
 }
 setAttribute(name, value) {
  this.attrs[name] = String(value);
 }
 removeAttribute(name) {
  delete this.attrs[name];
 }
 append(...items) {
  for (const item of items) {
   this.children = this.children.filter(x => x !== item);
   this.children.push(item);
  }
 }
 prepend(...items) {
  for (const item of items.reverse()) {
   this.children = this.children.filter(x => x !== item);
   this.children.unshift(item);
  }
 }
 replaceChildren(...items) {
  this.children = [];
  this.append(...items);
 }
}

const el = (...args) => new MockNode(...args);
const button = (text, click) => Object.assign(el('button', {}, text), {click});
const t = (key, params = {}) => Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), key);

function find(node, predicate) {
 if (predicate(node)) return node;
 for (const child of node.children || []) {
  const hit = find(child, predicate);
  if (hit) return hit;
 }
 return null;
}

function findAll(node, predicate, out = []) {
 if (predicate(node)) out.push(node);
 for (const child of node.children || []) findAll(child, predicate, out);
 return out;
}

test('routineEditor rejects null or non-object routine inputs', () => {
 for (const bad of [null, undefined, 'routine', 42]) {
  assert.throws(
   () => routineEditor(bad, {el, button, t, save: async () => {}, timezone: 'UTC'}),
   {name: 'TypeError', message: 'Rotina inválida.'}
  );
 }
});

test('switching from once routine to weekly defaults minute to 0 and saves valid schedule', async () => {
 const saved = [];
 const future = new Date(Date.now() + 7200000).toISOString();
 const box = routineEditor(
  {id: 'r1', prompt: 'Checar status', schedule: {kind: 'once', at: future}},
  {el, button, t, save: async body => saved.push(body), timezone: 'UTC'}
 );

 const select = find(box, n => n.tag === 'select');
 const submit = find(box, n => n.tag === 'button');
 const error = find(box, n => n.attrs.role === 'alert');

 select.value = 'weekly';
 select.onchange();

 await submit.click();
 assert.equal(error.textContent, '');
 assert.equal(saved.length, 1);
 assert.equal(saved[0].id, 'r1');
 assert.equal(saved[0].timezone, 'UTC');
 assert.deepEqual(saved[0].schedule, {kind: 'weekly', days: [1, 2, 3, 4, 5], hours: [9], minute: 0});
});

test('corrupted once timestamp falls back safely without crashing render', () => {
 const box = routineEditor(
  {id: 'r2', prompt: 'Executar', schedule: {kind: 'once', at: 'not-a-valid-date'}},
  {el, button, t, save: async () => {}, timezone: 'UTC'}
 );
 const dt = find(box, n => n.tag === 'input' && n.attrs.type === 'datetime-local');
 assert.match(dt.value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
});

test('empty or whitespace prompt is rejected client-side and undefined prompt renders empty', async () => {
 let saveCalls = 0;
 const box = routineEditor(
  {id: 'r3', prompt: undefined, cron: '0 9 * * 1-5'},
  {el, button, t, save: async () => { saveCalls++; }, timezone: 'UTC'}
 );
 const textarea = find(box, n => n.tag === 'textarea');
 const submit = find(box, n => n.tag === 'button');
 const error = find(box, n => n.attrs.role === 'alert');

 assert.equal(textarea.value, '');
 textarea.value = '   \n\t  ';
 await submit.click();
 assert.equal(saveCalls, 0);
 assert.equal(error.textContent, 'Informe as instruções da rotina.');
 assert.equal(textarea.attrs['aria-invalid'], 'true');

 textarea.value = 'Nova instrução';
 textarea.oninput();
 assert.equal(error.textContent, '');
 assert.equal('aria-invalid' in textarea.attrs, false);
});

test('concurrent submit clicks are blocked by re-entrancy guard and aria-busy resets', async () => {
 let release;
 let saveCalls = 0;
 const box = routineEditor(
  {id: 'r4', prompt: 'Enviar resumo', cron: '0 9 * * 1-5'},
  {
   el, button, t, timezone: 'UTC',
   save: () => new Promise(resolve => {
    saveCalls++;
    release = resolve;
   })
  }
 );
 const submit = find(box, n => n.tag === 'button');

 const first = submit.click();
 assert.equal(submit.disabled, true);
 assert.equal(submit.attrs['aria-busy'], 'true');

 const second = submit.click();
 assert.equal(saveCalls, 1);

 release();
 await Promise.all([first, second]);
 assert.equal(submit.disabled, false);
 assert.equal('aria-busy' in submit.attrs, false);
});

test('non-Error rejection displays fallback message instead of undefined', async () => {
 const box = routineEditor(
  {id: 'r5', prompt: 'Executar', cron: '0 9 * * 1-5'},
  {el, button, t, save: async () => { throw null; }, timezone: 'UTC'}
 );
 const submit = find(box, n => n.tag === 'button');
 const error = find(box, n => n.attrs.role === 'alert');

 await submit.click();
 assert.equal(error.textContent, 'Não foi possível salvar a rotina.');
});

test('fields.onchange marks schedule changed and empty minute fails closed', async () => {
 const saved = [];
 const box = routineEditor(
  {id: 'r6', prompt: 'Checar fila', cron: '0 9 * * 1-5'},
  {el, button, t, save: async body => saved.push(body), timezone: 'UTC'}
 );
 const fields = find(box, n => n.attrs.class === 'schedule-fields');
 const submit = find(box, n => n.tag === 'button');
 const error = find(box, n => n.attrs.role === 'alert');
 const checkboxes = findAll(fields, n => n.tag === 'input' && n.attrs.type === 'checkbox');
 const minuteInput = find(fields, n => n.tag === 'input' && n.attrs.type === 'number');

 // Toggle Sunday on via onchange
 checkboxes[0].checked = true;
 fields.onchange();
 await submit.click();
 assert.equal(saved.length, 1);
 assert.deepEqual(saved[0].schedule.days, [0, 1, 2, 3, 4, 5]);

 // Empty minute input must fail closed
 minuteInput.value = '';
 fields.onchange();
 await submit.click();
 assert.equal(saved.length, 1);
 assert.equal(error.textContent, 'Minuto inválido.');
});

test('custom cron is preserved when schedule is not modified', async () => {
 const saved = [];
 const box = routineEditor(
  {id: 'r7', prompt: 'Custom cron', cron: '*/15 9-17 1,15 * *'},
  {el, button, t, save: async body => saved.push(body), timezone: 'UTC'}
 );
 const submit = find(box, n => n.tag === 'button');
 const summary = find(box, n => n.attrs['aria-live'] === 'polite');

 assert.equal(summary.textContent, 'Agendamento personalizado preservado. Altere a frequência apenas se desejar substituí-lo.');
 await submit.click();
 assert.deepEqual(saved, [{id: 'r7', prompt: 'Custom cron'}]);
});

test('past once date fails closed when modified', async () => {
 let saveCalls = 0;
 const box = routineEditor(
  {id: 'r8', prompt: 'Disparo único', schedule: {kind: 'once', at: new Date(Date.now() + 7200000).toISOString()}},
  {el, button, t, save: async () => { saveCalls++; }, timezone: 'UTC'}
 );
 const fields = find(box, n => n.attrs.class === 'schedule-fields');
 const dt = find(fields, n => n.tag === 'input' && n.attrs.type === 'datetime-local');
 const submit = find(box, n => n.tag === 'button');
 const error = find(box, n => n.attrs.role === 'alert');

 dt.value = '2020-01-01T10:00';
 fields.onchange();
 await submit.click();
 assert.equal(saveCalls, 0);
 assert.equal(error.textContent, 'Escolha uma data e horário no futuro.');
});

test('interval and monthly schedules render and save valid payloads', async () => {
 const saved = [];
 const box = routineEditor(
  {id: 'r9', prompt: 'Checar métricas', cron: '15 8-20/3 * * 1-5'},
  {el, button, t, save: async body => saved.push(body), timezone: 'UTC'}
 );
 const select = find(box, n => n.tag === 'select');
 const submit = find(box, n => n.tag === 'button');

 assert.equal(select.value, 'interval');
 select.onchange();
 await submit.click();
 assert.deepEqual(saved[0].schedule, {kind: 'interval', days: [1, 2, 3, 4, 5], start: 8, end: 20, every: 3, minute: 15});

 select.value = 'monthly';
 select.onchange();
 await submit.click();
 assert.deepEqual(saved[1].schedule, {kind: 'monthly', day: 1, hours: [9], minute: 15});
});

test('save rejection with Error displays message and re-enables button', async () => {
 const box = routineEditor(
  {id: 'r10', prompt: 'Executar', cron: '0 9 * * 1-5'},
  {el, button, t, save: async () => { throw new Error('Falha no servidor'); }, timezone: 'UTC'}
 );
 const submit = find(box, n => n.tag === 'button');
 const error = find(box, n => n.attrs.role === 'alert');

 await submit.click();
 assert.equal(error.textContent, 'Falha no servidor');
 assert.equal(submit.disabled, false);
 assert.equal('aria-busy' in submit.attrs, false);
});

test('new routine-editor error messages have en and es translations', () => {
 for (const key of [
  'Informe as instruções da rotina.',
  'Não foi possível salvar a rotina.',
  'Agendamento inválido.',
  'Rotina inválida.'
 ]) {
  assert.ok(messages[key]?.en, `missing en translation for ${key}`);
  assert.ok(messages[key]?.es, `missing es translation for ${key}`);
 }
});
