// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/event/createEvent.ts

import {
  M_ALT,
  M_ALT_GRAPH,
  M_CAPS_LOCK,
  M_CTRL,
  M_FN,
  M_FN_LOCK,
  M_META,
  M_NUM_LOCK,
  M_SCROLL_LOCK,
  M_SHIFT,
  M_SYMBOL,
  M_SYMBOL_LOCK,
} from '@ctrl/dom/internal'
import type {
  ClipboardEvent,
  ClipboardEventInit,
  Element,
  Event,
  EventInit,
  EventModifierInit,
  FocusEvent,
  FocusEventInit,
  InputEvent,
  InputEventInit,
  KeyboardEvent,
  KeyboardEventInit,
  MouseEvent,
  MouseEventInit,
  PointerEvent,
  PointerEventInit,
  UIEvent,
  UIEventInit,
  Window,
} from '../dom-types.ts'
import type {Instance} from '../setup/index.ts'
import {getWindow} from '../utils/index.ts'
import {
  NativeMouseEvent,
  createFastInputEvent,
  createFastKeyboardEvent,
  createFastMouseEvent,
  createFastPointerEvent,
  implOf,
} from '../ctrl-dom.ts'
import {eventMap} from './eventMap.ts'
import {
  type EventType,
  type EventTypeInit,
  type FixedDocumentEventMap,
} from './types.ts'

interface InterfaceMap {
  ClipboardEvent: {type: ClipboardEvent; init: ClipboardEventInit}
  InputEvent: {type: InputEvent; init: InputEventInit}
  MouseEvent: {type: MouseEvent; init: MouseEventInit}
  PointerEvent: {type: PointerEvent; init: PointerEventInit}
  KeyboardEvent: {type: KeyboardEvent; init: KeyboardEventInit}
  FocusEvent: {type: FocusEvent; init: FocusEventInit}
}
type InterfaceNames = (typeof eventMap)[keyof typeof eventMap]['EventType']
type Interface<k extends InterfaceNames> = k extends keyof InterfaceMap
  ? InterfaceMap[k]
  : never

const eventInitializer: {
  [k in InterfaceNames]: Array<
    (e: Interface<k>['type'], i: Interface<k>['init']) => void
  >
} = {
  ClipboardEvent: [initClipboardEvent],
  Event: [],
  FocusEvent: [initUIEvent, initFocusEvent],
  InputEvent: [initUIEvent, initInputEvent],
  MouseEvent: [initUIEvent, initUIEventModifiers, initMouseEvent],
  PointerEvent: [
    initUIEvent,
    initUIEventModifiers,
    initMouseEvent,
    initPointerEvent,
  ],
  KeyboardEvent: [initUIEvent, initUIEventModifiers, initKeyboardEvent],
}

type ModifierFlags = Instance['system']['keyboard']['modifiers']

export function createEvent<K extends EventType>(
  type: K,
  target: Element,
  init?: EventTypeInit<K>,
  instance?: Instance,
) {
  const impl = implOf(target)
  const window =
    impl !== null
      ? ((impl.doc as unknown as {defaultView: Window | null}).defaultView ??
        getWindow(target))
      : getWindow(target)
  const {EventType, defaultInit, nativeCtor, usesModifiers} = eventMap[type]
  // The instance creates its System lazily. Only mouse, pointer and keyboard events need it.
  const modifiers = usesModifiers ? instance?.system : undefined
  // Read for every event, like upstream's getEventConstructors(window): a test may install a
  // PointerEvent or MouseEvent subclass between events, or delete it again (React Aria's
  // installPointerEvent/installMouseEvent in beforeAll/afterAll).
  const Ctor = (window as unknown as Record<string, EventConstructor | null>)[
    EventType
  ]

  // Missing interfaces and test-installed subclasses take upstream's path below: a fallback's
  // native superclass constructor would drop members only the initializers set, and a subclass
  // that keeps its init (React Aria's FakePointerEvent reads `this._init`) must not receive a
  // reused init dictionary.
  if (impl !== null) {
    if (Ctor != null && Ctor === nativeCtor) {
      return createNativeEvent(
        Ctor,
        EventType,
        type,
        defaultInit,
        init,
        modifiers,
      ) as FixedDocumentEventMap[K]
    }
    // No PointerEvent next to @ctrl/dom's MouseEvent: @ctrl/dom-jest-environment's jsdom 26 parity.
    if (
      Ctor == null &&
      EventType === 'PointerEvent' &&
      (window as unknown as {MouseEvent: unknown}).MouseEvent ===
        NativeMouseEvent
    ) {
      return createFallbackPointerEvent(
        type,
        defaultInit,
        init,
        modifiers,
      ) as FixedDocumentEventMap[K]
    }
  }

  if (modifiers !== undefined) {
    // Upstream's path reads the members from `init`: merge like upstream's dispatchUIEvent.
    const merged = {...init} as Record<string, unknown>
    modifiers.assignUIEventModifiers(merged)
    init = merged as unknown as EventTypeInit<K>
  }

  const event = new (Ctor ?? fallbackConstructor(window, EventType))(
    type,
    defaultInit,
  )
  const initializers = eventInitializer[EventType]
  for (let i = 0; i < initializers.length; i++) {
    initializers[i](event as never, (init ?? {}) as never)
  }

  return event as FixedDocumentEventMap[K]
}

