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
  impl?: UserEventApi[K],
): ReturnType<UserEventApi[K]>
export function runAction(
  instance: Instance,
  name: Action,
  args: unknown[],
  impl = instance[name],
) {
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

function wrapAndBindImpl(instance: Instance, name: Action) {
  const impl = userEventApi[name]
  // A computed key preserves the implementation name without defineProperty.
  return {
    [impl.name]: function (...args: Parameters<UserEventApi[Action]>) {
      return runAction(instance, name, args, impl)
    },
  }[impl.name]!
}

// The pending wait needs the instance and result. Keeping its callback outside the API
// wrapper lets the caller's arguments be collected while a long-running action is pending.
function waitAfterAction(instance: Instance, result: Promise<unknown>) {
  return result.then(async ret => {
    await yieldBetweenActions(instance.config)
    return ret
  })
}

/**
 * The API's names in upstream's key order (`{...apis, setup}`), and a template each setup()
 * clones. The implementations are read at each setup(), as upstream's spread of `userEventApi` does.
 * The methods stay eager, bound per setup(): they are own enumerable properties, so destructuring,
 * spreading and Object.keys see them (prototype getters would not). They are most of the ~2.3 µs a
 * warm setup() costs.
 */
const API_NAMES = Object.keys(userEventApi) as Action[]
const API_TEMPLATE: Record<string, unknown> = {
  ...Object.fromEntries(API_NAMES.map(name => [name, undefined])),
  setup: undefined,
}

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

function createSession(config: Config, system?: System): Instance {
  const instance = Object.create(instanceProto) as Instance & {
    [$system]: System | undefined
  }
  instance.config = config
  instance[$system] = system
  instance.levelRefs = {call: 0, trigger: 0}

  return instance
}

export function createInstance(config: Config, system?: System) {
  const instance = createSession(config, system)
  const api = {...API_TEMPLATE}
  for (let i = 0; i < API_NAMES.length; i++) {
    const name = API_NAMES[i]
    api[name] = wrapAndBindImpl(instance, name)
  }
  api.setup = setupSub.bind(instance)

  return {instance, api: api as unknown as UserEvent}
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
