/**
 * Clipboard API — The cut action: https://w3c.github.io/clipboard-apis/#the-cut-action
 * HTML Standard — The label element: https://html.spec.whatwg.org/#the-label-element
 * Pointer Events — The pointermove event: https://w3c.github.io/pointerevents/#the-pointermove-event
 * UI Events — mousemove: https://w3c.github.io/uievents/#event-type-mousemove
 */
import {createWindow, HTMLElement, type CustomElementRegistry} from '@ctrl/dom'
import {beforeEach, describe, expect, test, vi} from 'vitest'
import type {
  Document,
  Event,
  EventTarget,
  HTMLInputElement,
  HTMLLabelElement,
  HTMLTextAreaElement,
  MouseEvent,
} from '../../../src/user-event/dom-types.ts'
import {
  createConfig,
  createInstance,
} from '../../../src/user-event/setup/setup.ts'

let window: ReturnType<typeof createWindow>
let document: Document
let user: ReturnType<typeof createInstance>['api']

beforeEach(() => {
  window = createWindow()
  document = window.document as unknown as Document
  user = createInstance(createConfig({document, writeToClipboard: false})).api
  return () => window.close()
})

test('session methods have the API key order and keep their implementation when destructured', async () => {
  const {userEventApi} = await import('../../../src/user-event/setup/api.ts')
  expect(Object.keys(user)).toEqual([...Object.keys(userEventApi), 'setup'])
  const {click} = user
  const button = document.createElement('button')
  document.body.appendChild(button)
  const replacement = vi
    .spyOn(userEventApi, 'click')
    .mockResolvedValue(undefined)
  try {
    const next = user.setup({})
    await click(button)
    expect(replacement).not.toHaveBeenCalled()
    await next.click(button)
    expect(replacement).toHaveBeenCalledOnce()
  } finally {
    replacement.mockRestore()
  }
})

describe('The cut action — https://w3c.github.io/clipboard-apis/#the-cut-action', () => {
  test('removes the selected text from an editable input', async () => {
    document.body.innerHTML = '<input value="foo bar baz">'
    const input = document.querySelector<HTMLInputElement>('input')!
    input.focus()
    input.setSelectionRange(4, 7)

    await user.cut()

    expect(input.value).toBe('foo  baz')
  })
})

describe('Line endings in user edits — https://infra.spec.whatwg.org/#normalize-newlines', () => {
  test('textarea paste, replacement and deletion preserve LF and selection', async () => {
    document.body.innerHTML = '<textarea></textarea>'
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!
    area.textContent = 'one\r\ntwo'
    area.focus()
    area.setSelectionRange(4, 7)
    await user.paste('a\r\nb\rc')
    expect(area.value).toBe('one\na\nb\nc')
    area.setSelectionRange(5, 6)
    await user.keyboard('X{Backspace}')
    expect(area.value).toBe('one\nab\nc')
    expect(area.selectionStart).toBe(5)
  })

  test('a subsequent keystroke still strips newlines from the raw input value', async () => {
    document.body.innerHTML = '<input type="search">'
    const input = document.querySelector<HTMLInputElement>('input')!
    input.value = 'a'
    input.focus()
    await user.paste('b\r\nc')
    expect(input.value).toBe('abc')
    await user.keyboard('d')
    expect(input.value).toBe('abcd')
  })

  test('normalizes text supplied by an overridden textarea value getter', async () => {
    document.body.innerHTML = '<textarea></textarea>'
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!
    area.value = 'abc'
    area.focus()
    Object.defineProperty(area, 'value', {
      configurable: true,
      get: () => 'a\rb',
    })
    await user.keyboard('x')
    Reflect.deleteProperty(area, 'value')
    expect(area.value).toBe('a\nbx')
  })
})

describe('The label element — https://html.spec.whatwg.org/#the-label-element', () => {
  test('clicking a label forwards a click to its nested focusable form-associated custom element', async () => {
    const customElements = window.customElements as CustomElementRegistry
    customElements.define(
      'focusable-control',
      class extends HTMLElement {
        static formAssociated = true
      },
    )
    document.body.innerHTML =
      '<label>Control<focusable-control tabindex="0"></focusable-control></label>'
    const label = document.querySelector<HTMLLabelElement>('label')!
    const control = document.querySelector('focusable-control')!
    const targets: Array<EventTarget | null> = []
    label.addEventListener('click', (event: Event) =>
      targets.push(event.target),
    )
    expect(label.control).toBe(control)

    await user.click(label)

    expect(targets).toEqual([label, control])
  })
})

describe('pointermove and mousemove — https://w3c.github.io/pointerevents/#the-pointermove-event and https://w3c.github.io/uievents/#event-type-mousemove', () => {
  test('dispatches move events at the changed coordinates during a drag', async () => {
    document.body.innerHTML = '<div></div>'
    const target = document.querySelector('div')!
    const moves: Array<[string, number, number]> = []
    for (const type of ['pointermove', 'mousemove']) {
      target.addEventListener(type, (event: MouseEvent) => {
        const {clientX, clientY} = event
        moves.push([type, clientX, clientY])
      })
    }

    await user.pointer([
      {keys: '[MouseLeft>]', target, coords: {clientX: 0, clientY: 0}},
      {target, coords: {clientX: 0, clientY: 0}},
      {target, coords: {clientX: 10, clientY: 0}},
      '[/MouseLeft]',
    ])

    expect(moves).toEqual([
      ['pointermove', 10, 0],
      ['mousemove', 10, 0],
    ])
  })
})