/**
 * @ctrl/dom path: its event constructors implement the full UI Events / Pointer Events /
 * Input Events / Clipboard API init dictionaries, so the event is created in one constructor
 * call instead of upstream's ~20 `Object.defineProperty` overrides per event (which also turn
 * every event into a dictionary-mode object).
 *
 * Observable parity with upstream's `assignProps`:
 * - `bubbles`/`cancelable`/`composed` always come from the event map, never from `init`.
 * - Missing numeric members are 0, `pointerType` defaults to '', `width`/`height` to 1,
 *   `pressure` to 0.5 while a button is pressed and 0 otherwise; a missing `inputType`,
 *   `key` or `code` is the string "undefined" (upstream uses `String(value)`).
 * - `x`/`y` are aliases of `clientX`/`clientY` (natively so); the layout-dependent
 *   `offsetX/offsetY/pageX/pageY` (not part of MouseEventInit) are set as own properties when
 *   given, exactly like upstream; otherwise they keep the native values, `clientX`/`clientY`
 *   without scrolling or layout, where upstream's read 0 (docs/deviations.md).
 */
const EMPTY_INIT: NativeInit = Object.freeze({})

function modsFromSystem(m: ModifierFlags): number {
  let mask = 0
  if (m.Control) mask |= M_CTRL
  if (m.Shift) mask |= M_SHIFT
  if (m.Alt) mask |= M_ALT
  if (m.Meta) mask |= M_META
  if (m.AltGraph) mask |= M_ALT_GRAPH
  if (m.CapsLock) mask |= M_CAPS_LOCK
  if (m.Fn) mask |= M_FN
  if (m.FnLock) mask |= M_FN_LOCK
  if (m.NumLock) mask |= M_NUM_LOCK
  if (m.ScrollLock) mask |= M_SCROLL_LOCK
  if (m.Symbol) mask |= M_SYMBOL
  if (m.SymbolLock) mask |= M_SYMBOL_LOCK
  return mask
}

