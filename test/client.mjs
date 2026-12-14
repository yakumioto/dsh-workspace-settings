import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const file = fileURLToPath(new URL('../client/client.js', import.meta.url))
let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      loaded = def
    },
  },
}

// DOM stubs for CSS injection.
const head = []
globalThis.document = {
  createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
  head: { appendChild: (node) => head.push(node) },
}

const req = createRequire(import.meta.url)
new Function(readFileSync(file, 'utf8'))()

if (!loaded) throw new Error('bundle did not call __ModuleLoader__.load')
if (loaded.id !== '@yakumioto/dsh-workspace-settings') throw new Error(`unexpected id ${loaded.id}`)

const mod = loaded.factory((id) => {
  if (id === 'react') return req('react')
  if (id === 'react/jsx-runtime') return req('react/jsx-runtime')
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Button: () => null, Modal: () => null, IconDataOutlineRegular: () => null }
  throw new Error(`unexpected require ${id}`)
})

if (mod.name !== 'workspace-settings') throw new Error(`bad name ${mod.name}`)
if (typeof mod.apply !== 'function') throw new Error('missing apply')

// Fake client context: record effect/inject/register calls.
const effects = []
const injections = []
const registrations = []
const menus = []
const toasts = []
const dicts = []
const ctx = {
  effect(fn, label) { effects.push(label); const d = fn(); return d ?? (() => {}) },
  locale: {
    register(ns, dict) { dicts.push({ ns, langs: Object.keys(dict) }) },
    bind(ns) { return (key, params) => `${ns}:${key}` },
  },
  slots: {
    inject(name, cb) {
      injections.push(name)
      const out = cb()
      if (out !== null && typeof out === 'object' && typeof out.next === 'function') {
        let step = out.next()
        while (step.done !== true) step = out.next()
        return () => {}
      }
      return out
    },
    register(def, comp) { registrations.push(def); return () => {} },
  },
  contextMenus: {
    register(def) { menus.push(def); return () => {} },
    notify(text, success) { toasts.push({ text, success }) },
  },
  remote: {
    settings: { describe: async () => ({ ok: true, value: { namespaces: [] } }) },
    models: { catalog: async () => ({ ok: true, value: { default: { provider: 'p', model: 'm' }, groups: [] } }) },
  },
}

mod.apply(ctx)
if (effects.length !== 3) throw new Error(`expected 3 effects, got ${effects.length}`)
if (dicts[0]?.langs.join(',') !== 'zh,en') throw new Error('locale dicts wrong')
if (!injections.includes('shell.overlay')) throw new Error('slot not injected')
if (registrations.length !== 2) throw new Error(`expected 2 slot registrations, got ${registrations.length}`)
if (!registrations.some(def => def.name === 'shell.overlay' && def.id === 'workspace-settings.dialog')) throw new Error('overlay slot missing')
if (!registrations.some(def => def.name === 'contextMenu.icon' && def.key === 'workspace-settings.open')) throw new Error('icon slot missing')
if (menus.length !== 1 || menus[0].target !== 'workspace') throw new Error('menu not registered')
if (typeof menus[0].resolve !== 'function') throw new Error('menu resolve missing')
const actions = menus[0].resolve({ workspaceId: 'w1', path: '/p', displayTitle: 'P' }, undefined)
if (actions.length !== 1 || typeof actions[0].run !== 'function') throw new Error('menu action wrong')
if (actions[0].icon?.key !== 'workspace-settings.open') throw new Error('menu icon missing')
if (actions[0].label !== 'workspace-settings:menu.open') throw new Error(`menu label ${actions[0].label}`)

// Render the dialog component shallowly with stubbed primitives by hooking React.createElement.
console.log('SMOKE PASS', { effects, injections, menuId: menus[0].id })

// --- dialog save path -------------------------------------------------------
// The settings server only sees the array this handler writes. A directory with
// no record yet must gain one; otherwise saving a model for a new directory is a
// silent no-op.

