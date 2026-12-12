/**
 * The fixed-shape init dictionaries @ctrl/dom/user-event builds for @ctrl/dom's event constructors
 * (packages/user-event/src/event/createEvent.ts: keyboardEventDict, mouseEventDict,
 * pointerEventDict, inputEventDict) against what those constructors read: a member missing from a
 * builder would silently fall back to its default, a stale one would only cost time.
 *
 * Specs:
 * - WebIDL dictionaries: https://webidl.spec.whatwg.org/#es-dictionary
 * - UI Events: EventModifierInit https://w3c.github.io/uievents/#dictdef-eventmodifierinit,
 *   KeyboardEventInit https://w3c.github.io/uievents/#dictdef-keyboardeventinit,
 *   MouseEventInit https://w3c.github.io/uievents/#dictdef-mouseeventinit,
 *   InputEventInit https://w3c.github.io/uievents/#dictdef-inputeventinit
 * - Pointer Events: PointerEventInit https://w3c.github.io/pointerevents/#dom-pointereventinit
 */
import {beforeEach, describe, expect, test} from 'vitest'
import {
  DataTransfer,
  PointerEvent,
  type EventTarget,
  type Window,
} from '@ctrl/dom'
import {createTestWindow} from '../../create-test-window.ts'
import {
  createEvent,
  inputEventDict,
  keyboardEventDict,
  mouseEventDict,
  pointerEventDict,
} from '../../../src/user-event/event/createEvent.ts'

type Ctor = new (type: string, init: object) => object
type DictBuilder = (init: Record<string, unknown>) => object
let window: Window
let constructors: Record<string, Ctor>
beforeEach(() => {
  window = createTestWindow()
  constructors = window as unknown as Record<string, Ctor>
})
const eventInit = {bubbles: true, cancelable: true, composed: true}

test('only mouse and pointer events read layout coordinates', () => {
  const target = window.document.body as never
  let reads = 0
  const init = {
    key: 'a',
    data: 'a',
    button: 0,
    get pageX() {
      reads++
      return 17
    },
  }
  createEvent('keydown', target, init)
  createEvent('input', target, init)
  expect(reads).toBe(0)
  for (const type of ['mousedown', 'pointerdown'] as const) {
    const event = createEvent(type, target, init)
    expect(event.pageX).toBe(17)
  }
})

/** The members a constructor reads from its init dictionary. */
function membersRead(Ctor: Ctor): string[] {
  const read = new Set<string>()
  const dict = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === 'string') read.add(key)
        return undefined
      },
    },
  )
  new Ctor('x', dict)
  return [...read].sort()
}

const builders = [
  [
    'KeyboardEvent',
    (init: Record<string, unknown>) =>
      keyboardEventDict(init, eventInit, undefined),
  ],
  [
    'MouseEvent',
    (init: Record<string, unknown>) =>
      mouseEventDict(init, eventInit, undefined),
  ],
  [
    'PointerEvent',
    (init: Record<string, unknown>) =>
      pointerEventDict(init, eventInit, undefined),
  ],
  [
    'InputEvent',
    (init: Record<string, unknown>) => inputEventDict(init, eventInit),
  ],
] as const

function sampleInit(name: string, relatedTarget: EventTarget | null = null) {
  return Object.fromEntries(
    membersRead(constructors[name]).map((key, i) => [
      key,
      sample(key, i, relatedTarget),
    ]),
  )
}

describe('init dictionaries — https://webidl.spec.whatwg.org/#es-dictionary', () => {
  test.each(builders)(
    '%s: the builder supplies exactly the members the @ctrl/dom constructor reads',
    (name, build) => {
      expect(Object.keys(build({})).sort()).toEqual(
        membersRead(constructors[name]),
      )
    },
  )

  test.each(builders)(
    '%s: members other than the event flags pass through from init',
    (name, build) => {
      const init = sampleInit(name)
      const members = Object.keys(init).filter(
        key => !Object.hasOwn(eventInit, key),
      )
      const dict = build(init) as Record<string, unknown>
      for (const key of members) expect(dict[key], key).toBe(init[key])
    },
  )

  test.each(
    builders.flatMap(([name, build]) =>
      Object.entries(eventInit).map(([key, value]) => ({
        name,
        build,
        key,
        value,
      })),
    ),
  )('$name: $key comes from the event flags', ({name, build, key, value}) => {
    const dict = build(sampleInit(name)) as Record<string, unknown>
    expect(dict[key]).toBe(value)
  })
})

describe('EventModifierInit — https://w3c.github.io/uievents/#dictdef-eventmodifierinit', () => {
  test("the keyboard's modifier state replaces init's modifiers; modifierHyper and modifierSuper stay init's", () => {
    const flags = {
      Alt: true,
      AltGraph: false,
      CapsLock: true,
      Control: false,
      Fn: true,
      FnLock: false,
      Meta: true,
      NumLock: false,
      ScrollLock: true,
      Shift: false,
      Symbol: true,
      SymbolLock: false,
    }
    const init = {
      altKey: false,
      ctrlKey: true,
      modifierHyper: true,
      modifierSuper: true,
    }
    const event = new constructors.KeyboardEvent(
      'keydown',
      keyboardEventDict(init, eventInit, flags),
    ) as unknown as {
      altKey: boolean
      ctrlKey: boolean
      getModifierState(key: string): boolean
    }
    expect(event.altKey).toBe(true)
    expect(event.ctrlKey).toBe(false)
    for (const [key, value] of Object.entries(flags))
      expect(event.getModifierState(key)).toBe(value)
    expect(event.getModifierState('Hyper')).toBe(true)
    expect(event.getModifierState('Super')).toBe(true)
  })
})

