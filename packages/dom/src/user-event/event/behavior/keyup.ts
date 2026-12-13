// Ported from @testing-library/user-event v14.6.14 (MIT)
// https://github.com/testing-library/user-event/blob/v14.6.14/src/event/behavior/keyup.ts

import {isClickableInput} from '../../utils/index.ts'
import {behavior} from './registry.ts'

behavior.keyup = (event, target, instance) => {
  if (event.key === ' ' && isClickableInput(target)) {
    return instance.dispatchUIEvent.bind(instance, target, 'click')
  }
}
