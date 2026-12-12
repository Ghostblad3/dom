// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/setup/directApi.ts

import type {DataTransfer, Element, File, HTMLElement} from '../dom-types.ts'
import {type Options} from '../options.ts'
import {type PointerInput} from '../pointer/index.ts'
import {type System} from '../system/index.ts'
import {runAction, setupDirect, type UserEventApi} from './setup.ts'

export type DirectOptions = Options & {
  keyboardState?: System
  pointerState?: System
}

export function clear(element: Element) {
  return runAction(setupDirect(), 'clear', [element])
}

export function click(element: Element, options: DirectOptions = {}) {
  return runAction(setupDirect(options, element), 'click', [element])
}

export function copy(options: DirectOptions = {}) {
  return runAction(setupDirect(options), 'copy', [])
}

export function cut(options: DirectOptions = {}) {
  return runAction(setupDirect(options), 'cut', [])
}

export function dblClick(element: Element, options: DirectOptions = {}) {
  return runAction(setupDirect(options), 'dblClick', [element])
}

export function deselectOptions(
  select: Element,
  values: HTMLElement | HTMLElement[] | string[] | string,
  options: DirectOptions = {},
) {
  return runAction(setupDirect(options), 'deselectOptions', [select, values])
}

export function hover(element: Element, options: DirectOptions = {}) {
  return runAction(setupDirect(options), 'hover', [element])
}

export async function keyboard(text: string, options: DirectOptions = {}) {
  const instance = setupDirect(options)

  await runAction(instance, 'keyboard', [text])
  return instance.system
}

export async function pointer(
  input: PointerInput,
  options: DirectOptions = {},
) {
  const instance = setupDirect(options)

  await runAction(instance, 'pointer', [input])
  return instance.system
}

export function paste(
  clipboardData?: DataTransfer | string,
  options?: DirectOptions,
) {
  return runAction(setupDirect(options), 'paste', [clipboardData])
}

export function selectOptions(
  select: Element,
  values: HTMLElement | HTMLElement[] | string[] | string,
  options: DirectOptions = {},
) {
  return runAction(setupDirect(options), 'selectOptions', [select, values])
}

export function tripleClick(element: Element, options: DirectOptions = {}) {
  return runAction(setupDirect(options), 'tripleClick', [element])
}

export function type(
  element: Element,
  text: string,
  options: DirectOptions & Parameters<UserEventApi['type']>[2] = {},
) {
  return runAction(setupDirect(options, element), 'type', [
    element,
    text,
    options,
  ])
}

export function unhover(element: Element, options: DirectOptions = {}) {
  const instance = setupDirect(options)
  instance.system.pointer.setMousePosition({target: element})

  return runAction(instance, 'unhover', [element])
}

export function upload(
  element: HTMLElement,
  fileOrFiles: File | File[],
  options: DirectOptions = {},
) {
  return runAction(setupDirect(options), 'upload', [element, fileOrFiles])
}

export function tab(
  options: DirectOptions & Parameters<UserEventApi['tab']>[0] = {},
) {
  return runAction(setupDirect(), 'tab', [options])
}