// V8 shares feedback for same-named reads on one local across switch cases.
// Keep keyboard and input dictionaries out of the mouse/pointer feedback.
function createNativeEvent(
  Ctor: EventConstructor,
  eventInterface: string,
  type: string,
  defaultInit: EventInit,
  init: object | undefined,
  modifiers: Instance['system'] | undefined,
): Event {
  const i = (init ?? EMPTY_INIT) as NativeInit
  const m = modifiers?.keyboard.modifiers
  let event: Event
  switch (eventInterface) {
    case 'KeyboardEvent':
      return nativeKeyboardEvent(Ctor, type, defaultInit, i, m)
    case 'InputEvent':
      return nativeInputEvent(Ctor, type, defaultInit, i)
    case 'MouseEvent': {
      if (
        m !== undefined &&
        i.view === undefined &&
        hasDefaultMouseCoordinates(i) &&
        i.modifierHyper === undefined &&
        i.modifierSuper === undefined &&
        (i.detail === undefined || typeof i.detail === 'number') &&
        (i.button === undefined || typeof i.button === 'number') &&
        (i.buttons === undefined || typeof i.buttons === 'number')
      ) {
        event = createFastMouseEvent(
          type,
          !!defaultInit.bubbles,
          !!defaultInit.cancelable,
          !!defaultInit.composed,
          modsFromSystem(m),
          i.detail === undefined ? 0 : i.detail | 0,
          i.button === undefined ? 0 : (i.button << 16) >> 16,
          i.buttons === undefined ? 0 : i.buttons & 0xffff,
        ) as unknown as Event
        break
      }
      fillMouseEventDict(MOUSE_DICT, i, defaultInit, m)
      try {
        event = new Ctor(type, MOUSE_DICT)
      } finally {
        MOUSE_DICT.view = undefined
        MOUSE_DICT.relatedTarget = undefined
      }
      break
    }
    case 'PointerEvent': {
      if (
        m !== undefined &&
        i.view === undefined &&
        i.detail === undefined &&
        hasDefaultMouseCoordinates(i) &&
        i.width === undefined &&
        i.height === undefined &&
        i.pressure === undefined &&
        i.tangentialPressure === undefined &&
        i.tiltX === undefined &&
        i.tiltY === undefined &&
        i.altitudeAngle === undefined &&
        i.azimuthAngle === undefined &&
        i.twist === undefined &&
        i.persistentDeviceId === undefined &&
        i.coalescedEvents === undefined &&
        i.predictedEvents === undefined &&
        i.modifierHyper === undefined &&
        i.modifierSuper === undefined &&
        (i.button === undefined || typeof i.button === 'number') &&
        (i.buttons === undefined || typeof i.buttons === 'number') &&
        (i.pointerId === undefined || typeof i.pointerId === 'number') &&
        (i.pointerType === undefined || typeof i.pointerType === 'string')
      ) {
        const buttons = i.buttons === undefined ? 0 : i.buttons & 0xffff
        event = createFastPointerEvent(
          type,
          !!defaultInit.bubbles,
          !!defaultInit.cancelable,
          !!defaultInit.composed,
          modsFromSystem(m),
          i.button === undefined ? 0 : (i.button << 16) >> 16,
          buttons,
          i.pointerId === undefined ? 0 : i.pointerId | 0,
          i.buttons ? 0.5 : 0,
          i.pointerType === undefined ? '' : i.pointerType,
          !!i.isPrimary,
        ) as unknown as Event
        break
      }
      fillPointerEventDict(POINTER_DICT, i, defaultInit, m)
      try {
        event = new Ctor(type, POINTER_DICT)
      } finally {
        POINTER_DICT.view = undefined
        POINTER_DICT.relatedTarget = undefined
        POINTER_DICT.coalescedEvents = undefined
        POINTER_DICT.predictedEvents = undefined
      }
      break
    }
    default:
      return nativeBasicEvent(Ctor, type, defaultInit, init)
  }
  // Only initMouseEvent (also used by pointer events) reads layout coordinates.
  if (init !== undefined) setLayoutMembers(event, i)
  return event
}

// Event, FocusEvent and ClipboardEvent have no modifiers or layout coordinates.
// Native constructors consume their dictionaries synchronously.
function nativeBasicEvent(
  Ctor: EventConstructor,
  type: string,
  defaultInit: EventInit,
  init: object | undefined,
): Event {
  if (init === undefined) return new Ctor(type, defaultInit)
  return new Ctor(type, {
    ...init,
    bubbles: defaultInit.bubbles,
    cancelable: defaultInit.cancelable,
    composed: defaultInit.composed,
  })
}

function nativeKeyboardEvent(
  Ctor: EventConstructor,
  type: string,
  defaultInit: EventInit,
  i: NativeInit,
  m: ModifierFlags | undefined,
): Event {
  if (
    m !== undefined &&
    i.view === undefined &&
    i.detail === undefined &&
    i.which === undefined &&
    i.isComposing === undefined &&
    i.modifierHyper === undefined &&
    i.modifierSuper === undefined &&
    (i.key === undefined || typeof i.key === 'string') &&
    (i.code === undefined || typeof i.code === 'string') &&
    (i.location === undefined || typeof i.location === 'number') &&
    (i.charCode === undefined || typeof i.charCode === 'number') &&
    (i.keyCode === undefined || typeof i.keyCode === 'number')
  ) {
    return createFastKeyboardEvent(
      type,
      !!defaultInit.bubbles,
      !!defaultInit.cancelable,
      !!defaultInit.composed,
      modsFromSystem(m),
      i.key === undefined ? 'undefined' : i.key,
      i.code === undefined ? 'undefined' : i.code,
      i.location === undefined ? 0 : i.location >>> 0,
      !!i.repeat,
      i.charCode === undefined ? 0 : i.charCode >>> 0,
      i.keyCode === undefined ? 0 : i.keyCode >>> 0,
    ) as unknown as Event
  }
  fillKeyboardEventDict(KB_DICT, i, defaultInit, m)
  try {
    return new Ctor(type, KB_DICT)
  } finally {
    KB_DICT.view = undefined
  }
}

