// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/system/pointer/index.ts

import {System} from '../index.ts'
import {type Instance} from '../../setup/index.ts'
import {Buttons} from './buttons.ts'
import {Device} from './device.ts'
import {Mouse} from './mouse.ts'
import {Pointer} from './pointer.ts'
import {
  PointerLocation,
  type pointerKey,
  type PointerPosition,
} from './shared.ts'

export type {pointerKey, PointerPosition} from './shared.ts'

class PointerRegistry {
  private registry: Record<string, Pointer> = Object.create(null)
  private nextId = 1

  new(pointerName: string, pointerType: string, buttons: Buttons) {
    let isPrimary = true
    if (pointerType === 'touch') {
      for (const name in this.registry) {
        const other = this.registry[name]
        if (other.pointerType === 'touch' && !other.isCancelled) {
          other.isMultitouch = true
          isPrimary = false
        }
      }
    }

    this.registry[pointerName] = new Pointer(
      {
        pointerId: this.nextId++,
        pointerType,
        isPrimary,
      },
      buttons,
    )

    return this.registry[pointerName]
  }

  get(pointerName: string) {
    const pointer = this.registry[pointerName]
    if (!pointer) {
      throw new Error(
        `Trying to access pointer "${pointerName}" which does not exist.`,
      )
    }
    return pointer
  }

  position(pointerName: string) {
    return this.registry[pointerName]?.position
  }
}

export class PointerHost {
  readonly system: System

  constructor(system: System) {
    this.system = system
    this.buttons = new Buttons()
    this.mouse = new Mouse()
    this.pointers.new('mouse', 'mouse', this.buttons)
  }
  private readonly mouse
  private readonly buttons

  private readonly devices: Partial<Record<pointerKey['pointerType'], Device>> =
    {}

  private readonly pointers = new PointerRegistry()

  isKeyPressed(keyDef: pointerKey) {
    return this.devices[keyDef.pointerType]?.isPressed(keyDef) ?? false
  }

  async press(
    instance: Instance,
    keyDef: pointerKey,
    position: PointerPosition,
  ) {
    const device = (this.devices[keyDef.pointerType] ??= new Device())
    device.addPressed(keyDef)

    this.buttons.down(keyDef)

    const pointerName = this.getPointerName(keyDef)
    const pointer =
      keyDef.pointerType === 'touch'
        ? this.pointers.new(pointerName, keyDef.pointerType, this.buttons)
        : this.pointers.get(pointerName)

    this.setPosition(pointer, position)

    if (pointer.pointerType === 'touch') {
      pointer.init(instance)
    }

    pointer.down(instance, keyDef.button)

    if (pointer.pointerType !== 'touch') {
      this.mouse.down(instance, keyDef, pointer.isPrevented)
    }
  }

  async move(
    instance: Instance,
    pointerName: string,
    position: PointerPosition,
  ) {
    const pointer = this.pointers.get(pointerName)

    // In (some?) browsers this order of events can be observed.
    // This interweaving of events is probably unnecessary.
    // While the order of mouse (or pointer) events is defined per spec,
    // the order in which they interweave/follow on a user interaction depends on the implementation.
    const location = PointerLocation.from(position)
    const pointermove = pointer.move(instance, location)
    const mousemove =
      pointer.pointerType === 'touch'
        ? undefined
        : this.mouse.move(instance, location, pointer.isPrevented, pointermove)

    if (pointermove !== undefined) pointer.dispatchLeave(instance, pointermove)
    if (mousemove !== undefined) this.mouse.dispatchLeave(instance, mousemove)
    if (pointermove !== undefined) pointer.dispatchEnter(instance, pointermove)
    if (mousemove !== undefined) this.mouse.dispatchEnter(instance, mousemove)
    if (pointermove !== undefined) pointer.dispatchMove(instance, pointermove)
    if (mousemove !== undefined) this.mouse.dispatchMove(instance, mousemove)
  }

  async release(
    instance: Instance,
    keyDef: pointerKey,
    position: PointerPosition,
  ) {
    const device = this.devices[keyDef.pointerType]
    device?.removePressed(keyDef)

    this.buttons.up(keyDef)

    const pointer = this.pointers.get(this.getPointerName(keyDef))

    const isPrevented = pointer.isPrevented

    const location = this.setPosition(pointer, position)

    if (!device?.countPressed) {
      pointer.up(instance, keyDef.button)
    }

    if (pointer.pointerType === 'touch') {
      pointer.release(instance)
    }

    if (pointer.pointerType === 'touch' && !pointer.isMultitouch) {
      this.moveMouse(instance, location, isPrevented)
      this.mouse.down(instance, keyDef, isPrevented)
    }
    if (!pointer.isMultitouch) {
      this.moveMouse(instance, location, isPrevented)
      this.mouse.up(instance, keyDef, isPrevented)
    }
  }

  private setPosition(pointer: Pointer, position: PointerPosition) {
    const location = PointerLocation.from(position)
    pointer.position = location
    if (pointer.pointerType !== 'touch') this.mouse.position = location
    return location
  }

  private moveMouse(
    instance: Instance,
    location: PointerLocation,
    isPrevented: boolean,
  ) {
    const plan = this.mouse.move(instance, location, isPrevented)
    if (!plan) return
    this.mouse.dispatchLeave(instance, plan)
    this.mouse.dispatchEnter(instance, plan)
    this.mouse.dispatchMove(instance, plan)
  }

  getPointerName(keyDef: pointerKey) {
    return keyDef.pointerType === 'touch' ? keyDef.name : keyDef.pointerType
  }

  getPreviousPosition(pointerName: string) {
    return this.pointers.position(pointerName)
  }

  resetClickCount() {
    this.mouse.resetClickCount()
  }

  getMouseTarget(instance: Instance) {
    return this.mouse.position.target ?? instance.config.document.body
  }

  setMousePosition(position: PointerPosition) {
    this.setPosition(this.pointers.get('mouse'), position)
  }
}
