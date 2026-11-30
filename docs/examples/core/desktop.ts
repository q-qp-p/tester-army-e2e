import { launch } from '@e2e-dev/core';
import { desktop } from '@e2e-dev/desktop/engine';

await using myApp = await launch(desktop(), { app: { appPath: 'build/MyApp.app' } });
await using session = await myApp.newSession();
await session.app.open();
await session.screen.getByRole('textbox', 'Username').fill('ada');
await session.screen.getByRole('button', 'Sign in').tap();
const windows = await session.desktop.windows();
console.log(await Promise.all(windows.map((window) => window.title())));