function nativeInputEvent(
  Ctor: EventConstructor,
  type: string,
  defaultInit: EventInit,
  i: NativeInit,
): Event {
  if (
    i.view === undefined &&
    i.detail === undefined &&
    i.which === undefined &&
    i.isComposing === undefined &&
    i.dataTransfer === undefined &&
    (i.data === undefined || i.data === null || typeof i.data === 'string') &&
    (i.inputType === undefined || typeof i.inputType === 'string')
  ) {
    return createFastInputEvent(
      type,
      !!defaultInit.bubbles,
      !!defaultInit.cancelable,
      !!defaultInit.composed,
      i.data === undefined || i.data === null ? null : i.data,
      i.inputType === undefined ? 'undefined' : i.inputType,
    ) as unknown as Event
  }
  fillInputEventDict(INPUT_DICT, i, defaultInit)
  try {
    return new Ctor(type, INPUT_DICT)
  } finally {
    INPUT_DICT.view = undefined
    INPUT_DICT.dataTransfer = undefined
  }
}

function hasDefaultMouseCoordinates(i: NativeInit) {
  return (
    i.which === undefined &&
    i.relatedTarget === undefined &&
    i.movementX === undefined &&
    i.movementY === undefined &&
    i.screenX === undefined &&
    i.screenY === undefined &&
    i.clientX === undefined &&
    i.clientY === undefined &&
    i.x === undefined &&
    i.y === undefined
  )
}

type LayoutInit = {
  offsetX?: unknown
  offsetY?: unknown
  pageX?: unknown
  pageY?: unknown
}

function setLayoutMembers(event: Event, i: LayoutInit) {
  if (i.offsetX !== undefined)
    Object.defineProperty(event, 'offsetX', {value: Number(i.offsetX)})
  if (i.offsetY !== undefined)
    Object.defineProperty(event, 'offsetY', {value: Number(i.offsetY)})
  if (i.pageX !== undefined)
    Object.defineProperty(event, 'pageX', {value: Number(i.pageX)})
  if (i.pageY !== undefined)
    Object.defineProperty(event, 'pageY', {value: Number(i.pageY)})
}

// Init dictionaries for the interfaces user-event dispatches most, with one shape each: every
// member @ctrl/dom's constructor reads, in a fixed order, so its reads stay monomorphic (a spread
// of `init` plus the overrides made a different, dictionary-sized object at every call site).
// Same values as the generic path: `init`'s members, the System's modifiers over `init`'s (Hyper
// and Super are not System modifiers), the event map's bubbles/cancelable/composed, the
// defaults applied above. Upstream stringifies `key`, `code` and `inputType` with `String(x)`,
// so a missing one reads as "undefined" (`inputType` of the `input` events selectOptions/upload
// fire). test/event/native-dicts.test.ts pins the member lists against the constructors' reads.

type NativeInit = Record<string, unknown>

// Module-level scratch dicts with fixed object-literal shapes so createNativeEvent allocates
// zero intermediate 27-39 property objects per event. Object references (view, relatedTarget,
// dataTransfer, coalesced/predictedEvents) are cleared in finally so module state never
// retains a window or DOM node.
const KB_DICT = {
  bubbles: false as boolean | undefined,
  cancelable: false as boolean | undefined,
  composed: false as boolean | undefined,
  view: undefined as unknown,
  detail: undefined as unknown,
  which: undefined as unknown,
  ctrlKey: undefined as unknown,
  shiftKey: undefined as unknown,
  altKey: undefined as unknown,
  metaKey: undefined as unknown,
  modifierAltGraph: undefined as unknown,
  modifierCapsLock: undefined as unknown,
  modifierFn: undefined as unknown,
  modifierFnLock: undefined as unknown,
  modifierHyper: undefined as unknown,
  modifierNumLock: undefined as unknown,
  modifierScrollLock: undefined as unknown,
  modifierSuper: undefined as unknown,
  modifierSymbol: undefined as unknown,
  modifierSymbolLock: undefined as unknown,
  key: 'undefined' as unknown,
  code: 'undefined' as unknown,
  location: undefined as unknown,
  repeat: undefined as unknown,
  isComposing: undefined as unknown,
  charCode: undefined as unknown,
  keyCode: undefined as unknown,
}

