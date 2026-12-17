// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/setup/setup.ts

import type {Document, Node} from '../dom-types.ts'
import {patchFocus} from '../document/patchFocus.ts'
import {prepareDocument} from '../document/prepareDocument.ts'
import {dispatchEvent, dispatchUIEvent} from '../event/index.ts'
import {defaultKeyMap as defaultKeyboardMap} from '../keyboard/keyMap.ts'
import {defaultKeyMap as defaultPointerMap} from '../pointer/keyMap.ts'
import {type Options, PointerEventsCheckLevel} from '../options.ts'
import {
  ApiLevel,
  type LevelRefs,
  attachClipboardStubToView,
  getDocumentFromNode,
  getWindow,
  setLevelRef,
} from '../utils/index.ts'
import {
  defaultAdvanceTimers,
  markTimers,
  yieldBetweenActions,
} from '../utils/misc/wait.ts'
import {System} from '../system/index.ts'
import {userEventApi} from './api.ts'
import {wrapAsync} from './wrapAsync.ts'
import {resolveConfigSource} from './dtl.ts'
import {type DirectOptions} from './directApi.ts'
import {describeCall, tracePromise, tracing} from '@ctrl/dom/internal'

/**
 * Option defaults; `document` is left out. Upstream captures `globalThis.document` at import time,
 * which misses environments that install the document after importing user-event (or replace it
 * per test): getDocument() reads it per call instead. Plain data, so createConfig's spread stays
 * on V8's fast object-clone path (a `document` getter here was ~30% of a warm setup()).
 */
type Defaults = Omit<Config, 'document'> & {document?: Document}

/**
 * Default options applied when API is called per `userEvent.anyApi()`
 */
const defaultOptionsDirect: Defaults = {
  applyAccept: true,
  autoModify: true,
  delay: 0,
  keyboardMap: defaultKeyboardMap,
  pointerMap: defaultPointerMap,
  pointerEventsCheck: PointerEventsCheckLevel.EachApiCall,
  skipAutoClose: false,
  skipClick: false,
  skipHover: false,
  writeToClipboard: false,
  advanceTimers: defaultAdvanceTimers,
}

/**
 * Default options applied when API is called per `userEvent().anyApi()`
 */
const defaultOptionsSetup: Defaults = {
  ...defaultOptionsDirect,
  writeToClipboard: true,
}

export type UserEventApi = typeof userEventApi

export type UserEvent = {
  readonly setup: (...args: Parameters<typeof setupSub>) => UserEvent
} & {
  readonly [k in keyof UserEventApi]: (
    ...args: Parameters<UserEventApi[k]>
  ) => ReturnType<UserEventApi[k]>
}

export type Instance = UserEventApi & {
  config: Config
  dispatchEvent: typeof dispatchEvent
  dispatchUIEvent: typeof dispatchUIEvent
  system: System
  levelRefs: LevelRefs
}

export type Config = Required<Options>

export function createConfig(
  options: Options = {},
  defaults: Defaults = defaultOptionsSetup,
  node?: Node,
): Config {
  const document = getDocument(options, node, defaults)

  return {
    ...defaults,
    ...options,
    document,
  }
}

/**
 * Start a "session" with userEvent.
 * All APIs returned by this function share an input device state and a default configuration.
 */
export function setupMain(options: Options = {}) {
  const config = createConfig(options)
  prepareDocument(config.document)
  patchFocus(getWindow(config.document).HTMLElement)

  const view =
    config.document.defaultView ??
    /* istanbul ignore next */ (globalThis as {window?: any}).window
  attachClipboardStubToView(view)

  return createInstance(config).api
}

/**
 * Setup in direct call per `userEvent.anyApi()`
 */
export function setupDirect(
  {keyboardState, pointerState, ...options}: DirectOptions = {},
  node?: Node,
) {
  const config = createConfig(options, defaultOptionsDirect, node)
  prepareDocument(config.document)
  patchFocus(getWindow(config.document).HTMLElement)

  // A direct call runs one action. Only setup() needs the full bound API.
  return createSession(config, pointerState ?? keyboardState)
}

/**
 * Create a set of callbacks with different default settings but the same state.
 */
export function setupSub(this: Instance, options: Options) {
  return createInstance({...this.config, ...options}, this.system).api
}

