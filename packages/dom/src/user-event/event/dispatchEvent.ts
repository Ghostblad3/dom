// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/event/dispatchEvent.ts

import type {Element, Event} from '../dom-types.ts'
import {suppressActivation} from '../ctrl-dom.ts'
import {type Instance} from '../setup/index.ts'
import {type EventType, type EventTypeInit} from './types.ts'
import {behavior, type BehaviorPlugin} from './behavior/index.ts'
import {wrapEvent} from './wrapEvent.ts'
import {createEvent} from './createEvent.ts'

export function dispatchUIEvent<K extends EventType>(
  this: Instance,
  target: Element,
  type: K,
  init?: EventTypeInit<K>,
  preventDefault: boolean = false,
) {
  const event = createEvent(type, target, init, this)
  return dispatchEvent.call(this, target, event, preventDefault)
}

export function dispatchEvent(
  this: Instance,
  target: Element,
  event: Event,
  preventDefault: boolean = false,
) {
  const type = event.type as EventType
  const runDefault = preventDefault
    ? undefined
    : (behavior[type] as BehaviorPlugin<EventType> | undefined)?.(
        event,
        target,
        this,
      )

  // Our event can skip native activation without changing what listeners see.
  // Other DOMs need the upstream defaultPrevented shim (docs/deviations.md).
  if ((preventDefault || runDefault) && !suppressActivation(event)) {
    return dispatchWithoutActivation(target, event, runDefault)
  }
  const allowed = dispatchWrapped(target, event)
  if (allowed && runDefault) runDefault()
  return allowed
}

function dispatchWrapped(target: Element, event: Event) {
  return wrapEvent(() => target.dispatchEvent(event), target)
}

function dispatchWithoutActivation(
  target: Element,
  event: Event,
  runDefault: void | (() => void),
) {
  event.preventDefault()
  let defaultPrevented = false
  Object.defineProperty(event, 'defaultPrevented', {
    get: () => defaultPrevented,
  })
  Object.defineProperty(event, 'preventDefault', {
    value: () => {
      defaultPrevented = event.cancelable
    },
  })
  dispatchWrapped(target, event)
  if (!defaultPrevented && runDefault) runDefault()
  return !defaultPrevented
}

export function dispatchDOMEvent<K extends EventType>(
  target: Element,
  type: K,
  init?: EventTypeInit<K>,
) {
  dispatchWrapped(target, createEvent(type, target, init))
}
