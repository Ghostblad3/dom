# Carbon differences

- **Dialog (8)**. Carbon's `tests/utils/setup-globals.ts` installs a synchronous `close` event
  shim when `showModal` is absent. Our dialog implements `showModal` and queues the event.
  These assertions check the close callback or bound state before the queued event runs.
- **Sticky (2)**. The flex and grid cases expect `calc(-1px - (3rem))` in `style.top`.
  Our CSS serialization produces `calc(-1px - 3rem)`.
- **Horizontal scroll (1)**. The test assigns a negative scroll offset to a detached div.
  It expects `scrollLeft` of −18 and reads 0.
- **ShellBanner (1)**. The banner disappears immediately after a pointer click. Carbon
  expects it to hold its space until the pointer leaves. The hold depends on the pointer
  type and `matches(":hover")`. The cause is still open.