const MOUSE_DICT = {
  bubbles: false as boolean | undefined,
  cancelable: false as boolean | undefined,
  composed: false as boolean | undefined,
  view: undefined as unknown,
  detail: undefined as unknown,
  which: undefined as unknown,
  screenX: undefined as unknown,
  screenY: undefined as unknown,
  clientX: undefined as unknown,
  clientY: undefined as unknown,
  ctrlKey: undefined as unknown,
  shiftKey: undefined as unknown,
  altKey: undefined as unknown,
  metaKey: undefined as unknown,
  modifierAltGraph: undefined as unknown,
  modifierCapsLock: undefined as unknown,
  modifierFn: undefined as unknown,
  modifierFnLock: undefined as unknown,
  modifierHyper: undefined as unknown,
  modifierNumLock: undefined as unknown,
  modifierScrollLock: undefined as unknown,
  modifierSuper: undefined as unknown,
  modifierSymbol: undefined as unknown,
  modifierSymbolLock: undefined as unknown,
  button: undefined as unknown,
  buttons: undefined as unknown,
  movementX: undefined as unknown,
  movementY: undefined as unknown,
  relatedTarget: undefined as unknown,
}

const POINTER_DICT = {
  ...MOUSE_DICT,
  pointerId: undefined as unknown,
  width: undefined as unknown,
  height: undefined as unknown,
  pressure: 0 as unknown,
  tangentialPressure: undefined as unknown,
  tiltX: undefined as unknown,
  tiltY: undefined as unknown,
  altitudeAngle: undefined as unknown,
  azimuthAngle: undefined as unknown,
  twist: undefined as unknown,
  pointerType: undefined as unknown,
  isPrimary: undefined as unknown,
  persistentDeviceId: undefined as unknown,
  coalescedEvents: undefined as unknown,
  predictedEvents: undefined as unknown,
}

const INPUT_DICT = {
  bubbles: false as boolean | undefined,
  cancelable: false as boolean | undefined,
  composed: false as boolean | undefined,
  view: undefined as unknown,
  detail: undefined as unknown,
  which: undefined as unknown,
  data: undefined as unknown,
  isComposing: undefined as unknown,
  inputType: 'undefined' as unknown,
  dataTransfer: undefined as unknown,
}

/** @internal UIEventInit and EventModifierInit members of a keyboard event. */
export function keyboardEventDict(
  i: NativeInit,
  d: EventInit,
  m: ModifierFlags | undefined,
) {
  const out = {...KB_DICT}
  fillKeyboardEventDict(out, i, d, m)
  return out
}

/** @internal MouseEventInit members (with UIEventInit and EventModifierInit). */
export function mouseEventDict(
  i: NativeInit,
  d: EventInit,
  m: ModifierFlags | undefined,
) {
  const out = {...MOUSE_DICT}
  fillMouseEventDict(out, i, d, m)
  return out
}

/** @internal PointerEventInit members (with MouseEventInit's). */
export function pointerEventDict(
  i: NativeInit,
  d: EventInit,
  m: ModifierFlags | undefined,
) {
  const out = {...POINTER_DICT}
  fillPointerEventDict(out, i, d, m)
  return out
}

/** @internal InputEventInit members (with UIEventInit's). */
export function inputEventDict(i: NativeInit, d: EventInit) {
  const out = {...INPUT_DICT}
  fillInputEventDict(out, i, d)
  return out
}

function fillKeyboardEventDict(
  t: typeof KB_DICT,
  i: NativeInit,
  d: EventInit,
  m: ModifierFlags | undefined,
) {
  t.bubbles = d.bubbles
  t.cancelable = d.cancelable
  t.composed = d.composed
  t.view = i.view
  t.detail = i.detail
  t.which = i.which
  t.ctrlKey = m === undefined ? i.ctrlKey : m.Control
  t.shiftKey = m === undefined ? i.shiftKey : m.Shift
  t.altKey = m === undefined ? i.altKey : m.Alt
  t.metaKey = m === undefined ? i.metaKey : m.Meta
  t.modifierAltGraph = m === undefined ? i.modifierAltGraph : m.AltGraph
  t.modifierCapsLock = m === undefined ? i.modifierCapsLock : m.CapsLock
  t.modifierFn = m === undefined ? i.modifierFn : m.Fn
  t.modifierFnLock = m === undefined ? i.modifierFnLock : m.FnLock
  t.modifierHyper = i.modifierHyper
  t.modifierNumLock = m === undefined ? i.modifierNumLock : m.NumLock
  t.modifierScrollLock = m === undefined ? i.modifierScrollLock : m.ScrollLock
  t.modifierSuper = i.modifierSuper
  t.modifierSymbol = m === undefined ? i.modifierSymbol : m.Symbol
  t.modifierSymbolLock = m === undefined ? i.modifierSymbolLock : m.SymbolLock
  t.key = i.key === undefined ? 'undefined' : i.key
  t.code = i.code === undefined ? 'undefined' : i.code
  t.location = i.location
  t.repeat = i.repeat
  t.isComposing = i.isComposing
  t.charCode = i.charCode
  t.keyCode = i.keyCode
}

