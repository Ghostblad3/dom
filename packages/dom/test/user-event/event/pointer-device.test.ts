import type {PointerEvent} from '@ctrl/dom'
import {createTestWindow} from '../../create-test-window.ts'
import type {Document, Element} from '../../../src/user-event/dom-types.ts'
import userEvent from '../../../src/user-event/index.ts'
import {expect, test} from 'vitest'
import {Device} from '../../../src/user-event/system/pointer/device.ts'
import type {pointerKey} from '../../../src/user-event/system/pointer/shared.ts'

test('a held touch stays counted once when another contact ends and restarts', () => {
  const device = new Device()
  const a: pointerKey = {pointerType: 'touch', name: 'TouchA'}
  const b: pointerKey = {pointerType: 'touch', name: 'TouchB'}

  device.addPressed(a)
  device.addPressed(b)
  expect(device.removePressed(a)).toBe(true)
  device.addPressed(b)
  expect(device.countPressed).toBe(1)
  expect(device.isPressed(b)).toBe(true)
  device.addPressed(a)
  expect(device.countPressed).toBe(2)
  expect(device.removePressed(b)).toBe(true)
  expect(device.removePressed(b)).toBe(false)
  expect(device.isPressed(a)).toBe(true)
  expect(device.removePressed(a)).toBe(true)
  expect(device.countPressed).toBe(0)
})

test('a second contact suppresses clicks until a fresh single touch', async () => {
  const win = createTestWindow({html: '<button>Tap</button>'})
  const button = win.document.querySelector('button')!
  const target = button as unknown as Element
  const primary: boolean[] = []
  let clicks = 0
  button.addEventListener('pointerdown', event => {
    primary.push((event as PointerEvent).isPrimary)
  })
  button.addEventListener('click', () => clicks++)
  const user = userEvent.setup({
    document: win.document as unknown as Document,
    delay: null,
    pointerMap: [
      {name: '__proto__', pointerType: 'touch'},
      {name: 'constructor', pointerType: 'touch'},
    ],
  })
  await user.pointer([
    {target, keys: '[__proto__>]'},
    {target, keys: '[constructor>]'},
    '[/constructor][/__proto__]',
  ])
  expect(clicks).toBe(0)
  await user.pointer({target, keys: '[constructor]'})
  expect(primary).toEqual([true, false, true])
  expect(clicks).toBe(1)
})

test('a repeated target can clear a caret and inherit its coordinates', async () => {
  const win = createTestWindow({html: '<input value="abc">'})
  const target = win.document.querySelector('input')! as unknown as Element
  const options = {document: win.document as unknown as Document, delay: null}
  const state = await userEvent.pointer(
    {target, offset: 1, coords: {clientX: 7}},
    options,
  )
  const position = () => state.pointer.getPreviousPosition('mouse')!
  expect(position().caret?.offset).toBe(1)
  await userEvent.pointer({target}, {...options, pointerState: state})
  expect(position().caret).toBeUndefined()
  expect(position().coords?.clientX).toBe(7)
  await userEvent.pointer(
    {target, coords: {clientX: 8}},
    {...options, pointerState: state},
  )
  expect(position().coords?.clientX).toBe(8)
})
