/**
 * A sign-up page that sends a welcome email through the real Resend API, for
 * the hand-run `e2e.resend.config.ts` check. It reads `RESEND_API_KEY`,
 * `EMAIL_FROM`, and `PORT`.
 */

import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

const PORT = Number(process.env.PORT ?? 4272);

const escapeHtml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const page = (body) => `<!doctype html><html><head><title>Sign up</title></head><body>${body}</body></html>`;

const form = page(`
  <h1>Sign up</h1>
  <form method="post" action="/signup">
    <label>Email <input name="email" type="email" required></label>
    <button type="submit">Sign up</button>
  </form>
`);

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`);

  response.setHeader('Content-Type', 'text/html; charset=utf-8');

  if (url.pathname === '/signup' && request.method === 'POST') {
    const email = new URLSearchParams(await text(request)).get('email') ?? '';

    const reason = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'User-Agent': 'e2e-testbed',
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [email],
        subject: 'Welcome to Acme',
        html: '<p>Confirm your email to finish signing up.</p>',
      }),
    })
      .then(async (sent) => (sent.ok ? undefined : `Resend refused the email with ${sent.status}: ${await sent.text()}`))
      .catch((error) => `The request to Resend failed: ${error.message}`);

    if (reason !== undefined) {
      console.error(reason);
      response.statusCode = 502;
      response.end(page(`<h1>We could not send the email</h1><p>${escapeHtml(reason)}</p>`));

      return;
    }

    response.end(page('<h1>Check your inbox</h1>'));

    return;
  }

  response.end(form);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`resend sign-up listening on http://127.0.0.1:${PORT}`);
});