function makeFakeReact() {
  const hooks = []
  const effectQueue = []
  let cursor = 0
  let dirty = false

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

  const createElement = (type, props, ...children) => {
    const flat = []
    const push = (child) => {
      if (Array.isArray(child)) child.forEach(push)
      else if (child !== null && child !== undefined && child !== false) flat.push(child)
    }
    children.forEach(push)
    return { type, props: { ...(props ?? {}), children: flat } }
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement,
    useState(initial) {
      const index = cursor++
      let slot = hooks[index]
      if (slot === undefined) {
        slot = hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      }
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        dirty = true
      }]
    },
    useEffect(effect, deps) {
      const index = cursor++
      let slot = hooks[index]
      if (slot === undefined) {
        slot = hooks[index] = { effect, deps, ran: false }
      } else {
        slot.effect = effect
        slot.deps = deps
      }
      const changed = !slot.ran || !sameDeps(slot.deps, deps)
      slot.ran = true
      slot.deps = deps
      if (changed) effectQueue.push(effect)
    },
  }

  async function render(component, props) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      cursor = 0
      dirty = false
      const tree = component(props)
      const effects = effectQueue.splice(0)
      for (const effect of effects) effect()
      // Let the load promise's then callbacks run before deciding whether
      // another pass is needed.
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) return tree
    }
    throw new Error('dialog did not settle')
  }

  return { React, render }
}

function findElement(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElement(item, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (predicate(node)) return node
  for (const value of Object.values(node.props ?? {})) {
    const hit = findElement(value, predicate)
    if (hit !== undefined) return hit
  }
  return undefined
}

const Button = () => null
const Modal = () => null
const IconDataOutlineRegular = () => null

const rows = [
  { workspaceId: 'parent', path: '/work/a', title: 'A' },
  { workspaceId: 'child', path: '/work/a/sub', title: 'A / Sub' },
  { workspaceId: 'grandchild', path: '/work/a/sub/deep', title: 'A / Sub / Deep' },
]
const catalog = {
  default: { provider: 'p', model: 'global' },
  groups: [{ id: 'p', name: 'P', models: [
    { id: 'm', name: 'M' },
    { id: 'own', name: 'Own' },
    { id: 'global', name: 'G' },
  ] }],
}

/**
 * Mount the dialog the way the overlay slot does and settle it.
 * @returns {{ tree: object, follow: object, saved: object[], rerender: () => Promise<object> }}
 */
async function renderDialog({ records, request, saves = [], catalogOverride = catalog, rowsOverride = rows, result = { ok: true }, catalogOn = 'models', expectReady = true }) {
  const fake = makeFakeReact()
  const instance = loaded.factory((id) => {
    if (id === 'react') return fake.React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Button, Modal, IconDataOutlineRegular }
    throw new Error(`unexpected require ${id}`)
  })

  let overlay
  const ctx = {
    effect(fn) { fn(); return () => {} },
    locale: {
      register() {},
      bind() {
        return (key, params) => params === undefined
          ? key
          : `${key}|${params.name ?? ''}|${params.model ?? ''}|${params.message ?? ''}`
      },
    },
    slots: {
      inject(name, callback) {
        const out = callback()
        if (out !== null && typeof out === 'object' && typeof out.next === 'function') {
          let step = out.next()
          while (step.done !== true) step = out.next()
        }
        return () => {}
      },
      register(def, component) {
        if (def.name === 'shell.overlay') overlay = { def, component }
        return () => {}
      },
    },
    contextMenus: { register() { return () => {} }, notify() {} },
    get: (name) => name === 'workspaces' ? { list: { getSnapshot: () => ({ items: rowsOverride }) } } : undefined,
    remote: {
      settings: {
        describe: async () => ({
          ok: true,
          value: { namespaces: [{ ns: 'workspace-settings', revision: 9, value: { workspaces: records } }] },
        }),
      },
      // The current Host serves the catalog from `models`; the older one from `session`.
      ...(catalogOn === 'models' ? { models: { catalog: async () => ({ ok: true, value: catalogOverride }) } } : {}),
      ...(catalogOn === 'session' ? { session: { modelCatalog: async () => ({ ok: true, value: catalogOverride }) } } : {}),
    },
  }
  instance.apply(ctx)

  const injected = overlay.def.inject()
  const save = async (next, revision) => { saves.push({ next, revision }); return result }
  const element = overlay.component({
    ...injected,
    save,
    useRequest: () => request,
    t: ctx.locale.bind('workspace-settings'),
  })
  /** The dialog helper, holding the tree of the latest pass. */
  const dialog = {
    tree: undefined,
    follow: undefined,
    saved: saves,
    rerender: async () => {
      dialog.tree = await fake.render(element.type, element.props)
      return dialog.tree
    },
  }
  const tree = await dialog.rerender()
  const select = findElement(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'dialog.model')
  if (expectReady) {
    assert.ok(select, 'model select rendered')
    dialog.follow = select.props.children[0]
  }
  return dialog
}

