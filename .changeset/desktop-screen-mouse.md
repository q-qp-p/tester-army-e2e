---
'@e2e-dev/desktop': patch
---

Add `screen.mouse` (`move`, `down`, `up`) for step-by-step physical drags that can pause before releasing the mouse button when `desktop({ physicalInput: true })` is enabled.

```ts
const box = await screen.getByTestId('timeline').boundingBox();
const y = box!.y + box!.height / 2;
await screen.mouse.move(box!.x + box!.width * 0.25, y);
await screen.mouse.down();
await screen.mouse.move(box!.x + box!.width * 0.5, y);
await expect(screen.getByTestId('preview')).toHaveText('50%');
await screen.mouse.up();
await expect(screen.getByTestId('committed')).toHaveText('50%');
```

See [screen.mouse](https://e2e.com/docs/reference/desktop#screen-mouse).
