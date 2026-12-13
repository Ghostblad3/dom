// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/event/behavior/keydown.ts

import {
  getUIValue,
  setUISelection,
  getValueOrTextContent,
} from '../../document/index.ts'
import {
  getActiveElementOrBody,
  getTabDestination,
  hasOwnSelection,
  isContentEditable,
  isEditable,
  isElementType,
} from '../../utils/index.ts'
import {focusElement} from '../focus.ts'
import {input} from '../input.ts'
import {
  moveSelection,
  selectAll,
  setSelectionRange,
} from '../selection/index.ts'
import {walkRadio} from '../radio.ts'
import {behavior, type BehaviorPlugin} from './registry.ts'

type KeyAction = BehaviorPlugin<'keydown'>

const arrow: KeyAction = ({key}, target, instance) => {
  const direction = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1
  if (isElementType(target, 'input', {type: 'radio'} as const)) {
    return () => walkRadio(instance, target, direction)
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    return () => moveSelection(target, direction)
  }
}

const remove: KeyAction = ({key}, target, instance) => {
  if (isEditable(target)) {
    const type =
      key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward'
    return () => input(instance, target, '', type)
  }
}

const homeEnd: KeyAction = ({key}, target) => {
  if (
    isElementType(target, ['input', 'textarea']) ||
    isContentEditable(target)
  ) {
    return () => {
      const pos =
        key === 'Home' ? 0 : (getValueOrTextContent(target)?.length ?? 0)
      setSelectionRange(target, pos, pos)
    }
  }
}

const page: KeyAction = ({key}, target) => {
  if (isElementType(target, 'input')) {
    return () => {
      const pos = key === 'PageUp' ? 0 : getUIValue(target).length
      setSelectionRange(target, pos, pos)
    }
  }
}

const tab: KeyAction = (event, target, instance) => () => {
  // A keydown listener may have moved focus.
  const dest = getTabDestination(
    getActiveElementOrBody(instance.config.document),
    instance.system.keyboard.modifiers.Shift,
  )
  focusElement(dest)
  if (hasOwnSelection(dest)) {
    setUISelection(dest, {anchorOffset: 0, focusOffset: dest.value.length})
  }
}

function keyAction(key: string): KeyAction | undefined {
  switch (key) {
    case 'ArrowDown':
    case 'ArrowUp':
    case 'ArrowLeft':
    case 'ArrowRight':
      return arrow
    case 'Backspace':
    case 'Delete':
      return remove
    case 'End':
    case 'Home':
      return homeEnd
    case 'PageDown':
    case 'PageUp':
      return page
    case 'Tab':
      return tab
  }
}

behavior.keydown = (event, target, instance) => {
  const action = keyAction(event.key)?.(event, target, instance)
  if (action) return action
  if (event.code === 'KeyA' && instance.system.keyboard.modifiers.Control) {
    return selectAll.bind(null, target)
  }
}