describe('defaults user-event applies — https://w3c.github.io/pointerevents/#dom-pointereventinit', () => {
  test('pressure is 0.5 while a button is pressed and 0 otherwise; clientX/clientY fall back to x/y', () => {
    expect(pointerEventDict({buttons: 1}, eventInit, undefined).pressure).toBe(
      0.5,
    )
    expect(pointerEventDict({buttons: 0}, eventInit, undefined).pressure).toBe(
      0,
    )
    expect(
      pointerEventDict({buttons: 1, pressure: 0.25}, eventInit, undefined)
        .pressure,
    ).toBe(0.25)
    const mouse = mouseEventDict({x: 3, y: 4}, eventInit, undefined)
    expect([mouse.clientX, mouse.clientY]).toEqual([3, 4])
    const both = mouseEventDict(
      {x: 3, y: 4, clientX: 5, clientY: 6},
      eventInit,
      undefined,
    )
    expect([both.clientX, both.clientY]).toEqual([5, 6])
  })

  test('a missing key, code or inputType reads as "undefined", as upstream\'s String(value)', () => {
    const key = keyboardEventDict({}, eventInit, undefined)
    expect([key.key, key.code]).toEqual(['undefined', 'undefined'])
    expect(inputEventDict({}, eventInit).inputType).toBe('undefined')
  })
})

// createEvent fills one dictionary object per interface again for every event instead of calling
// the builders (createEvent.ts KB_DICT, MOUSE_DICT, POINTER_DICT, INPUT_DICT and the fill*
// functions, which repeat the builders' member lists): an event must get exactly what its own
// init gives, whatever the event before it set.
describe('the dictionaries createEvent reuses — https://webidl.spec.whatwg.org/#es-dictionary', () => {
  /** Every attribute of `event` (its prototype chain's getters), read now. */
  function attributes(event: object): Map<string, unknown> {
    const values = new Map<string, unknown>()
    for (
      let proto = Object.getPrototypeOf(event) as object | null;
      proto !== null && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const [key, descriptor] of Object.entries(
        Object.getOwnPropertyDescriptors(proto),
      )) {
        if (descriptor.get === undefined || values.has(key)) continue
        // Not IDL attributes of the event's init: creation time and @ctrl/dom's internal state.
        if (key === 'timeStamp' || key.startsWith('_')) continue
        values.set(key, (event as Record<string, unknown>)[key])
      }
    }
    return values
  }

  function expectSameAttributes(actual: object, expected: object): void {
    const a = attributes(actual)
    const e = attributes(expected)
    expect([...a.keys()]).toEqual([...e.keys()])
    for (const [key, value] of e) expect(a.get(key), key).toBe(value)
  }

  function eventPairs(
    name: string,
    type: 'keydown' | 'mousedown' | 'pointerdown' | 'input',
    build: DictBuilder,
  ) {
    const target = window.document.body as never
    // A non-null relatedTarget exposes a stale reference in the next event.
    const full = sampleInit(name, target)
    const Ctor = constructors[name]
    const cases = [
      [createEvent(type, target, full as never), full],
      [createEvent(type, target, {}), {}],
      [createEvent(type, target), {}],
      [createEvent(type, target, full as never), full],
    ] as const
    return cases.map(
      ([actual, init]) =>
        [
          actual,
          new Ctor(type, {
            ...build(init),
            bubbles: actual.bubbles,
            cancelable: actual.cancelable,
            composed: actual.composed,
          }),
        ] as const,
    )
  }

  test.each([
    ['KeyboardEvent', 'keydown', builders[0][1]],
    ['MouseEvent', 'mousedown', builders[1][1]],
    ['PointerEvent', 'pointerdown', builders[2][1]],
    ['InputEvent', 'input', builders[3][1]],
  ] as const)(
    '%s: an event after one that set every member has the attributes its own init gives, as one built from the builder',
    (name, type, build) => {
      const pairs = eventPairs(name, type, build)
      for (const [actual, expected] of pairs)
        expectSameAttributes(actual, expected)
      // And the members that differ between the two inits do differ.
      const [[first], [second]] = pairs
      expect(attributes(first).get('detail')).not.toBe(
        attributes(second).get('detail'),
      )
    },
  )

  test.each(['getCoalescedEvents', 'getPredictedEvents'] as const)(
    'PointerEvent: %s returns the events from its own init after dictionary reuse',
    getter => {
      for (const [actual, expected] of eventPairs(
        'PointerEvent',
        'pointerdown',
        builders[2][1],
      )) {
        expect(actual).toBeInstanceOf(PointerEvent)
        const events = (actual as PointerEvent)[getter]()
        const expectedEvents = (expected as PointerEvent)[getter]()
        expect(events).toHaveLength(expectedEvents.length)
        for (const [index, event] of expectedEvents.entries()) {
          expect(events[index]).toBe(event)
        }
      }
    },
  )
})

/** A distinct, valid value for a member. */
function sample(
  key: string,
  i: number,
  relatedTarget: EventTarget | null,
): unknown {
  switch (key) {
    case 'view':
      return window
    case 'relatedTarget':
      return relatedTarget
    case 'coalescedEvents':
    case 'predictedEvents':
      return [new PointerEvent(key, {pointerId: i})]
    case 'key':
    case 'code':
    case 'pointerType':
    case 'data':
    case 'inputType':
      return `${key}-${i}`
    case 'dataTransfer':
      return new DataTransfer()
    default:
      return i
  }
}
