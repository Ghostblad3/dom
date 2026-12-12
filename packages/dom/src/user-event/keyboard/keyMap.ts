// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/keyboard/keyMap.ts

import {DOM_KEY_LOCATION} from '../system/keyLocation.ts'
import type {keyboardKey} from '../system/keyboard.ts'

// US-104-QWERTY. Keep unshifted keys before shifted keys and left before
// right: lookups by code and case-insensitive name use the first definition.
type DefaultKey = keyboardKey & {key: string; code: string; shiftKey?: boolean}
export const defaultKeyMap: DefaultKey[] = []

for (const key of '0123456789') {
  defaultKeyMap.push({code: `Digit${key}`, key})
}
const shifted = ')!@#$%^&*('
for (let i = 0; i < shifted.length; i++) {
  defaultKeyMap.push({code: `Digit${i}`, key: shifted[i], shiftKey: true})
}
for (const key of 'abcdefghijklmnopqrstuvwxyz') {
  defaultKeyMap.push({code: `Key${key.toUpperCase()}`, key})
}
for (const key of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
  defaultKeyMap.push({code: `Key${key}`, key, shiftKey: true})
}

defaultKeyMap.push(
  {code: 'BracketLeft', key: '['},
  {code: 'BracketLeft', key: '{', shiftKey: true},
  {code: 'BracketRight', key: ']'},
  {code: 'BracketRight', key: '}', shiftKey: true},
  {code: 'Space', key: ' '},
)

for (const key of ['Alt', 'Shift', 'Control', 'Meta', 'OS']) {
  defaultKeyMap.push(
    {code: `${key}Left`, key, location: DOM_KEY_LOCATION.LEFT},
    {code: `${key}Right`, key, location: DOM_KEY_LOCATION.RIGHT},
  )
}

for (const key of [
  'ContextMenu',
  'Tab',
  'CapsLock',
  'Backspace',
  'Enter',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'Delete',
  'PageUp',
  'PageDown',
  'Fn',
  'Symbol',
]) {
  defaultKeyMap.push({code: key, key})
}
defaultKeyMap.push({code: 'AltRight', key: 'AltGraph'})