function fillMouseEventDict(
  t: typeof MOUSE_DICT,
  i: NativeInit,
  d: EventInit,
  m: ModifierFlags | undefined,
) {
  t.bubbles = d.bubbles
  t.cancelable = d.cancelable
  t.composed = d.composed
  t.view = i.view
  t.detail = i.detail
  t.which = i.which
  t.screenX = i.screenX
  t.screenY = i.screenY
  t.clientX = i.clientX === undefined ? i.x : i.clientX
  t.clientY = i.clientY === undefined ? i.y : i.clientY
  t.ctrlKey = m === undefined ? i.ctrlKey : m.Control
  t.shiftKey = m === undefined ? i.shiftKey : m.Shift
  t.altKey = m === undefined ? i.altKey : m.Alt
  t.metaKey = m === undefined ? i.metaKey : m.Meta
  t.modifierAltGraph = m === undefined ? i.modifierAltGraph : m.AltGraph
  t.modifierCapsLock = m === undefined ? i.modifierCapsLock : m.CapsLock
  t.modifierFn = m === undefined ? i.modifierFn : m.Fn
  t.modifierFnLock = m === undefined ? i.modifierFnLock : m.FnLock
  t.modifierHyper = i.modifierHyper
  t.modifierNumLock = m === undefined ? i.modifierNumLock : m.NumLock
  t.modifierScrollLock = m === undefined ? i.modifierScrollLock : m.ScrollLock
  t.modifierSuper = i.modifierSuper
  t.modifierSymbol = m === undefined ? i.modifierSymbol : m.Symbol
  t.modifierSymbolLock = m === undefined ? i.modifierSymbolLock : m.SymbolLock
  t.button = i.button
  t.buttons = i.buttons
  t.movementX = i.movementX
  t.movementY = i.movementY
  t.relatedTarget = i.relatedTarget
}

function fillPointerEventDict(
  t: typeof POINTER_DICT,
  i: NativeInit,
  d: EventInit,
  m: ModifierFlags | undefined,
) {
  fillMouseEventDict(t, i, d, m)
  t.pointerId = i.pointerId
  t.width = i.width
  t.height = i.height
  t.pressure = i.pressure === undefined ? (i.buttons ? 0.5 : 0) : i.pressure
  t.tangentialPressure = i.tangentialPressure
  t.tiltX = i.tiltX
  t.tiltY = i.tiltY
  t.altitudeAngle = i.altitudeAngle
  t.azimuthAngle = i.azimuthAngle
  t.twist = i.twist
  t.pointerType = i.pointerType
  t.isPrimary = i.isPrimary
  t.persistentDeviceId = i.persistentDeviceId
  t.coalescedEvents = i.coalescedEvents
  t.predictedEvents = i.predictedEvents
}

function fillInputEventDict(t: typeof INPUT_DICT, i: NativeInit, d: EventInit) {
  t.bubbles = d.bubbles
  t.cancelable = d.cancelable
  t.composed = d.composed
  t.view = i.view
  t.detail = i.detail
  t.which = i.which
  t.data = i.data
  t.isComposing = i.isComposing
  t.inputType = i.inputType === undefined ? 'undefined' : i.inputType
  t.dataTransfer = i.dataTransfer
}

/**
 * Stand-in `PointerEvent` subclass of `@ctrl/dom`'s `MouseEvent` for windows that hide
 * `PointerEvent` (`@ctrl/dom-jest-environment`'s default `jsdom-26` profile). MouseEventInit
 * members go through `super()` via `MOUSE_DICT`, PointerEventInit members live behind prototype
 * getters (0 `Object.defineProperty` calls per event), and explicit layout coords use
 * `setLayoutMembers` just like `createNativeEvent`.
 */
