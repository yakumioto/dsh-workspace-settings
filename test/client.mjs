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
    session: { modelCatalog: async () => ({ ok: true, value: { default: { provider: 'p', model: 'm' }, groups: [] } }) },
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
// The settings server only sees the array this handler writes. A workspace with
// no record yet must gain one; otherwise saving a model for a new workspace is a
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

{
  const fake = makeFakeReact()
  const Button = () => null
  const Modal = () => null
  const IconDataOutlineRegular = () => null
  const mod2 = loaded.factory((id) => {
    if (id === 'react') return fake.React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Button, Modal, IconDataOutlineRegular }
    throw new Error(`unexpected require ${id}`)
  })

  let overlay
  const ctx2 = {
    effect(fn) { fn(); return () => {} },
    locale: {
      register() {},
      bind() { return (key) => key },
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
    remote: {
      settings: { describe: async () => ({ ok: true, value: { namespaces: [] } }) },
      session: { modelCatalog: async () => ({ ok: true, value: { default: { provider: 'p', model: 'm' }, groups: [] } }) },
    },
  }
  mod2.apply(ctx2)

  const request = { workspaceId: 'w1', name: 'P', token: 1 }
  const catalog = {
    default: { provider: 'p', model: 'm' },
    groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
  }
  // The workspace has no record yet: this is the first time a model is picked.
  const load = async () => ({ revision: 4, workspaces: [], entry: null, catalog })
  let saved
  const save = async (workspaceId, next, revision) => {
    saved = { workspaceId, next, revision }
    return { ok: true }
  }
  const close = () => {}

  const dialog = overlay.component({
    useRequest: () => request,
    load,
    save,
    close,
    t: (key) => key,
  })
  let tree = await fake.render(dialog.type, dialog.props)

  const modelSelect = findElement(tree, (element) => element.type === 'select' && element.props['aria-label'] === 'dialog.model')
  assert.ok(modelSelect, 'model select rendered')
  modelSelect.props.onChange({ target: { value: 'p\u0000m' } })

  tree = await fake.render(dialog.type, dialog.props)
  const saveButton = findElement(tree, (element) => element.type === Button && element.props.children[0] === 'dialog.save')
  assert.ok(saveButton, 'save button rendered')
  saveButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.deepEqual(saved, {
    workspaceId: 'w1',
    next: [{ workspaceId: 'w1', defaultModel: { provider: 'p', model: 'm' } }],
    revision: 4,
  })
  console.log('SAVE PASS')
}
