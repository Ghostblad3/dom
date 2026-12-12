import type {KeyboardEvent, MouseEvent} from '@ctrl/dom'
import {createTestWindow} from '../../create-test-window.ts'
import {expect, test} from 'vitest'
import type {Document, Element} from '../../../src/user-event/dom-types.ts'
import userEvent from '../../../src/user-event/index.ts'

test('custom key codes stay held across keyboard and pointer calls', async () => {
  const win = createTestWindow({html: '<button>Go</button>'})
  const button = win.document.querySelector('button')!
  const modifiers: boolean[] = []
  button.addEventListener('click', event => {
    modifiers.push((event as MouseEvent).shiftKey)
  })
  const options = {
    document: win.document as unknown as Document,
    delay: null,
    keyboardMap: [
      {code: 'constructor', key: 'Shift'},
      {code: '__proto__', key: 'Shift'},
    ],
  }
  const state = await userEvent.keyboard('[constructor>][__proto__>]', options)
  expect(state.keyboard.getPressedKeys()).toEqual(options.keyboardMap)
  const shared = {...options, keyboardState: state}
  await userEvent.keyboard('[/constructor]', shared)
  await userEvent.click(button as unknown as Element, shared)
  await userEvent.keyboard('[/__proto__]', shared)
  await userEvent.click(button as unknown as Element, shared)
  expect(modifiers).toEqual([true, false])
  expect(state.keyboard.getPressedKeys()).toEqual([])
})

test('default key and code lookups keep the first unshifted and left definitions', async () => {
  const win = createTestWindow({html: '<button>Go</button>'})
  const keys: string[] = []
  win.document.addEventListener('keydown', event => {
    const {key, code} = event as KeyboardEvent
    keys.push(`${key}:${code}`)
  })
  const user = userEvent.setup({
    document: win.document as unknown as Document,
    delay: null,
  })
  await user.keyboard('A{A}[KeyA][Digit1]{Shift}[AltRight]')
  expect(keys).toEqual([
    'A:KeyA',
    'a:KeyA',
    'a:KeyA',
    '1:Digit1',
    'Shift:ShiftLeft',
    'Alt:AltRight',
  ])
})

test('clicks follow changes to the configured pointer map', async () => {
  const win = createTestWindow({html: '<button>Go</button>'})
  const button = win.document.querySelector('button')!
  const clicks: number[] = []
  button.addEventListener('click', event => {
    clicks.push((event as MouseEvent).detail)
  })
  const left = {
    name: 'MouseLeft',
    pointerType: 'mouse',
    button: 'primary',
  } as const
  const pointerMap = [left]
  const user = userEvent.setup({
    document: win.document as unknown as Document,
    delay: null,
    pointerMap,
  })
  await user.click(button as unknown as Element)
  pointerMap.pop()
  await user.dblClick(button as unknown as Element)
  expect(clicks).toEqual([1])
  pointerMap.push(left)
  await user.tripleClick(button as unknown as Element)
  expect(clicks).toEqual([1, 1, 2, 3])
})
