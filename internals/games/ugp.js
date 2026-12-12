'use strict';

(() => {
  const overlay = document.getElementById('gamePlayerOverlay');
  const frame = document.getElementById('gamePlayerFrame');
  const closeButton = document.getElementById('closeGamePlayer');

  if (!overlay || !frame || !closeButton) {
    throw new Error('UGP game player elements are missing');
  }

  const nativeOpen = window.open;
  window.open = function openGameInPlayer(url, target, features) {
    if (url === 'about:blank') {
      overlay.hidden = false;
      return frame.contentWindow;
    }
    return nativeOpen.call(window, url, target, features);
  };

  closeButton.addEventListener('click', () => {
    const gameDocument = frame.contentDocument;
    gameDocument.open();
    gameDocument.write('');
    gameDocument.close();
    overlay.hidden = true;
  });
})();
