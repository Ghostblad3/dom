// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/event/eventMap.ts
//
// Entries with the same constructor and dispatch flags share read-only metadata.

import {
  NativeClipboardEvent,
  NativeEvent,
  NativeFocusEvent,
  NativeInputEvent,
  NativeKeyboardEvent,
  NativeMouseEvent,
  NativePointerEvent,
} from '../ctrl-dom.ts'

const NATIVE_CTORS = {
  Event: NativeEvent,
  FocusEvent: NativeFocusEvent,
  ClipboardEvent: NativeClipboardEvent,
  InputEvent: NativeInputEvent,
  KeyboardEvent: NativeKeyboardEvent,
  MouseEvent: NativeMouseEvent,
  PointerEvent: NativePointerEvent,
}

const bubblesCancelableComposed = {
  bubbles: true,
  cancelable: true,
  composed: true,
} as const
const bubblesComposed = {
  bubbles: true,
  cancelable: false,
  composed: true,
} as const
const composedOnly = {
  bubbles: false,
  cancelable: false,
  composed: true,
} as const
const uncomposed = {bubbles: false, cancelable: false} as const

// Resolve static metadata once. Tests can replace the window constructor at any time.
function entry<
  const I extends keyof typeof NATIVE_CTORS,
  const D extends object,
>(EventType: I, defaultInit: D) {
  return {
    EventType,
    defaultInit,
    nativeCtor: NATIVE_CTORS[EventType],
    usesModifiers:
      EventType === 'MouseEvent' ||
      EventType === 'PointerEvent' ||
      EventType === 'KeyboardEvent',
  }
}

const pointer = entry('PointerEvent', bubblesCancelableComposed)
const pointerBoundary = entry('PointerEvent', uncomposed)
const mouse = entry('MouseEvent', bubblesCancelableComposed)
const mouseBoundary = entry('MouseEvent', composedOnly)
const keyboard = entry('KeyboardEvent', bubblesCancelableComposed)
const clipboard = entry('ClipboardEvent', bubblesCancelableComposed)
const focus = entry('FocusEvent', composedOnly)
const bubblingFocus = entry('FocusEvent', bubblesComposed)

export const eventMap = {
  auxclick: pointer,
  beforeinput: entry('InputEvent', bubblesCancelableComposed),
  blur: focus,
  click: pointer,
  contextmenu: pointer,
  copy: clipboard,
  change: entry('Event', {bubbles: true, cancelable: false}),
  cut: clipboard,
  dblclick: mouse,
  focus,
  focusin: bubblingFocus,
  focusout: bubblingFocus,
  keydown: keyboard,
  keypress: keyboard,
  keyup: keyboard,
  paste: clipboard,
  input: entry('InputEvent', bubblesComposed),
  mousedown: mouse,
  mouseenter: mouseBoundary,
  mouseleave: mouseBoundary,
  mousemove: mouse,
  mouseout: mouse,
  mouseover: mouse,
  mouseup: mouse,
  pointerover: pointer,
  pointerenter: pointerBoundary,
  pointerdown: pointer,
  pointermove: pointer,
  pointerup: pointer,
  pointercancel: entry('PointerEvent', bubblesComposed),
  pointerout: pointer,
  pointerleave: pointerBoundary,
  submit: entry('Event', {bubbles: true, cancelable: true}),
}
