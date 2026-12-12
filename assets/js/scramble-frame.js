(() => {
  function create({ className = '', title = '', allow = '' } = {}) {
    const host = document.createElement('div');
    host.className = className;
    host.style.pointerEvents = 'auto';

    const shadow = host.attachShadow({ mode: 'closed', delegatesFocus: true });
    const frame = document.createElement('iframe');
    frame.title = title;
    frame.allow = allow;
    frame.tabIndex = 0;
    frame.style.cssText = 'display:block;width:100%;height:100%;border:0;background:#fff;pointer-events:auto;touch-action:auto';
    shadow.appendChild(frame);

    return { host, frame };
  }

  window.ScrambleFrame = Object.freeze({ create });
})();