const FallbackPointerEvent = class PointerEvent extends NativeMouseEvent {
  #pointerId: number
  #width: number
  #height: number
  #pressure: number
  #tangentialPressure: number
  #tiltX: number
  #tiltY: number
  #twist: number
  #pointerType: string
  #isPrimary: boolean

  constructor(
    type: string,
    mouseInit?: NativeInit | null,
    init: NativeInit | null | undefined = mouseInit,
  ) {
    super(type, mouseInit as never)
    const d = init ?? EMPTY_INIT
    this.#pointerId = sanitizeNumber(d.pointerId)
    this.#width = sanitizeNumber(d.width ?? 1)
    this.#height = sanitizeNumber(d.height ?? 1)
    this.#pressure = sanitizeNumber(d.pressure ?? (d.buttons ? 0.5 : 0))
    this.#tangentialPressure = sanitizeNumber(d.tangentialPressure)
    this.#tiltX = sanitizeNumber(d.tiltX)
    this.#tiltY = sanitizeNumber(d.tiltY)
    this.#twist = sanitizeNumber(d.twist)
    this.#pointerType = String(d.pointerType ?? '')
    this.#isPrimary = Boolean(d.isPrimary)
  }

  get pointerId(): number {
    return this.#pointerId
  }
  get width(): number {
    return this.#width
  }
  get height(): number {
    return this.#height
  }
  get pressure(): number {
    return this.#pressure
  }
  get tangentialPressure(): number {
    return this.#tangentialPressure
  }
  get tiltX(): number {
    return this.#tiltX
  }
  get tiltY(): number {
    return this.#tiltY
  }
  get twist(): number {
    return this.#twist
  }
  get pointerType(): string {
    return this.#pointerType
  }
  get isPrimary(): boolean {
    return this.#isPrimary
  }
}

function createFallbackPointerEvent(
  type: string,
  defaultInit: EventInit,
  init: object | undefined,
  modifiers: Instance['system'] | undefined,
): Event {
  const i = (init ?? EMPTY_INIT) as NativeInit
  fillMouseEventDict(MOUSE_DICT, i, defaultInit, modifiers?.keyboard.modifiers)
  let event: Event
  try {
    event = new FallbackPointerEvent(type, MOUSE_DICT, i) as unknown as Event
  } finally {
    MOUSE_DICT.view = undefined
    MOUSE_DICT.relatedTarget = undefined
  }
  if (init !== undefined) setLayoutMembers(event, i)
  return event
}

type EventConstructor = new (type: string, init: object) => Event

/**
 * The parent interface of each interface of the event map. Upstream also builds AnimationEvent,
 * CompositionEvent, DragEvent, PopStateEvent, ProgressEvent, TouchEvent and TransitionEvent, which
 * no event it creates uses.
 */
const PARENT_INTERFACE: Record<string, string> = {
  Event: '',
  UIEvent: 'Event',
  ClipboardEvent: 'Event',
  FocusEvent: 'UIEvent',
  InputEvent: 'UIEvent',
  KeyboardEvent: 'UIEvent',
  MouseEvent: 'UIEvent',
  PointerEvent: 'MouseEvent',
}

/**
 * The bare subclasses standing in for interfaces a window lacks, by parent class and name.
 * Upstream builds new ones for every event; the parent is the window's at that event, which may
 * be a test's subclass installed since the last one.
 */
const fallbackClasses = new WeakMap<object, Map<string, EventConstructor>>()

/** Upstream's `class PointerEvent extends MouseEvent {}` for an interface the window lacks. */
function fallbackConstructor(window: Window, name: string): EventConstructor {
  const parent = PARENT_INTERFACE[name]
  const Parent = (
    parent === ''
      ? Object
      : ((window as unknown as Record<string, EventConstructor | null>)[
          parent
        ] ?? fallbackConstructor(window, parent))
  ) as EventConstructor
  let classes = fallbackClasses.get(Parent)
  if (classes === undefined) {
    classes = new Map()
    fallbackClasses.set(Parent, classes)
  }
  let Ctor = classes.get(name)
  if (Ctor === undefined) {
    Ctor = {[name]: class extends Parent {}}[name]
    classes.set(name, Ctor)
  }
  return Ctor
}

function assignProps<T extends object>(obj: T, props: {[k in keyof T]?: T[k]}) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(obj, key, {get: () => value ?? null})
  }
}