/** Pick a model in the latest pass, then render again so the save sees it. */
async function pickModel(dialog, key) {
  const select = findElement(dialog.tree, (node) => node.type === 'select' && node.props['aria-label'] === 'dialog.model')
  select.props.onChange({ target: { value: key } })
  return dialog.rerender()
}

/** Press Save in the latest pass and let the settings call settle. */
async function clickSave(dialog) {
  const button = findElement(dialog.tree, (node) => node.type === Button && node.props.children[0] === 'dialog.save')
  assert.ok(button, 'save button rendered')
  button.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

{
  const saves = []
  const dialog = await renderDialog({
    records: [],
    request: { workspaceId: 'w1', path: '/work/a', name: 'A', token: 1 },
    saves,
  })
  await pickModel(dialog, `p${'\u0000'}m`)
  await clickSave(dialog)

  assert.deepEqual(saves, [{
    next: [{ path: '/work/a', defaultModel: { provider: 'p', model: 'm' } }],
    revision: 9,
  }])
  console.log('SAVE PASS')
}

// --- dialog inheritance ------------------------------------------------------
// A directory nested under another one has no record of its own, so its default
// comes from the directory above it. The picker has to name that Workspace
// instead of claiming the global default applies.

{
  const parentRecord = { path: '/work/a', defaultModel: { provider: 'p', model: 'm' } }
  const child = await renderDialog({
    records: [parentRecord],
    request: { workspaceId: 'child', path: '/work/a/sub', name: 'A / Sub', token: 1 },
  })
  assert.equal(
    child.follow.props.children[0],
    'dialog.followInherited|A|P · M|',
    'the picker names the directory the default comes from',
  )

  const grandchild = await renderDialog({
    records: [parentRecord],
    request: { workspaceId: 'grandchild', path: '/work/a/sub/deep', name: 'A / Sub / Deep', token: 2 },
  })
  assert.equal(grandchild.follow.props.children[0], 'dialog.followInherited|A|P · M|')

  const own = await renderDialog({
    records: [parentRecord, { path: '/work/a/sub', defaultModel: { provider: 'p', model: 'own' } }],
    request: { workspaceId: 'child', path: '/work/a/sub', name: 'A / Sub', token: 3 },
  })
  assert.equal(own.follow.props.children[0], 'dialog.follow||P · G|', 'a record of its own keeps the global wording')

  const stale = await renderDialog({
    records: [{ path: '/work/a', defaultModel: { provider: 'p', model: 'gone' } }],
    request: { workspaceId: 'child', path: '/work/a/sub', name: 'A / Sub', token: 4 },
  })
  const warning = findElement(stale.tree, (node) => node.type === 'p' && String(node.props.className).includes('dws-warning'))
  assert.ok(warning, 'a stale inherited default is called out')
  assert.equal(warning.props.children[0], 'dialog.staleInherited|A||')
  console.log('INHERIT PASS')
}

// --- any working directory ---------------------------------------------------
// A record names a directory, so the dialog has to be able to aim at one the
// sidebar never registered, and to turn an older Workspace-keyed record into
// one that names the directory it resolved to.

{
  const saves = []
  const dialog = await renderDialog({
    records: [],
    request: { workspaceId: 'child', path: '/work/a/sub', name: 'A / Sub', token: 1 },
    saves,
  })
  const input = findElement(dialog.tree, (node) => node.type === 'input' && node.props['aria-label'] === 'dialog.directory')
  assert.ok(input, 'directory field rendered')
  assert.equal(input.props.value, '/work/a/sub', 'the field starts on the directory the menu named')

  input.props.onChange({ target: { value: '/work/other/' } })
  await dialog.rerender()
  await pickModel(dialog, `p${'\u0000'}m`)
  await clickSave(dialog)

  assert.deepEqual(saves, [{
    next: [{ path: '/work/other', defaultModel: { provider: 'p', model: 'm' } }],
    revision: 9,
  }], 'a directory the sidebar never registered gets its own record')
  console.log('DIRECTORY PASS')
}

{
  const saves = []
  const dialog = await renderDialog({
    records: [{ workspaceId: 'child', defaultModel: { provider: 'p', model: 'own' } }],
    request: { workspaceId: 'child', path: '/work/a/sub', name: 'A / Sub', token: 1 },
    saves,
  })
  // An older record names the Workspace; the dialog shows the model it applies.
  const select = findElement(dialog.tree, (node) => node.type === 'select' && node.props['aria-label'] === 'dialog.model')
  assert.equal(select.props.value, `p${'\u0000'}own`, 'an older record still shows its model')
  await clickSave(dialog)

  assert.deepEqual(saves, [{
    next: [{ path: '/work/a/sub', defaultModel: { provider: 'p', model: 'own' } }],
    revision: 9,
  }], 'saving turns an older record into a directory record')
  console.log('LEGACY PASS')
}

{
  const dialog = await renderDialog({
    records: [],
    request: { workspaceId: 'child', path: '/work/a/sub', name: 'A / Sub', token: 1 },
  })
  const input = findElement(dialog.tree, (node) => node.type === 'input' && node.props['aria-label'] === 'dialog.directory')
  input.props.onChange({ target: { value: 'relative/dir' } })
  await dialog.rerender()
  const button = findElement(dialog.tree, (node) => node.type === Button && node.props.children[0] === 'dialog.save')
  assert.equal(button.props.disabled, true, 'a relative path cannot be saved')
  console.log('INVALID PASS')
}

{
  // A Host before DSH 0.2.3 serves the catalog from `session` instead.
  const saves = []
  const dialog = await renderDialog({
    records: [],
    request: { workspaceId: 'w1', path: '/work/a', name: 'A', token: 1 },
    saves,
    catalogOn: 'session',
  })
  await pickModel(dialog, `p${'\u0000'}m`)
  await clickSave(dialog)
  assert.deepEqual(saves, [{
    next: [{ path: '/work/a', defaultModel: { provider: 'p', model: 'm' } }],
    revision: 9,
  }], 'the older catalog call still fills the list')
  console.log('OLD-API PASS')
}

{
  // Neither namespace serves a catalog: say so instead of an empty dropdown.
  const dialog = await renderDialog({
    records: [],
    request: { workspaceId: 'w1', path: '/work/a', name: 'A', token: 1 },
    catalogOn: 'none',
    expectReady: false,
  })
  const alert = findElement(dialog.tree, (node) => node.type === 'p' && node.props.role === 'alert')
  assert.ok(alert, 'the failure is shown')
  const text = [].concat(alert.props.children ?? []).join('')
  assert.match(text, /^dialog\.loadFailed\|/, 'it names the model list')
  assert.equal(findElement(dialog.tree, (node) => node.type === 'select'), undefined, 'no empty dropdown')
  console.log('NO-CATALOG PASS')
}
