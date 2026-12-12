// Port of @testing-library/dom src/events.js (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/events.js

import { getConfig } from "./config.ts";
import { getWindowFromNode } from "./helpers.ts";
import { eventMap, eventAliasMap } from "./event-map.ts";
import { describeNode, traceSync, tracing } from "@ctrl/dom/internal";

function fireEvent_(element: any, event: any): boolean {
  // Ours: a span per event when something subscribes to @ctrl/dom's tracing channel.
  if (tracing() && event && element) {
    return traceSync("testing-library.fire_event", `fireEvent.${event.type}(${describeNode(element)})`, () =>
      fireEventUntraced(element, event),
    );
  }
  return fireEventUntraced(element, event);
}

function fireEventUntraced(element: any, event: any): boolean {
  return getConfig().eventWrapper(() => {
    if (!event) {
      throw new Error(`Unable to fire an event - please provide an event object.`);
    }
    if (!element) {
      throw new Error(`Unable to fire a "${event.type}" event - please provide a DOM element.`);
    }
    return element.dispatchEvent(event);
  }) as unknown as boolean;
}

function createEvent_(
  eventName: string,
  node: any,
  init?: any,
  { EventType = "Event", defaultInit = {} }: { EventType?: string; defaultInit?: any } = {},
): any {
  if (!node) {
    throw new Error(`Unable to fire a "${eventName}" event - please provide a DOM element.`);
  }
  const eventInit = { ...defaultInit, ...init };
  // Most events have no target overrides. Only copy target properties when supplied.
  const target = eventInit.target;
  if (target !== undefined) applyTarget(node, target);
  const window = getWindowFromNode(node);
  const EventConstructor = window[EventType] || window.Event;
  const event =
    typeof EventConstructor === "function"
      ? new EventConstructor(eventName, eventInit)
      : legacyEvent(window.document, EventType, eventName, eventInit);

  // Some DOMs lack DataTransfer or ignore it in the event constructor.
  setTransfer(event, "dataTransfer", eventInit.dataTransfer, window);
  setTransfer(event, "clipboardData", eventInit.clipboardData, window);
  return event;
}

function applyTarget(node: any, { value, files, ...properties }: any): void {
  if (value !== undefined) {
    // Bypass React's own value tracker when a native prototype setter exists.
    const own = Object.getOwnPropertyDescriptor(node, "value")?.set;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")?.set ?? own;
    if (!setter) throw new Error("The given element does not have a value setter");
    setter.call(node, value);
  }
  if (files !== undefined) {
    // input.files is read-only in some DOMs.
    Object.defineProperty(node, "files", { configurable: true, enumerable: true, writable: true, value: files });
  }
  Object.assign(node, properties);
}

function legacyEvent(document: any, type: string, name: string, init: any): any {
  const event = document.createEvent(type);
  const { bubbles, cancelable, detail, ...other } = init;
  event.initEvent(name, bubbles, cancelable, detail);
  for (const key of Object.keys(other)) event[key] = other[key];
  return event;
}

function setTransfer(event: any, key: string, source: any, window: any): void {
  if (typeof source !== "object") return;
  let value = source;
  if (typeof window.DataTransfer === "function") {
    const names = Object.getOwnPropertyNames(source);
    value = new window.DataTransfer();
    for (const name of names) Object.defineProperty(value, name, { value: source[name] });
  }
  Object.defineProperty(event, key, { value });
}

type FireFunction = (element: any, event: any) => boolean;
type FireObject = Record<string, (element: any, options?: {}) => boolean>;
type CreateFunction = (
  eventName: string,
  node: any,
  init?: {},
  options?: { EventType?: string; defaultInit?: {} },
) => any;
type CreateObject = Record<string, (element: any, options?: {}) => any>;

// Keep upstream's function names (`fireEvent.name === "fireEvent"`).
Object.defineProperty(fireEvent_, "name", { value: "fireEvent" });
Object.defineProperty(createEvent_, "name", { value: "createEvent" });
export const fireEvent = fireEvent_ as FireFunction & FireObject;
export const createEvent = createEvent_ as CreateFunction & CreateObject;

for (const key of Object.keys(eventMap)) {
  const options = eventMap[key];
  const eventName = key.toLowerCase();
  createEvent[key] = (node, init) => createEvent(eventName, node, init, options);
  fireEvent[key] = (node, init) => fireEvent(node, createEvent[key](node, init));
}

for (const alias of Object.keys(eventAliasMap)) {
  const key = eventAliasMap[alias];
  fireEvent[alias] = (...args: [any, any?]) => fireEvent[key](...args);
}
