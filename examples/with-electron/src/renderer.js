const form = document.querySelector('form');
const input = document.querySelector('#name');
const error = document.querySelector('[role="alert"]');
const status = document.querySelector('[role="status"]');

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = input.value.trim();
  if (name === '') {
    error.hidden = false;
    status.hidden = true;
    input.setAttribute('aria-invalid', 'true');
    return;
  }
  error.hidden = true;
  input.setAttribute('aria-invalid', 'false');
  status.textContent = `hello, ${name}!`;
  status.hidden = false;
  input.value = '';
});
