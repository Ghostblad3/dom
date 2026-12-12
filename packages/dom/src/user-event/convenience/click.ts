// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/convenience/click.ts

import type {Element} from '../dom-types.ts'
import {performActions, type PointerAction} from '../pointer/index.ts'
import {type Instance} from '../setup/index.ts'
import type {pointerKey} from '../system/pointer/index.ts'

const isLeft = (key: pointerKey) => key.name === 'MouseLeft'

// These actions are known up front. Skip parsing "[MouseLeft]" and copying
// the action array, but still resolve the configured pointer map per press.
function clicks(instance: Instance, element: Element, count: number) {
  const {pointerMap, skipHover} = instance.config
  const actions: PointerAction[] =
    count === 1 && skipHover ? [] : [{target: element}]
  // Multi-clicks follow the pointer after the initial move.
  const target = count === 1 ? element : undefined
  for (let i = 0; i < count; i++) {
    const keyDef = pointerMap.find(isLeft)
    if (keyDef) {
      actions.push({target, keyDef, releasePrevious: false, releaseSelf: true})
    }
  }
  return performActions(instance, actions)
}

export async function click(this: Instance, element: Element): Promise<void> {
  return clicks(this, element, 1)
}

export async function dblClick(
  this: Instance,
  element: Element,
): Promise<void> {
  return clicks(this, element, 2)
}

export async function tripleClick(
  this: Instance,
  element: Element,
): Promise<void> {
  return clicks(this, element, 3)
}