type Action = keyof UserEventApi

export function runAction<K extends Action>(
  instance: Instance,
  name: K,
  args: Parameters<UserEventApi[K]>,
): ReturnType<UserEventApi[K]>
export function runAction(instance: Instance, name: Action, args: unknown[]) {
  const impl = instance[name]
  setLevelRef(instance, ApiLevel.Call)
  const run = () =>
    wrapAsync(() => {
      markTimers(instance.config)
      return waitAfterAction(instance, Reflect.apply(impl, instance, args))
    })
  // Mixed setups (stock RTL + this package) resolve the config source once.
  const pending = resolveConfigSource()
  const go = pending === undefined ? run : () => pending.then(run)
  if (!tracing()) return go()
  return tracePromise(
    `user-event.${name}`,
    describeCall(`user.${name}`, args),
    go,
  )
}

// The pending wait needs the instance and result. Keeping its callback outside the API
// wrapper lets the caller's arguments be collected while a long-running action is pending.
function waitAfterAction(instance: Instance, result: Promise<unknown>) {
  return result.then(async ret => {
    await yieldBetweenActions(instance.config)
    return ret
  })
}

const API_NAMES = Object.keys(userEventApi) as Action[]

const $system = Symbol('system')

/**
 * Ours: the instance's prototype. The API implementations (which call each other through `this`)
 * are inherited from `userEventApi` instead of copied onto every instance, and the System is
 * created on first use: test renderers call setup() for every render, and many tests never
 * interact.
 */
const instanceProto: object = Object.create(userEventApi, {
  // Only called as instance methods. Share the call targets across sessions.
  dispatchEvent: {value: dispatchEvent, writable: true},
  dispatchUIEvent: {value: dispatchUIEvent, writable: true},
  system: {
    get(this: {[$system]: System | undefined}): System {
      return (this[$system] ??= new System())
    },
    set(this: {[$system]: System | undefined}, system: System) {
      this[$system] = system
    },
    configurable: true,
  },
})

// Direct calls use the live API. Bound sessions share the original methods
// and shadow only the ones that changed before setup().
const sessionProto = {__proto__: instanceProto, ...userEventApi}

function createSession(
  config: Config,
  system?: System,
  proto = instanceProto,
): Instance {
  const instance = Object.create(proto) as Instance & {
    [$system]: System | undefined
  }
  instance.config = config
  instance[$system] = system
  instance.levelRefs = {call: 0, trigger: 0}

  return instance
}

export function createInstance(config: Config, system?: System) {
  const instance = createSession(config, system, sessionProto)
  // The literal names each wrapper and lets them share a single closure.
  const api: UserEvent = {
    click: (...args) => runAction(instance, 'click', args),
    dblClick: (...args) => runAction(instance, 'dblClick', args),
    tripleClick: (...args) => runAction(instance, 'tripleClick', args),
    hover: (...args) => runAction(instance, 'hover', args),
    unhover: (...args) => runAction(instance, 'unhover', args),
    tab: (...args) => runAction(instance, 'tab', args),
    keyboard: (...args) => runAction(instance, 'keyboard', args),
    copy: (...args) => runAction(instance, 'copy', args),
    cut: (...args) => runAction(instance, 'cut', args),
    paste: (...args) => runAction(instance, 'paste', args),
    pointer: (...args) => runAction(instance, 'pointer', args),
    clear: (...args) => runAction(instance, 'clear', args),
    deselectOptions: (...args) => runAction(instance, 'deselectOptions', args),
    selectOptions: (...args) => runAction(instance, 'selectOptions', args),
    type: (...args) => runAction(instance, 'type', args),
    upload: (...args) => runAction(instance, 'upload', args),
    setup: setupSub.bind(instance),
  }

  for (const key of API_NAMES) {
    const impl = userEventApi[key]
    if (impl !== instance[key]) Reflect.set(instance, key, impl)
    const name = impl.name
    if (name !== key) Object.defineProperty(api[key], 'name', {value: name})
  }
  return {instance, api}
}

function getDocument(
  options: Partial<Config>,
  node: Node | undefined,
  defaults: Defaults,
): Document {
  return (
    options.document ??
    (node && getDocumentFromNode(node)) ??
    defaults.document ??
    ((globalThis as {document?: Document}).document as Document)
  )
}
