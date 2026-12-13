// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/system/keyboard.ts

import type {Element} from '../dom-types.ts'
import {type Instance} from '../setup/index.ts'
import {getActiveElementOrBody} from '../utils/index.ts'
import {type System} from './index.ts'

import {DOM_KEY_LOCATION} from './keyLocation.ts'

export {DOM_KEY_LOCATION}

export interface keyboardKey {
  /** Physical location on a keyboard */
  code?: string
  /** Character or functional key descriptor */
  key?: string
  /** Location on the keyboard for keys with multiple representation */
  location?: DOM_KEY_LOCATION
  /** Does the character in `key` require/imply AltRight to be pressed? */
  altGr?: boolean
  /** Does the character in `key` require/imply a shiftKey to be pressed? */
  shift?: boolean
}

const modifierKeys = [
  'Alt',
  'AltGraph',
  'Control',
  'Fn',
  'Meta',
  'Shift',
  'Symbol',
] as const
type ModififierKey = (typeof modifierKeys)[number]

function isModifierKey(key: string): key is ModififierKey {
  return key.length > 1 && modifierKeys.includes(key as ModififierKey)
}

const modifierLocks = [
  'CapsLock',
  'FnLock',
  'NumLock',
  'ScrollLock',
  'SymbolLock',
] as const
type ModififierLockKey = (typeof modifierLocks)[number]

function isModifierLock(key: string): key is ModififierLockKey {
  return key.length > 1 && modifierLocks.includes(key as ModififierLockKey)
}

type PressedKeys = Record<string, {keyDef: keyboardKey; unprevented: boolean}>

export class KeyboardHost {
  readonly system: System

  constructor(system: System) {
    this.system = system
  }
  readonly modifiers = {
    Alt: false,
    AltGraph: false,
    CapsLock: false,
    Control: false,
    Fn: false,
    FnLock: false,
    Meta: false,
    NumLock: false,
    ScrollLock: false,
    Shift: false,
    Symbol: false,
    SymbolLock: false,
  }
  private pressed?: PressedKeys
  carryChar = ''
  private lastKeydownTarget?: WeakRef<Element>
  private readonly modifierLockStart: Record<string, boolean> = {}

  isKeyPressed(keyDef: keyboardKey) {
    return !!this.pressed?.[String(keyDef.code)]
  }

  getPressedKeys() {
    const defs: keyboardKey[] = []
    for (const code in this.pressed) defs.push(this.pressed[code].keyDef)
    return defs
  }

  private hasKey(key: string) {
    for (const code in this.pressed) {
      if (this.pressed[code].keyDef.key === key) return true
    }
    return false
  }

  /** Press a key */
  async keydown(
    instance: Instance,
    keyDef: keyboardKey,
    repeat: boolean = false,
  ) {
    const key = String(keyDef.key)
    const code = String(keyDef.code)

    const target = getActiveElementOrBody(instance.config.document)
    this.setKeydownTarget(target)

    const pressed = (this.pressed ??= Object.create(null) as PressedKeys)
    pressed[code] ??= {keyDef, unprevented: false}

    if (isModifierKey(key)) {
      this.modifiers[key] = true
    }

    const unprevented = instance.dispatchUIEvent(target, 'keydown', {
      key,
      code,
      repeat,
    })

    if (isModifierLock(key) && !this.modifiers[key]) {
      this.modifiers[key] = true
      this.modifierLockStart[key] = true
    }

    if (unprevented && pressed[code]) pressed[code].unprevented = true

    if (unprevented && this.hasKeyPress(key)) {
      instance.dispatchUIEvent(
        getActiveElementOrBody(instance.config.document),
        'keypress',
        {
          key,
          code,
          charCode:
            keyDef.key === 'Enter' ? 13 : String(keyDef.key).charCodeAt(0),
        },
      )
    }
  }

  /** Release a key */
  async keyup(instance: Instance, keyDef: keyboardKey) {
    const key = String(keyDef.key)
    const code = String(keyDef.code)

    const entry = this.pressed?.[code]
    delete this.pressed?.[code]

    if (isModifierKey(key) && !this.hasKey(key)) {
      this.modifiers[key] = false
    }

    instance.dispatchUIEvent(
      getActiveElementOrBody(instance.config.document),
      'keyup',
      {
        key,
        code,
      },
      !entry?.unprevented,
    )

    if (isModifierLock(key) && this.modifiers[key]) {
      if (this.modifierLockStart[key]) {
        this.modifierLockStart[key] = false
      } else {
        this.modifiers[key] = false
      }
    }
  }

  private setKeydownTarget(target: Element) {
    if (target !== this.lastKeydownTarget?.deref()) {
      this.carryChar = ''
      this.lastKeydownTarget = new WeakRef(target)
    }
  }

  private hasKeyPress(key: string) {
    return (
      (key.length === 1 || key === 'Enter') &&
      !this.modifiers.Control &&
      !this.modifiers.Alt
    )
  }
}
