import { mount } from './ui.js';

(() => {
  if (window.__nanolens) {
    window.__nanolens.show();
    return;
  }
  const api = mount();
  window.__nanolens = { version: __VERSION__, ...api };
  console.log(`%c NANOLENS ${__VERSION__} %c LOCAL NANO / DEVICE-ONLY `,
    'background:#14140D;color:#C7F24C;padding:3px 7px;font-weight:700;letter-spacing:.09em',
    'background:#C7F24C;color:#14140D;padding:3px 7px;font-weight:700;letter-spacing:.09em');
})();