function sanitizeNumber(n: unknown) {
  return Number(n ?? 0)
}

function initClipboardEvent(
  event: ClipboardEvent,
  {clipboardData}: ClipboardEventInit,
) {
  assignProps(event, {
    clipboardData,
  })
}

function initFocusEvent(event: FocusEvent, {relatedTarget}: FocusEventInit) {
  assignProps(event, {
    relatedTarget,
  })
}

function initInputEvent(
  event: InputEvent,
  {data, inputType, isComposing}: InputEventInit,
) {
  assignProps(event, {
    data,
    isComposing: Boolean(isComposing),
    inputType: String(inputType),
  })
}

function initUIEvent(event: UIEvent, {view, detail}: UIEventInit) {
  assignProps(event, {
    view,
    detail: sanitizeNumber(detail ?? 0),
  })
}

function initUIEventModifiers(
  event: KeyboardEvent | MouseEvent,
  {
    altKey,
    ctrlKey,
    metaKey,
    shiftKey,
    modifierAltGraph,
    modifierCapsLock,
    modifierFn,
    modifierFnLock,
    modifierNumLock,
    modifierScrollLock,
    modifierSymbol,
    modifierSymbolLock,
  }: EventModifierInit,
) {
  assignProps(event, {
    altKey: Boolean(altKey),
    ctrlKey: Boolean(ctrlKey),
    metaKey: Boolean(metaKey),
    shiftKey: Boolean(shiftKey),
    getModifierState(k: string) {
      return Boolean(
        {
          Alt: altKey,
          AltGraph: modifierAltGraph,
          CapsLock: modifierCapsLock,
          Control: ctrlKey,
          Fn: modifierFn,
          FnLock: modifierFnLock,
          Meta: metaKey,
          NumLock: modifierNumLock,
          ScrollLock: modifierScrollLock,
          Shift: shiftKey,
          Symbol: modifierSymbol,
          SymbolLock: modifierSymbolLock,
        }[k],
      )
    },
  })
}

function initKeyboardEvent(
  event: KeyboardEvent,
  {
    key,
    code,
    location,
    repeat,
    isComposing,
    charCode, // `charCode` is necessary for React17 `keypress`
  }: KeyboardEventInit,
) {
  assignProps(event, {
    key: String(key),
    code: String(code),
    location: sanitizeNumber(location),
    repeat: Boolean(repeat),
    isComposing: Boolean(isComposing),
    charCode,
  })
}

function initMouseEvent(
  event: MouseEvent,
  {
    x,
    y,
    screenX,
    screenY,
    clientX = x,
    clientY = y,
    button,
    buttons,
    relatedTarget,
    offsetX,
    offsetY,
    pageX,
    pageY,
  }: MouseEventInit &
    Partial<
      Pick<MouseEvent, 'x' | 'y' | 'offsetX' | 'offsetY' | 'pageX' | 'pageY'>
    >,
) {
  assignProps(event, {
    screenX: sanitizeNumber(screenX),
    screenY: sanitizeNumber(screenY),
    clientX: sanitizeNumber(clientX),
    x: sanitizeNumber(clientX),
    clientY: sanitizeNumber(clientY),
    y: sanitizeNumber(clientY),
    button: sanitizeNumber(button),
    buttons: sanitizeNumber(buttons),
    relatedTarget,
    offsetX: sanitizeNumber(offsetX),
    offsetY: sanitizeNumber(offsetY),
    pageX: sanitizeNumber(pageX),
    pageY: sanitizeNumber(pageY),
  })
}

function initPointerEvent(
  event: PointerEvent,
  {
    pointerId,
    width,
    height,
    pressure,
    tangentialPressure,
    tiltX,
    tiltY,
    twist,
    pointerType,
    isPrimary,
    buttons,
  }: PointerEventInit,
) {
  assignProps(event, {
    pointerId: sanitizeNumber(pointerId),
    width: sanitizeNumber(width ?? 1),
    height: sanitizeNumber(height ?? 1),
    pressure: sanitizeNumber(pressure ?? (buttons ? 0.5 : 0)),
    tangentialPressure: sanitizeNumber(tangentialPressure),
    tiltX: sanitizeNumber(tiltX),
    tiltY: sanitizeNumber(tiltY),
    twist: sanitizeNumber(twist),
    pointerType: String(pointerType ?? ''),
    isPrimary: Boolean(isPrimary),
  })
}
